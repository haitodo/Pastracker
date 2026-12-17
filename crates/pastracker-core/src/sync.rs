use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use url::Url;

use crate::analytics::{
    CoalescedAppTitleSession, enrich_history_search_items, history_visits, local_history_apps,
    search_unified_history,
};
use crate::app_names::{observed_name, valid_name};
use crate::cf_analytics::{save_cached_cloud_storage, CloudStorageSummary};
use crate::crypto::E2eeKeyring;
use crate::db::{url_text_matches_query, LocalStore};
use crate::id::{deterministic_record_id, new_batch_id, sha256_hex};
use crate::models::{
    AppCustomNamePlain, AppIngestMetaPlain, AppUserMetaPlain, Category, CategoryMetaPlain,
    ColdManifestDescriptor, CoverageUpdate, DomainUserMetaPlain, EncryptedAppIconItem,
    EncryptedBatchRequest, EncryptedIngestRecord, EncryptedMultiBatchRequest, IngestBatchResponse,
    IngestRecord, MultiIngestBatchResponse, MultiSourceBatchItem, RemoteAppMetaDelta,
    RemoteCategoryDelta, RemoteDomainMetaDelta, RemoteHealthAlert, UnifiedHistorySearchResponse,
    WebVisitRecord, INGEST_SCHEMA_VERSION,
};
use crate::presets::{BROWSER_FAMILIES, detect_browser_family};
use crate::psta::{decode_psta_v1_to_plain_ndjson_lines, search_psta_with_app_names};

pub const MAX_BATCH_RECORDS_NORMAL: usize = 20;
pub const MAX_BATCH_RECORDS_BACKFILL: usize = 10;
pub const MAX_BATCH_JSON_BYTES: usize = 32 * 1024;
pub const MAX_ICON_BATCH_COUNT: usize = 3;
pub const MAX_ICON_BATCH_JSON_BYTES: usize = 30 * 1024;

fn record_limit(store: &LocalStore, mode: &str) -> usize {
    let now = chrono::Utc::now().timestamp_millis();
    let held = store
        .get_kv("cpu_hold")
        .ok()
        .flatten()
        .and_then(|v| v.parse::<i64>().ok())
        .is_some_and(|t| t > now && t <= now + 3_600_000);
    if held {
        return 5;
    }
    // A cold request pays for initialization. Ramp up only after a recent ACK.
    let limit = store
        .get_kv("cpu_batch")
        .ok()
        .flatten()
        .and_then(|v| serde_json::from_str::<(i64, usize)>(&v).ok())
        .filter(|(t, _)| (0..300_000).contains(&now.saturating_sub(*t)))
        .map(|(_, n)| n.clamp(5, 40))
        .unwrap_or(5);
    if mode == "backfill" {
        limit.min(MAX_BATCH_RECORDS_BACKFILL)
    } else {
        limit
    }
}

fn remember_batch_limit(store: &LocalStore, now: i64, hint: Option<usize>) {
    let n = hint.unwrap_or(MAX_BATCH_RECORDS_NORMAL);
    if matches!(n, 5 | 10 | 20 | 40) {
        let _ = store.set_kv("cpu_batch", &format!("[{now},{n}]"));
    }
}

/// A timeout or an ambiguous response must never clear an assignment.
pub fn cpu_retry(store: &LocalStore, batch: &str, reply: &str) -> bool {
    let now = chrono::Utc::now().timestamp_millis();
    let _ = store.set_kv("cpu_hold", &(now + 3_600_000).to_string());
    if !batch.is_empty() && serde_json::from_str::<serde_json::Value>(reply).ok()
        .is_some_and(|v| v["uncommitted_batch"].as_str() == Some(batch)) {
        return store.retry_uncommitted_batch(batch).is_ok();
    }
    false
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PreparedHttpRequest {
    pub batch_id: String,
    pub payload_hash: String,
    pub record_count: usize,
    pub body_json: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PreparedMultiBatchItem {
    pub batch_id: String,
    pub source_id: String,
    pub record_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub browser_coverage_through_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PreparedMultiHttpRequest {
    pub items: Vec<PreparedMultiBatchItem>,
    pub total_records: usize,
    pub body_json: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PendingMetaMutationRow {
    pub mutation_key: String,
    pub entity_kind: String,
    pub updated_at: i64,
    pub payload_json: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PreparedIconIngestBatch {
    pub batch_id: String,
    pub synced_icons: Vec<(String, String)>,
    pub body_json: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PreparedMetaPush {
    pub mutation_keys: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub synced_icons: Vec<(String, String)>,
    pub body_json: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SyncPullDelta {
    #[serde(default)]
    pub pull_cursor: Option<String>,
    pub latest_batch_seq: i64,
    #[serde(default)]
    pub has_more_batches: bool,
    #[serde(default)]
    pub latest_meta_seq: i64,
    #[serde(default)]
    pub records: Vec<RemoteEncryptedDeltaRecord>,
    #[serde(default)]
    pub apps_meta: Vec<RemoteAppMetaDelta>,
    #[serde(default)]
    pub domains_meta: Vec<RemoteDomainMetaDelta>,
    #[serde(default)]
    pub categories: Vec<RemoteCategoryDelta>,
    #[serde(default)]
    pub health_alerts: Vec<RemoteHealthAlert>,
    #[serde(default)]
    pub cloud_storage: Option<CloudStorageSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteEncryptedDeltaRecord {
    pub source_id: String,
    pub os: String,
    pub record: EncryptedIngestRecord,
}

#[derive(Debug, Clone)]
pub struct DecryptedRemoteRecord {
    pub source_id: String,
    pub os: String,
    pub browser_family: Option<String>,
    pub record: IngestRecord,
}

#[derive(Debug, Clone)]
pub struct DecryptedCategoryDelta {
    pub category_id: String,
    pub plain: CategoryMetaPlain,
    pub is_deleted: i32,
    pub updated_at: i64,
}

#[derive(Debug, Clone)]
pub struct DecryptedAppMetaDelta {
    pub os: String,
    pub app_key: String,
    pub observed_name: Option<String>,
    pub name_edit: Option<(i64, Option<String>)>,
    pub icon_png: Option<(i64, Vec<u8>)>,
    pub settings: Option<AppUserMetaPlain>,
    pub category_source: u8,
    pub updated_at: i64,
}

#[derive(Debug, Clone)]
pub struct DecryptedDomainMetaDelta {
    pub domain: String,
    pub display_name: Option<String>,
    pub category: u8,
    pub category_id: String,
    pub category_source: u8,
    pub brand_color: Option<String>,
    pub updated_at: i64,
}

#[derive(Debug, Clone)]
pub struct DecryptedPullDelta {
    pub pull_cursor: Option<String>,
    pub latest_batch_seq: i64,
    pub has_more_batches: bool,
    pub latest_meta_seq: i64,
    pub records: Vec<DecryptedRemoteRecord>,
    pub apps_meta: Vec<DecryptedAppMetaDelta>,
    pub domains_meta: Vec<DecryptedDomainMetaDelta>,
    pub categories: Vec<DecryptedCategoryDelta>,
    pub health_alerts: Vec<RemoteHealthAlert>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppliedPullSummary {
    pub records_applied: usize,
    pub has_more_batches: bool,
    pub latest_batch_seq: i64,
    pub latest_meta_seq: i64,
}

pub fn normalize_cloud_base_url(input: &str) -> Option<String> {
    let trimmed = input.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return None;
    }
    if !trimmed.starts_with("https://") && !trimmed.starts_with("http://") {
        return None;
    }
    let base = trimmed
        .strip_suffix("/v2/ingest")
        .or_else(|| trimmed.strip_suffix("/v1/ingest"))
        .or_else(|| trimmed.strip_suffix("/v2/sync/pull"))
        .or_else(|| trimmed.strip_suffix("/v1/sync/pull"))
        .or_else(|| trimmed.strip_suffix("/v2"))
        .or_else(|| trimmed.strip_suffix("/v1"))
        .unwrap_or(trimmed);
    Some(base.trim_end_matches('/').to_string())
}

fn extract_domain_from_url(raw_url: &str) -> String {
    Url::parse(raw_url)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.trim_end_matches('.').to_ascii_lowercase()))
        .unwrap_or_else(|| "unknown".to_string())
}

/// Sans-I/O zero-knowledge sync coordinator: encrypts outbound batches/metadata/queries with `E2eeKeyring`
/// and decrypts inbound pull deltas & search results before persisting to local SQLite.
pub struct SansIoSync;

const BROWSER_HEARTBEAT_INTERVAL_MS: i64 = 4 * 3_600_000;
const BROWSER_ACTIVE_WINDOW_MS: i64 = 24 * 3_600_000;
const MAX_MULTI_INGEST_BATCHES: usize = 8;

fn ingest_record_end_ts(rec: &IngestRecord) -> i64 {
    match rec {
        IngestRecord::AppSession { end_at, .. }
        | IngestRecord::WebSession { end_at, .. }
        | IngestRecord::DeviceState { end_at, .. }
        | IngestRecord::CollectionGap { end_at, .. } => *end_at,
        IngestRecord::WebVisit { visited_at, .. } => *visited_at,
    }
}

impl SansIoSync {
    pub fn encrypt_ingest_record(
        keyring: &E2eeKeyring,
        host_os: &str,
        browser_family: Option<&str>,
        rec: &IngestRecord,
        seen_web_index: &mut HashSet<String>,
        seen_title_tags: &mut HashSet<String>,
    ) -> Result<EncryptedIngestRecord, String> {
        match rec {
            IngestRecord::AppSession {
                record_id,
                app_key,
                app_name,
                window_title,
                start_at,
                end_at,
                quality,
                is_continued,
                ..
            } => {
                let eff_os = if app_key.starts_with("android:") {
                    "android"
                } else {
                    host_os
                };
                let app_tag = keyring.app_tag_hex(eff_os, app_key);
                // A host batch can contain many apps. Only web records may inherit
                // the extension source's browser family.
                let eff_bf = detect_browser_family(app_key);
                let browser_tag = eff_bf.map(|b| keyring.browser_tag_hex(b));
                let clean_name = app_name.as_deref().and_then(|s| observed_name(app_key, s));
                let name_priority = if clean_name.is_some() { 1 } else { 0 };
                let resolved_name = clean_name.unwrap_or_default();

                let ingest_meta = AppIngestMetaPlain {
                    os: eff_os.to_string(),
                    app_key: app_key.clone(),
                    name: resolved_name.to_string(),
                    browser_family: eff_bf.map(str::to_string),
                };
                let enc_app_meta = Some(keyring.encrypt_json_b64(
                    &format!("v1:app_ingest:{app_tag}"),
                    &ingest_meta,
                )?);

                let (title_tag, enc_window_title, title_bf, title_pbits_b64) = match window_title
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    Some(wt) => {
                        let ttag = keyring.title_tag_hex(&app_tag, wt);
                        let enc_wt =
                            keyring.encrypt_str_b64(&format!("v1:app_title:{ttag}"), wt)?;
                        let (t_bf, t_pbits) = if seen_title_tags.insert(ttag.clone()) {
                            let (b, p) = keyring.compute_index_bloom(&[resolved_name, wt], &ttag);
                            (Some(b), Some(p))
                        } else {
                            (None, None)
                        };
                        (Some(ttag), Some(enc_wt), t_bf, t_pbits)
                    }
                    None => (None, None, None, None),
                };

                Ok(EncryptedIngestRecord::AppSession {
                    record_id: record_id.clone(),
                    app_tag,
                    browser_tag,
                    enc_app_meta,
                    name_priority,
                    title_tag,
                    enc_window_title,
                    title_bf,
                    title_pbits_b64,
                    start_at: *start_at,
                    end_at: *end_at,
                    quality: *quality,
                    is_continued: *is_continued,
                })
            }
            IngestRecord::WebSession {
                record_id,
                browser_family: rec_bf,
                url,
                domain,
                title,
                start_at,
                end_at,
                quality,
                is_continued,
            } => {
                let url_tag = keyring.url_tag_hex(url);
                let domain_tag = keyring.domain_tag_hex(domain);
                let eff_bf = rec_bf.as_deref().or(browser_family);
                let browser_tag = eff_bf.map(|b| keyring.browser_tag_hex(b));
                let enc_url = keyring.encrypt_str_b64(&format!("v1:page_url:{url_tag}"), url)?;
                let clean_title = title.as_deref().map(str::trim).filter(|s| !s.is_empty());
                let enc_title = match clean_title {
                    Some(t) => Some(keyring.encrypt_str_b64(&format!("v1:page_title:{url_tag}"), t)?),
                    None => None,
                };
                let dedup_key = format!("{url_tag}:{}", clean_title.unwrap_or(""));
                let (bf, pbits_b64) = if seen_web_index.insert(dedup_key) {
                    let mut texts = vec![url.as_str(), domain.as_str()];
                    if let Some(t) = clean_title {
                        texts.push(t);
                    }
                    let (b, p) = keyring.compute_index_bloom(&texts, &url_tag);
                    (Some(b), Some(p))
                } else {
                    (None, None)
                };

                Ok(EncryptedIngestRecord::WebSession {
                    record_id: record_id.clone(),
                    browser_tag,
                    url_tag,
                    domain_tag,
                    enc_url,
                    enc_title,
                    bf,
                    pbits_b64,
                    start_at: *start_at,
                    end_at: *end_at,
                    quality: *quality,
                    is_continued: *is_continued,
                })
            }
            IngestRecord::WebVisit {
                record_id,
                url,
                domain,
                title,
                visited_at,
                origin_kind,
                origin_visit_id,
            } => {
                let url_tag = keyring.url_tag_hex(url);
                let domain_tag = keyring.domain_tag_hex(domain);
                let enc_url = keyring.encrypt_str_b64(&format!("v1:page_url:{url_tag}"), url)?;
                let clean_title = title.as_deref().map(str::trim).filter(|s| !s.is_empty());
                let enc_title = match clean_title {
                    Some(t) => Some(keyring.encrypt_str_b64(&format!("v1:page_title:{url_tag}"), t)?),
                    None => None,
                };
                let dedup_key = format!("{url_tag}:{}", clean_title.unwrap_or(""));
                let (bf, pbits_b64) = if seen_web_index.insert(dedup_key) {
                    let mut texts = vec![url.as_str(), domain.as_str()];
                    if let Some(t) = clean_title {
                        texts.push(t);
                    }
                    let (b, p) = keyring.compute_index_bloom(&texts, &url_tag);
                    (Some(b), Some(p))
                } else {
                    (None, None)
                };

                Ok(EncryptedIngestRecord::WebVisit {
                    record_id: record_id.clone(),
                    url_tag,
                    domain_tag,
                    enc_url,
                    enc_title,
                    bf,
                    pbits_b64,
                    visited_at: *visited_at,
                    origin_kind: *origin_kind,
                    origin_visit_id: origin_visit_id.clone(),
                })
            }
            IngestRecord::DeviceState {
                record_id,
                state_kind,
                state,
                start_at,
                end_at,
                quality,
                is_continued,
            } => Ok(EncryptedIngestRecord::DeviceState {
                record_id: record_id.clone(),
                state_kind: state_kind.clone(),
                state: state.clone(),
                start_at: *start_at,
                end_at: *end_at,
                quality: *quality,
                is_continued: *is_continued,
            }),
            IngestRecord::CollectionGap {
                record_id,
                stream_kind,
                reason,
                start_at,
                end_at,
                quality,
                is_continued,
            } => Ok(EncryptedIngestRecord::CollectionGap {
                record_id: record_id.clone(),
                stream_kind: stream_kind.clone(),
                reason: reason.clone(),
                start_at: *start_at,
                end_at: *end_at,
                quality: *quality,
                is_continued: *is_continued,
            }),
        }
    }

    pub fn decrypt_ingest_record(
        keyring: &E2eeKeyring,
        fallback_os: &str,
        enc: &EncryptedIngestRecord,
    ) -> Result<(String, Option<String>, IngestRecord), String> {
        match enc {
            EncryptedIngestRecord::AppSession {
                record_id,
                app_tag,
                enc_app_meta,
                title_tag,
                enc_window_title,
                start_at,
                end_at,
                quality,
                is_continued,
                ..
            } => {
                let meta_b64 = enc_app_meta
                    .as_deref()
                    .ok_or_else(|| "missing enc_app_meta on pulled app_session".to_string())?;
                let meta: AppIngestMetaPlain =
                    keyring.decrypt_json_b64(&format!("v1:app_ingest:{app_tag}"), meta_b64)?;
                let window_title = match (title_tag.as_deref(), enc_window_title.as_deref()) {
                    (Some(ttag), Some(ct)) => {
                        Some(keyring.decrypt_str_b64(&format!("v1:app_title:{ttag}"), ct)?)
                    }
                    _ => None,
                };
                // Older senders sometimes stamped the whole batch with one browser.
                let bf = detect_browser_family(&meta.app_key).map(str::to_owned);
                Ok((
                    meta.os,
                    bf.clone(),
                    IngestRecord::AppSession {
                        record_id: record_id.clone(),
                        app_name: observed_name(&meta.app_key, &meta.name).map(str::to_owned),
                        app_key: meta.app_key,
                        browser_family: bf,
                        window_title,
                        start_at: *start_at,
                        end_at: *end_at,
                        quality: *quality,
                        is_continued: *is_continued,
                    },
                ))
            }
            EncryptedIngestRecord::WebSession {
                record_id,
                browser_tag,
                url_tag,
                enc_url,
                enc_title,
                start_at,
                end_at,
                quality,
                is_continued,
                ..
            } => {
                let url = keyring.decrypt_str_b64(&format!("v1:page_url:{url_tag}"), enc_url)?;
                let domain = extract_domain_from_url(&url);
                let title = match enc_title.as_deref() {
                    Some(ct) => Some(keyring.decrypt_str_b64(&format!("v1:page_title:{url_tag}"), ct)?),
                    None => None,
                };
                let family = browser_tag.as_deref().and_then(|tag| {
                    BROWSER_FAMILIES.iter().copied()
                        .find(|family| keyring.browser_tag_hex(family).eq_ignore_ascii_case(tag))
                        .map(str::to_owned)
                });
                Ok((
                    fallback_os.to_string(),
                    family.clone(),
                    IngestRecord::WebSession {
                        record_id: record_id.clone(),
                        browser_family: family,
                        url,
                        domain,
                        title,
                        start_at: *start_at,
                        end_at: *end_at,
                        quality: *quality,
                        is_continued: *is_continued,
                    },
                ))
            }
            EncryptedIngestRecord::WebVisit {
                record_id,
                url_tag,
                enc_url,
                enc_title,
                visited_at,
                origin_kind,
                origin_visit_id,
                ..
            } => {
                let url = keyring.decrypt_str_b64(&format!("v1:page_url:{url_tag}"), enc_url)?;
                let domain = extract_domain_from_url(&url);
                let title = match enc_title.as_deref() {
                    Some(ct) => Some(keyring.decrypt_str_b64(&format!("v1:page_title:{url_tag}"), ct)?),
                    None => None,
                };
                Ok((
                    fallback_os.to_string(),
                    None,
                    IngestRecord::WebVisit {
                        record_id: record_id.clone(),
                        url,
                        domain,
                        title,
                        visited_at: *visited_at,
                        origin_kind: *origin_kind,
                        origin_visit_id: origin_visit_id.clone(),
                    },
                ))
            }
            EncryptedIngestRecord::DeviceState {
                record_id,
                state_kind,
                state,
                start_at,
                end_at,
                quality,
                is_continued,
            } => Ok((
                fallback_os.to_string(),
                None,
                IngestRecord::DeviceState {
                    record_id: record_id.clone(),
                    state_kind: state_kind.clone(),
                    state: state.clone(),
                    start_at: *start_at,
                    end_at: *end_at,
                    quality: *quality,
                    is_continued: *is_continued,
                },
            )),
            EncryptedIngestRecord::CollectionGap {
                record_id,
                stream_kind,
                reason,
                start_at,
                end_at,
                quality,
                is_continued,
            } => Ok((
                fallback_os.to_string(),
                None,
                IngestRecord::CollectionGap {
                    record_id: record_id.clone(),
                    stream_kind: stream_kind.clone(),
                    reason: reason.clone(),
                    start_at: *start_at,
                    end_at: *end_at,
                    quality: *quality,
                    is_continued: *is_continued,
                },
            )),
        }
    }

    pub fn prepare_ingest_batch(
        store: &LocalStore,
        keyring: &E2eeKeyring,
        source_id: &str,
        host_os: &str,
        sync_mode: &str,
        coverage: Vec<CoverageUpdate>,
    ) -> Result<Option<PreparedHttpRequest>, String> {
        let max_records = record_limit(store, sync_mode);

        let mut seen_web_index = HashSet::new();
        let mut seen_title_tags = HashSet::new();
        let mut seen_app_meta: HashSet<(String, i32)> = HashSet::new();
        let mut seen_title_ciphers: HashSet<String> = HashSet::new();
        let mut seen_url_ciphers: HashSet<String> = HashSet::new();

        let strip_batch_dups = |rec: &mut EncryptedIngestRecord,
                                seen_app: &mut HashSet<(String, i32)>,
                                seen_title: &mut HashSet<String>,
                                seen_url: &mut HashSet<String>| {
            match rec {
                EncryptedIngestRecord::AppSession {
                    app_tag,
                    enc_app_meta,
                    name_priority,
                    title_tag,
                    enc_window_title,
                    ..
                } => {
                    if !seen_app.insert((app_tag.clone(), *name_priority)) {
                        *enc_app_meta = None;
                    }
                    if let Some(tt) = title_tag {
                        if !seen_title.insert(tt.clone()) {
                            *enc_window_title = None;
                        }
                    }
                }
                EncryptedIngestRecord::WebSession {
                    url_tag, enc_url, ..
                }
                | EncryptedIngestRecord::WebVisit {
                    url_tag, enc_url, ..
                } => {
                    if !seen_url.insert(url_tag.clone()) {
                        enc_url.clear();
                    }
                }
                _ => {}
            }
        };

        let (batch_id, eff_source_id, opt_bf, enc_records) = if let Some((bid, sid, bf, plain_recs)) =
            store
                .load_inflight_batch_with_source(source_id)
                .map_err(|e| format!("load_inflight_batch: {e}"))?
        {
            let mut out = Vec::with_capacity(plain_recs.len());
            for rec in &plain_recs {
                let mut enc_rec = Self::encrypt_ingest_record(
                    keyring,
                    host_os,
                    bf.as_deref(),
                    rec,
                    &mut seen_web_index,
                    &mut seen_title_tags,
                )?;
                strip_batch_dups(
                    &mut enc_rec,
                    &mut seen_app_meta,
                    &mut seen_title_ciphers,
                    &mut seen_url_ciphers,
                );
                out.push(enc_rec);
            }
            (bid, sid, bf, out)
        } else {
            let Some((next_sid, next_bf, pending)) = store
                .take_unassigned_pending_for_next_source(source_id, max_records)
                .map_err(|e| format!("take_unassigned_pending: {e}"))?
            else {
                return Ok(None);
            };
            let bid = new_batch_id();
            let mut bounded: Vec<EncryptedIngestRecord> = Vec::with_capacity(pending.len());
            let mut approx_bytes = 1024usize;
            let mut assigned_ids: Vec<String> = Vec::new();
            for rec in pending {
                let mut enc_rec = Self::encrypt_ingest_record(
                    keyring,
                    host_os,
                    next_bf.as_deref(),
                    &rec,
                    &mut seen_web_index,
                    &mut seen_title_tags,
                )?;
                strip_batch_dups(
                    &mut enc_rec,
                    &mut seen_app_meta,
                    &mut seen_title_ciphers,
                    &mut seen_url_ciphers,
                );
                let serialized_len = serde_json::to_string(&enc_rec).map(|s| s.len()).unwrap_or(512);
                if !bounded.is_empty() && approx_bytes + serialized_len > MAX_BATCH_JSON_BYTES {
                    break;
                }
                approx_bytes += serialized_len + 2;
                assigned_ids.push(rec.record_id().to_string());
                bounded.push(enc_rec);
            }
            if !assigned_ids.is_empty() {
                store
                    .assign_batch_id(&bid, &assigned_ids)
                    .map_err(|e| format!("assign_batch_id: {e}"))?;
            }
            (bid, next_sid, next_bf, bounded)
        };

        let (source_type, source_name, browser_tag, eff_coverage) = if eff_source_id == source_id {
            (None, None, None, coverage)
        } else {
            let local_info = store
                .get_local_browser_source(&eff_source_id)
                .ok()
                .flatten();
            let bf = local_info
                .as_ref()
                .map(|i| i.browser_family.clone())
                .or(opt_bf);
            let btag = bf.as_deref().map(|b| keyring.browser_tag_hex(b));
            let sname = Some("browser_ext".to_string());
            let through_at = local_info.as_ref().map(|i| i.last_through_at).unwrap_or(0);
            let status = if store
                .get_pause_state()
                .map(|p| p.is_paused)
                .unwrap_or(false)
            {
                "paused"
            } else {
                "ok"
            };
            let cov = if through_at > 0 {
                vec![
                    CoverageUpdate {
                        stream_kind: "web_session".to_string(),
                        through_at,
                        status: status.to_string(),
                    },
                    CoverageUpdate {
                        stream_kind: "web_visit".to_string(),
                        through_at: (through_at - 5_000).max(0),
                        status: status.to_string(),
                    },
                ]
            } else {
                Vec::new()
            };
            (Some("browser_ext".to_string()), sname, btag, cov)
        };

        let req = EncryptedBatchRequest {
            schema_version: INGEST_SCHEMA_VERSION,
            sync_mode: sync_mode.to_string(),
            batch_id: batch_id.clone(),
            source_id: eff_source_id,
            source_type,
            source_name,
            browser_tag,
            records: enc_records,
            coverage: eff_coverage,
            app_icons: Vec::new(),
        };
        let body_json =
            serde_json::to_string(&req).map_err(|e| format!("serialize ingest batch: {e}"))?;
        let payload_hash = sha256_hex(body_json.as_bytes());
        Ok(Some(PreparedHttpRequest {
            batch_id,
            payload_hash,
            record_count: req.records.len(),
            body_json,
        }))
    }

    pub fn apply_ingest_ack(
        store: &LocalStore,
        expected_batch_id: &str,
        sent_count: usize,
        response_json: &str,
        now_ms: i64,
    ) -> Result<IngestBatchResponse, String> {
        let resp: IngestBatchResponse =
            serde_json::from_str(response_json).map_err(|e| format!("parse ack: {e}"))?;
        if resp.batch_id != expected_batch_id {
            return Err(format!(
                "batch_id mismatch: expected {}, got {}",
                expected_batch_id, resp.batch_id
            ));
        }
        if resp.status != "committed" && resp.status != "already_committed" {
            return Err(format!("unexpected batch status: {}", resp.status));
        }
        if resp.accepted_count + resp.rejected.len() != sent_count {
            return Err(format!(
                "count mismatch: accepted({}) + rejected({}) != sent({})",
                resp.accepted_count,
                resp.rejected.len(),
                sent_count
            ));
        }

        store
            .finalize_committed_batch(expected_batch_id, &resp.rejected, now_ms)
            .map_err(|e| format!("finalize_committed_batch: {e}"))?;
        remember_batch_limit(store, now_ms, resp.batch_records);

        Ok(resp)
    }

    /// Build a deterministic, idempotent `POST /v1/ingest` batch carrying only
    /// encrypted app icons so write-only `pst_ing_*` sources can sync icons
    /// without interfering with inflight activity record batch hashes.
    pub fn prepare_icon_ingest_batch(
        store: &LocalStore,
        keyring: &E2eeKeyring,
        source_id: &str,
        host_os: &str,
    ) -> Result<Option<PreparedIconIngestBatch>, String> {
        let unsynced = store
            .list_unsynced_app_icons(Some(host_os), MAX_ICON_BATCH_COUNT)
            .map_err(|e| format!("list_unsynced_app_icons: {e}"))?;
        if unsynced.is_empty() {
            return Ok(None);
        }

        let mut app_icons = Vec::with_capacity(unsynced.len());
        let mut synced_icons = Vec::with_capacity(unsynced.len());
        let mut approx_bytes = 512usize;
        let mut sig_parts = Vec::with_capacity(unsynced.len());

        for row in unsynced {
            let eff_os = if row.app_key.starts_with("android:") {
                "android"
            } else {
                row.os.as_str()
            };
            let app_tag = keyring.app_tag_hex(eff_os, &row.app_key);
            let enc_icon_meta = keyring.encrypt_app_icon_b64(
                &app_tag,
                row.updated_at,
                &row.app_key,
                &row.png_bytes,
            )?;
            let item = EncryptedAppIconItem {
                app_tag,
                enc_icon_meta,
                icon_updated_at: row.updated_at,
            };
            let item_len = serde_json::to_string(&item).map(|s| s.len()).unwrap_or(4096);
            if !app_icons.is_empty() && approx_bytes + item_len > MAX_ICON_BATCH_JSON_BYTES {
                break;
            }
            approx_bytes += item_len + 2;
            sig_parts.push(format!("{}:{}:{}", row.app_key, row.icon_hash, row.updated_at));
            synced_icons.push((row.app_key, row.icon_hash));
            app_icons.push(item);
        }

        if app_icons.is_empty() {
            return Ok(None);
        }

        let batch_id = deterministic_record_id(
            source_id,
            &format!("app_icons_batch:{}", sig_parts.join("|")),
        );
        let req = EncryptedBatchRequest {
            schema_version: INGEST_SCHEMA_VERSION,
            sync_mode: "normal".to_string(),
            batch_id: batch_id.clone(),
            source_id: source_id.to_string(),
            source_type: None,
            source_name: None,
            browser_tag: None,
            records: Vec::new(),
            coverage: Vec::new(),
            app_icons,
        };
        let body_json = serde_json::to_string(&req)
            .map_err(|e| format!("serialize icon ingest batch: {e}"))?;
        Ok(Some(PreparedIconIngestBatch {
            batch_id,
            synced_icons,
            body_json,
        }))
    }

    /// Acknowledge an icon-only ingest batch. Only marks icons as synced when the
    /// server explicitly reports `icons_accepted_count >= sent_icons.len()`, so an
    /// older Worker deployment never causes icons to be silently skipped later.
    pub fn apply_icon_ingest_ack(
        store: &LocalStore,
        expected_batch_id: &str,
        sent_icons: &[(String, String)],
        response_json: &str,
    ) -> Result<usize, String> {
        let resp: IngestBatchResponse =
            serde_json::from_str(response_json).map_err(|e| format!("parse icon ack: {e}"))?;
        if resp.batch_id != expected_batch_id {
            return Err(format!(
                "icon batch_id mismatch: expected {}, got {}",
                expected_batch_id, resp.batch_id
            ));
        }
        if resp.status != "committed" && resp.status != "already_committed" {
            return Err(format!("unexpected icon batch status: {}", resp.status));
        }
        if !sent_icons.is_empty() && resp.icons_accepted_count >= sent_icons.len() {
            store
                .mark_app_icons_synced(sent_icons)
                .map_err(|e| format!("mark_app_icons_synced: {e}"))?;
            return Ok(sent_icons.len());
        }
        Ok(0)
    }

    /// Coalesce sources only while the Worker has sufficient CPU headroom.
    pub fn prepare_multi_ingest_batch(
        store: &LocalStore,
        keyring: &E2eeKeyring,
        host_source_id: &str,
        host_os: &str,
        sync_mode: &str,
        host_coverage: Vec<CoverageUpdate>,
    ) -> Result<Option<PreparedMultiHttpRequest>, String> {
        Self::prepare_multi_ingest_batch_with_opts(
            store, keyring, host_source_id, host_os, sync_mode, host_coverage, false,
        )
    }

    pub fn prepare_multi_ingest_batch_with_opts(
        store: &LocalStore,
        keyring: &E2eeKeyring,
        host_source_id: &str,
        host_os: &str,
        sync_mode: &str,
        host_coverage: Vec<CoverageUpdate>,
        suspending: bool,
    ) -> Result<Option<PreparedMultiHttpRequest>, String> {
        let max_per_source = record_limit(store, sync_mode);
        // Each source has its own D1 transaction, even with one record.
        // Suspend has only one HTTP opportunity before the system sleeps.
        let separate = !suspending && max_per_source <= 10;

        let strip_dups = |rec: &mut EncryptedIngestRecord,
                          seen_app: &mut HashSet<(String, i32)>,
                          seen_title: &mut HashSet<String>,
                          seen_url: &mut HashSet<String>| {
            match rec {
                EncryptedIngestRecord::AppSession {
                    app_tag,
                    enc_app_meta,
                    name_priority,
                    title_tag,
                    enc_window_title,
                    ..
                } => {
                    if !seen_app.insert((app_tag.clone(), *name_priority)) {
                        *enc_app_meta = None;
                    }
                    if let Some(tt) = title_tag {
                        if !seen_title.insert(tt.clone()) {
                            *enc_window_title = None;
                        }
                    }
                }
                EncryptedIngestRecord::WebSession {
                    url_tag, enc_url, ..
                }
                | EncryptedIngestRecord::WebVisit {
                    url_tag, enc_url, ..
                } => {
                    if !seen_url.insert(url_tag.clone()) {
                        enc_url.clear();
                    }
                }
                _ => {}
            }
        };

        let inflights = store
            .load_inflight_batches_all(host_source_id, 4)
            .map_err(|e| format!("load_inflight_batches_all: {e}"))?;

        let mut source_chunks: Vec<(
            String,
            String,
            Option<String>,
            Vec<EncryptedIngestRecord>,
            i64,
        )> = Vec::new();
        let mut total_approx_bytes = 2048usize;
        let mut remaining = max_per_source;

        if !inflights.is_empty() {
            for (bid, sid, opt_bf, plain_recs) in inflights {
                // A retry preserves the exact original payload. Split only between IDs.
                if !source_chunks.is_empty() && (separate || plain_recs.len() > remaining) {
                    break;
                }
                remaining = remaining.saturating_sub(plain_recs.len());
                let mut seen_web_index = HashSet::new();
                let mut seen_title_tags = HashSet::new();
                let mut seen_app_meta = HashSet::new();
                let mut seen_title_ciphers = HashSet::new();
                let mut seen_url_ciphers = HashSet::new();
                let mut out = Vec::with_capacity(plain_recs.len());
                let mut max_rec_ts = 0i64;
                for rec in &plain_recs {
                    max_rec_ts = max_rec_ts.max(ingest_record_end_ts(rec));
                    let mut enc_rec = Self::encrypt_ingest_record(
                        keyring,
                        host_os,
                        opt_bf.as_deref(),
                        rec,
                        &mut seen_web_index,
                        &mut seen_title_tags,
                    )?;
                    strip_dups(
                        &mut enc_rec,
                        &mut seen_app_meta,
                        &mut seen_title_ciphers,
                        &mut seen_url_ciphers,
                    );
                    out.push(enc_rec);
                }
                if !out.is_empty() {
                    source_chunks.push((bid, sid, opt_bf, out, max_rec_ts));
                }
            }
        } else {
            let pending_by_src = store
                .take_unassigned_pending_multi_source(host_source_id, 4, max_per_source)
                .map_err(|e| format!("take_unassigned_pending_multi_source: {e}"))?;

            let pending_sources: HashSet<_> = pending_by_src.iter()
                .map(|(sid, _, _)| sid.clone())
                .collect();
            for (sid, opt_bf, pending) in pending_by_src {
                if remaining == 0 || (!source_chunks.is_empty() &&
                    (separate || total_approx_bytes >= MAX_BATCH_JSON_BYTES || pending.len() > remaining)) {
                    break;
                }
                let mut seen_web_index = HashSet::new();
                let mut seen_title_tags = HashSet::new();
                let mut seen_app_meta = HashSet::new();
                let mut seen_title_ciphers = HashSet::new();
                let mut seen_url_ciphers = HashSet::new();
                let mut bounded = Vec::with_capacity(pending.len());
                let mut assigned_ids = Vec::with_capacity(pending.len());
                let mut max_rec_ts = 0i64;

                for rec in pending.into_iter().take(remaining) {
                    let rec_ts = ingest_record_end_ts(&rec);
                    let mut enc_rec = Self::encrypt_ingest_record(
                        keyring,
                        host_os,
                        opt_bf.as_deref(),
                        &rec,
                        &mut seen_web_index,
                        &mut seen_title_tags,
                    )?;
                    strip_dups(
                        &mut enc_rec,
                        &mut seen_app_meta,
                        &mut seen_title_ciphers,
                        &mut seen_url_ciphers,
                    );
                    let item_len = serde_json::to_string(&enc_rec)
                        .map(|s| s.len())
                        .unwrap_or(512);
                    if (!bounded.is_empty() || !source_chunks.is_empty())
                        && total_approx_bytes + item_len > MAX_BATCH_JSON_BYTES
                    {
                        break;
                    }
                    total_approx_bytes += item_len + 2;
                    max_rec_ts = max_rec_ts.max(rec_ts);
                    assigned_ids.push(rec.record_id().to_string());
                    bounded.push(enc_rec);
                }
                if !bounded.is_empty() {
                    let bid = new_batch_id();
                    store
                        .assign_batch_id(&bid, &assigned_ids)
                        .map_err(|e| format!("assign_batch_id: {e}"))?;
                    remaining -= bounded.len();
                    source_chunks.push((bid, sid, opt_bf, bounded, max_rec_ts));
                }
            }

            // On the first page of a sync cycle (`!host_coverage.is_empty()`), piggyback
            // lightweight coverage-only heartbeats for active local browser extensions whose
            // local `last_through_at` has advanced without producing new pending web rows
            // (e.g., excluded domains, incognito/private tabs, pause windows, or deduped reinstalls).
            let reference_now_ms = host_coverage
                .iter()
                .map(|c| c.through_at)
                .max()
                .unwrap_or(0);
            if reference_now_ms > 0 && source_chunks.len() < MAX_MULTI_INGEST_BATCHES {
                let included_sids: HashSet<String> = source_chunks
                    .iter()
                    .map(|(_, sid, _, _, _)| sid.clone())
                    .collect();
                let has_open_browser_alert = store.load_remote_health_alerts().iter().any(|a| {
                    a.alert_key.starts_with("browser_cross_mismatch:")
                        || a.alert_key.starts_with("browser_ext_missing:")
                });
                let local_browsers = store.list_local_browser_sources().unwrap_or_default();
                let mut latest_by_family: HashMap<String, crate::models::LocalBrowserSourceInfo> =
                    HashMap::new();
                for src in local_browsers {
                    let fam = src.browser_family.to_ascii_lowercase();
                    let replace = match latest_by_family.get(&fam) {
                        None => true,
                        Some(prev) => {
                            src.last_through_at > prev.last_through_at
                                || (src.last_through_at == prev.last_through_at
                                    && src.last_seen_at > prev.last_seen_at)
                        }
                    };
                    if replace {
                        latest_by_family.insert(fam, src);
                    }
                }
                let mut candidates: Vec<_> = latest_by_family.into_values().collect();
                candidates.sort_by(|a, b| b.last_through_at.cmp(&a.last_through_at));
                for src in candidates {
                    if source_chunks.len() >= MAX_MULTI_INGEST_BATCHES
                        || (separate && !source_chunks.is_empty())
                    {
                        break;
                    }
                    if included_sids.contains(&src.source_id) || pending_sources.contains(&src.source_id) {
                        continue;
                    }
                    if src.last_through_at <= 0
                        || reference_now_ms - src.last_through_at > BROWSER_ACTIVE_WINDOW_MS
                        || src.last_through_at > reference_now_ms + 300_000
                    {
                        continue;
                    }
                    let last_cloud = store
                        .get_browser_cloud_covered_at(&src.source_id)
                        .unwrap_or(0);
                    let needs_heartbeat = (src.last_through_at > last_cloud
                        && (last_cloud == 0
                            || src.last_through_at - last_cloud >= BROWSER_HEARTBEAT_INTERVAL_MS))
                        || has_open_browser_alert;
                    if needs_heartbeat {
                        source_chunks.push((
                            new_batch_id(),
                            src.source_id,
                            Some(src.browser_family),
                            Vec::new(),
                            src.last_through_at,
                        ));
                    }
                }
            }
        }

        if source_chunks.is_empty() {
            return Ok(None);
        }

        let is_paused = store
            .get_pause_state()
            .map(|p| p.is_paused)
            .unwrap_or(false);
        let pause_status = if is_paused { "paused" } else { "ok" };

        let mut batches = Vec::with_capacity(source_chunks.len());
        let mut items = Vec::with_capacity(source_chunks.len());
        let mut total_records = 0usize;
        let mut host_cov_opt = Some(host_coverage);

        for (bid, sid, opt_bf, enc_records, max_rec_ts) in source_chunks {
            let (source_type, source_name, browser_tag, eff_coverage, browser_cov_ts) =
                if sid == host_source_id {
                    (
                        None,
                        None,
                        None,
                        host_cov_opt.take().unwrap_or_default(),
                        None,
                    )
                } else {
                    let local_info = store.get_local_browser_source(&sid).ok().flatten();
                    let bf = local_info
                        .as_ref()
                        .map(|i| i.browser_family.clone())
                        .or(opt_bf);
                    let btag = bf.as_deref().map(|b| keyring.browser_tag_hex(b));
                    let through_at = local_info
                        .as_ref()
                        .map(|i| i.last_through_at)
                        .unwrap_or(0)
                        .max(max_rec_ts);
                    let cov = if through_at > 0 {
                        vec![
                            CoverageUpdate {
                                stream_kind: "web_session".to_string(),
                                through_at,
                                status: pause_status.to_string(),
                            },
                            CoverageUpdate {
                                stream_kind: "web_visit".to_string(),
                                through_at: (through_at - 5_000).max(0),
                                status: pause_status.to_string(),
                            },
                        ]
                    } else {
                        Vec::new()
                    };
                    (
                        Some("browser_ext".to_string()),
                        Some("browser_ext".to_string()),
                        btag,
                        cov,
                        (through_at > 0).then_some(through_at),
                    )
                };

            let rec_count = enc_records.len();
            total_records += rec_count;
            items.push(PreparedMultiBatchItem {
                batch_id: bid.clone(),
                source_id: sid.clone(),
                record_count: rec_count,
                browser_coverage_through_at: browser_cov_ts,
            });
            batches.push(MultiSourceBatchItem {
                sync_mode: Some(sync_mode.to_string()),
                batch_id: bid,
                source_id: sid,
                source_type,
                source_name,
                browser_tag,
                records: enc_records,
                coverage: eff_coverage,
                app_icons: Vec::new(),
            });
        }

        let req = EncryptedMultiBatchRequest {
            schema_version: INGEST_SCHEMA_VERSION,
            sync_mode: sync_mode.to_string(),
            batches,
        };
        let body_json =
            serde_json::to_string(&req).map_err(|e| format!("serialize multi batch: {e}"))?;

        Ok(Some(PreparedMultiHttpRequest {
            items,
            total_records,
            body_json,
        }))
    }

    pub fn apply_multi_ingest_ack(
        store: &LocalStore,
        expected_items: &[PreparedMultiBatchItem],
        response_json: &str,
        now_ms: i64,
    ) -> Result<MultiIngestBatchResponse, String> {
        let resp: MultiIngestBatchResponse = serde_json::from_str(response_json)
            .map_err(|e| format!("parse multi ingest ack: {e}"))?;
        if resp.results.len() != expected_items.len() {
            return Err(format!(
                "multi-batch result length mismatch: expected {}, got {}",
                expected_items.len(),
                resp.results.len()
            ));
        }
        for (exp, got) in expected_items.iter().zip(resp.results.iter()) {
            if got.batch_id != exp.batch_id {
                return Err(format!(
                    "batch_id mismatch: expected {}, got {}",
                    exp.batch_id, got.batch_id
                ));
            }
            if got.status != "committed" && got.status != "already_committed" {
                return Err(format!("unexpected batch status: {}", got.status));
            }
            if got.accepted_count + got.rejected.len() != exp.record_count {
                return Err(format!(
                    "count mismatch on batch {}: accepted({}) + rejected({}) != sent({})",
                    exp.batch_id,
                    got.accepted_count,
                    got.rejected.len(),
                    exp.record_count
                ));
            }
            store
                .finalize_committed_batch(&exp.batch_id, &got.rejected, now_ms)
                .map_err(|e| format!("finalize_committed_batch: {e}"))?;
            remember_batch_limit(store, now_ms, got.batch_records);
            if let Some(through_at) = exp.browser_coverage_through_at {
                if through_at > 0 {
                    let _ = store.mark_browser_cloud_covered(&exp.source_id, through_at);
                }
            }
        }
        Ok(resp)
    }

    /// Encrypt pending metadata mutations (`categories`, `apps_meta`, `domains_meta`)
    /// into zero-knowledge `POST /v1/sync/push-meta` payload.
    pub fn prepare_meta_push(
        store: &LocalStore,
        keyring: &E2eeKeyring,
    ) -> Result<Option<PreparedMetaPush>, String> {
        let rows = store
            .list_pending_meta_mutations()
            .map_err(|e| format!("list_pending_meta_mutations: {e}"))?;
        let unsynced_icons = store
            .list_unsynced_app_icons(None, MAX_ICON_BATCH_COUNT)
            .map_err(|e| format!("list_unsynced_app_icons: {e}"))?;
        if rows.is_empty() && unsynced_icons.is_empty() {
            return Ok(None);
        }

        let mut categories = Vec::new();
        let mut apps_meta: Vec<RemoteAppMetaDelta> = Vec::new();
        let mut domains_meta = Vec::new();
        let mut mutation_keys = Vec::with_capacity(rows.len());
        let mut synced_icons: Vec<(String, String)> = Vec::new();

        for r in rows.into_iter().take(20) {
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&r.payload_json) {
                match r.entity_kind.as_str() {
                    "category" => {
                        let cid = val
                            .get("id")
                            .or_else(|| val.get("category_id"))
                            .and_then(|v| v.as_str())
                            .unwrap_or("other");
                        let updated_at = val
                            .get("updated_at")
                            .and_then(|v| v.as_i64())
                            .unwrap_or(r.updated_at);
                        let is_deleted = i32::from(
                            val.get("is_deleted")
                                .and_then(|v| v.as_bool())
                                .unwrap_or(false),
                        );
                        let is_system = i32::from(
                            val.get("is_system")
                                .and_then(|v| v.as_bool())
                                .unwrap_or(false),
                        );
                        let plain = CategoryMetaPlain {
                            name: val
                                .get("name")
                                .and_then(|v| v.as_str())
                                .unwrap_or(cid)
                                .to_string(),
                            subtitle: val
                                .get("subtitle")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string(),
                            color_hex: val
                                .get("color_hex")
                                .and_then(|v| v.as_str())
                                .unwrap_or("#4154B3")
                                .to_string(),
                            role: val
                                .get("role")
                                .and_then(|v| v.as_str())
                                .unwrap_or("neutral")
                                .to_string(),
                            sort_order: val
                                .get("sort_order")
                                .and_then(|v| v.as_i64())
                                .unwrap_or(0) as i32,
                            is_system,
                        };
                        let enc_meta = keyring.encrypt_json_b64(
                            &format!("v1:category:{cid}:{updated_at}"),
                            &plain,
                        )?;
                        categories.push(RemoteCategoryDelta {
                            category_id: cid.to_string(),
                            enc_meta,
                            is_deleted,
                            updated_at,
                            meta_seq: 0,
                        });
                    }
                    "app_name" => {
                        let edit: AppCustomNamePlain = serde_json::from_value(val)
                            .map_err(|e| format!("parse name edit: {e}"))?;
                        let os = if edit.app_key.starts_with("android:") {
                            "android"
                        } else {
                            "windows"
                        };
                        let app_tag = keyring.app_tag_hex(os, &edit.app_key);
                        let enc = keyring.encrypt_json_b64(
                            &format!("v1:app_meta:{app_tag}:{}", r.updated_at),
                            &edit,
                        )?;
                        apps_meta.push(RemoteAppMetaDelta {
                            app_tag,
                            enc_name_meta: Some(enc),
                            name_updated_at: Some(r.updated_at),
                            updated_at: r.updated_at,
                            ..Default::default()
                        });
                    }
                    "app_meta" => {
                        if let Some(ak) = val.get("app_key").and_then(|v| v.as_str()) {
                            let os = val
                                .get("os")
                                .and_then(|v| v.as_str())
                                .unwrap_or("windows");
                            let updated_at = val
                                .get("updated_at")
                                .and_then(|v| v.as_i64())
                                .unwrap_or(r.updated_at);
                            let cat = val
                                .get("category")
                                .and_then(|v| v.as_u64())
                                .unwrap_or(0) as u8;
                            let cat_id = val
                                .get("category_id")
                                .and_then(|v| v.as_str())
                                .map(str::to_string)
                                .unwrap_or_else(|| {
                                    Category::from_u8(cat).default_category_id().to_string()
                                });
                            let app_tag = keyring.app_tag_hex(os, ak);
                            let btag =
                                detect_browser_family(ak).map(|bf| keyring.browser_tag_hex(bf));
                            let plain = AppUserMetaPlain {
                                os: os.to_string(),
                                app_key: ak.to_string(),
                                category: cat,
                                category_id: cat_id,
                                brand_color: val
                                    .get("brand_color")
                                    .and_then(|v| v.as_str())
                                    .map(str::to_string),
                            };
                            let enc_user_meta = keyring.encrypt_json_b64(
                                &format!("v1:app_meta:{app_tag}:{updated_at}"),
                                &plain,
                            )?;
                            apps_meta.push(RemoteAppMetaDelta {
                                app_tag,
                                enc_user_meta: Some(enc_user_meta),
                                category_source: 1,
                                browser_tag: btag,
                                updated_at,
                                ..Default::default()
                            });
                        }
                    }
                    "domain_meta" => {
                        if let Some(dom) = val.get("domain").and_then(|v| v.as_str()) {
                            let updated_at = val
                                .get("updated_at")
                                .and_then(|v| v.as_i64())
                                .unwrap_or(r.updated_at);
                            let cat = val
                                .get("category")
                                .and_then(|v| v.as_u64())
                                .unwrap_or(0) as u8;
                            let cat_id = val
                                .get("category_id")
                                .and_then(|v| v.as_str())
                                .map(str::to_string)
                                .unwrap_or_else(|| {
                                    Category::from_u8(cat).default_category_id().to_string()
                                });
                            let domain_tag = keyring.domain_tag_hex(dom);
                            let plain = DomainUserMetaPlain {
                                domain: dom.to_ascii_lowercase(),
                                display_name: val
                                    .get("display_name")
                                    .and_then(|v| v.as_str())
                                    .map(str::to_string),
                                category: cat,
                                category_id: cat_id,
                                brand_color: val
                                    .get("brand_color")
                                    .and_then(|v| v.as_str())
                                    .map(str::to_string),
                            };
                            let enc_user_meta = keyring.encrypt_json_b64(
                                &format!("v1:domain_meta:{domain_tag}:{updated_at}"),
                                &plain,
                            )?;
                            domains_meta.push(RemoteDomainMetaDelta {
                                domain_tag,
                                enc_user_meta,
                                category_source: 1,
                                updated_at,
                                meta_seq: 0,
                            });
                        }
                    }
                    _ => {}
                }
            }
            mutation_keys.push(r.mutation_key);
        }

        let mut icon_bytes = 0usize;
        for icon in unsynced_icons {
            let eff_os = if icon.app_key.starts_with("android:") {
                "android"
            } else {
                icon.os.as_str()
            };
            let app_tag = keyring.app_tag_hex(eff_os, &icon.app_key);
            let enc_icon = keyring.encrypt_app_icon_b64(
                &app_tag,
                icon.updated_at,
                &icon.app_key,
                &icon.png_bytes,
            )?;
            if !synced_icons.is_empty() && icon_bytes + enc_icon.len() > MAX_ICON_BATCH_JSON_BYTES {
                break;
            }
            icon_bytes += enc_icon.len();
            if let Some(existing) = apps_meta.iter_mut().find(|a| a.app_tag == app_tag) {
                existing.enc_icon_meta = Some(enc_icon);
                existing.icon_updated_at = Some(icon.updated_at);
            } else {
                apps_meta.push(RemoteAppMetaDelta {
                    app_tag,
                    enc_icon_meta: Some(enc_icon),
                    icon_updated_at: Some(icon.updated_at),
                    updated_at: icon.updated_at,
                    ..Default::default()
                });
            }
            synced_icons.push((icon.app_key, icon.icon_hash));
        }

        let body_json = serde_json::to_string(&serde_json::json!({
            "categories": categories,
            "apps_meta": apps_meta,
            "domains_meta": domains_meta,
        }))
        .map_err(|e| format!("serialize meta push: {e}"))?;

        Ok(Some(PreparedMetaPush {
            mutation_keys,
            synced_icons,
            body_json,
        }))
    }

    pub fn apply_meta_push_ack(
        store: &LocalStore,
        mutation_keys: &[String],
        response_json: &str,
    ) -> Result<i64, String> {
        let (seq, _) =
            Self::apply_meta_push_ack_with_icons(store, mutation_keys, &[], response_json)?;
        Ok(seq)
    }

    pub fn apply_meta_push_ack_with_icons(
        store: &LocalStore,
        mutation_keys: &[String],
        synced_icons: &[(String, String)],
        response_json: &str,
    ) -> Result<(i64, usize), String> {
        #[derive(Deserialize)]
        struct Ack {
            ok: bool,
            #[serde(default)]
            latest_meta_seq: i64,
            #[serde(default)]
            icons_applied_count: usize,
        }
        let ack: Ack =
            serde_json::from_str(response_json).map_err(|e| format!("parse meta ack: {e}"))?;
        if !ack.ok {
            return Err("meta push rejected".to_string());
        }
        store
            .clear_pending_mutations(mutation_keys)
            .map_err(|e| format!("clear_pending_mutations: {e}"))?;
        let icons_marked =
            if !synced_icons.is_empty() && ack.icons_applied_count >= synced_icons.len() {
                store
                    .mark_app_icons_synced(synced_icons)
                    .map_err(|e| format!("mark_app_icons_synced: {e}"))?;
                synced_icons.len()
            } else {
                0
            };
        Ok((ack.latest_meta_seq, icons_marked))
    }

    pub fn build_pull_url(
        store: &LocalStore,
        base_url: &str,
        exclude_source_id: Option<&str>,
    ) -> Result<String, String> {
        Self::build_pull_url_with_opts(store, base_url, exclude_source_id, 0, false)
    }

    pub fn build_pull_url_with_opts(
        store: &LocalStore,
        base_url: &str,
        exclude_source_id: Option<&str>,
        now_ms: i64,
        include_storage: bool,
    ) -> Result<String, String> {
        let since_batch = store
            .get_kv("last_pull_batch_seq")
            .map_err(|e| e.to_string())?
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(0);
        // A manual icon repair only replays encrypted metadata. Leave both
        // committed cursors untouched until the entire pull succeeds.
        let since_meta = if store.get_kv("replay_icon_meta").map_err(|e| e.to_string())?.is_some() {
            0
        } else {
            store
                .get_kv("last_pull_meta_seq")
                .map_err(|e| e.to_string())?
                .and_then(|s| s.parse::<i64>().ok())
                .unwrap_or(0)
        };

        let mut url = format!(
            "{}/v1/sync/pull?since_batch_seq={since_batch}&since_meta_seq={since_meta}",
            base_url.trim_end_matches('/')
        );
        url.push_str("&paged=1");
        let limit = record_limit(store, "normal");
        if limit < MAX_BATCH_RECORDS_NORMAL {
            url.push_str(&format!("&page_records={limit}"));
        }
        if let Some(cursor) = store.get_kv("pull_cursor").ok().flatten()
            .filter(|c| !c.is_empty() && c.len() < 2200 && c.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-'))
        {
            url.push_str("&cursor=");
            url.push_str(&cursor);
        }
        // Fast cold-start catchup: local SQLite cache only retains 30 days, so skip >31-day batches!
        if since_batch == 0 && now_ms > 31 * 86_400_000 {
            let min_ts = now_ms - 31 * 86_400_000;
            url.push_str(&format!("&min_ts={min_ts}"));
        }
        if include_storage {
            url.push_str("&include_storage=1");
        }
        if let Some(ex) = exclude_source_id.filter(|s| !s.is_empty()) {
            url.push_str("&exclude_source_id=");
            url.push_str(ex);
        }
        let local_browsers = store.list_local_browser_sources().unwrap_or_default();
        if !local_browsers.is_empty() {
            let mut all_local: Vec<&str> = Vec::with_capacity(1 + local_browsers.len());
            if let Some(ex) = exclude_source_id.filter(|s| !s.is_empty()) {
                all_local.push(ex);
            }
            for b in &local_browsers {
                if !b.source_id.is_empty() && !all_local.contains(&b.source_id.as_str()) {
                    all_local.push(&b.source_id);
                }
            }
            if !all_local.is_empty() {
                url.push_str("&exclude_source_ids=");
                url.push_str(&all_local.join(","));
            }
        }
        Ok(url)
    }

    pub fn apply_pull_delta(
        store: &LocalStore,
        keyring: &E2eeKeyring,
        delta_json: &str,
        now_ms: i64,
    ) -> Result<usize, String> {
        Ok(Self::apply_pull_delta_detailed(store, keyring, delta_json, now_ms)?.records_applied)
    }

    pub fn apply_pull_delta_detailed(
        store: &LocalStore,
        keyring: &E2eeKeyring,
        delta_json: &str,
        now_ms: i64,
    ) -> Result<AppliedPullSummary, String> {
        let raw_delta: SyncPullDelta =
            serde_json::from_str(delta_json).map_err(|e| format!("parse pull delta: {e}"))?;

        let mut records = Vec::with_capacity(raw_delta.records.len());
        for item in &raw_delta.records {
            let (os, bf, rec) = Self::decrypt_ingest_record(keyring, &item.os, &item.record)?;
            records.push(DecryptedRemoteRecord {
                source_id: item.source_id.clone(),
                os,
                browser_family: bf,
                record: rec,
            });
        }

        let mut categories = Vec::with_capacity(raw_delta.categories.len());
        for cat in &raw_delta.categories {
            let plain: CategoryMetaPlain = keyring.decrypt_json_b64(
                &format!("v1:category:{}:{}", cat.category_id, cat.updated_at),
                &cat.enc_meta,
            )?;
            categories.push(DecryptedCategoryDelta {
                category_id: cat.category_id.clone(),
                plain,
                is_deleted: cat.is_deleted,
                updated_at: cat.updated_at,
            });
        }

        let mut apps_meta = Vec::new();
        for app in &raw_delta.apps_meta {
            // The three encrypted fields have independent lifetimes. Category
            // metadata must not mask a good name from the collector.
            let settings = app
                .enc_user_meta
                .as_ref()
                .map(|blob| {
                    keyring.decrypt_json_b64::<AppUserMetaPlain>(
                        &format!("v1:app_meta:{}:{}", app.app_tag, app.updated_at),
                        blob,
                    )
                })
                .transpose()?;
            let ingested = app
                .enc_ingest_meta
                .as_ref()
                .map(|blob| {
                    keyring.decrypt_json_b64::<AppIngestMetaPlain>(
                        &format!("v1:app_ingest:{}", app.app_tag),
                        blob,
                    )
                })
                .transpose()?;
            let at = app.name_updated_at.unwrap_or(app.updated_at);
            let edit = app
                .enc_name_meta
                .as_ref()
                .map(|blob| {
                    keyring.decrypt_json_b64::<AppCustomNamePlain>(
                        &format!("v1:app_meta:{}:{at}", app.app_tag),
                        blob,
                    )
                })
                .transpose()?;
            let icon_at = app.icon_updated_at.unwrap_or(app.updated_at);
            let icon = app
                .enc_icon_meta
                .as_ref()
                .map(|blob| keyring.decrypt_app_icon_b64(&app.app_tag, icon_at, blob))
                .transpose()?;
            let Some(key) = settings
                .as_ref()
                .map(|v| &v.app_key)
                .or_else(|| ingested.as_ref().map(|v| &v.app_key))
                .or_else(|| edit.as_ref().map(|v| &v.app_key))
                .or_else(|| icon.as_ref().map(|(k, _)| k))
            else {
                continue;
            };
            let os = if key.starts_with("android:") {
                "android"
            } else {
                "windows"
            };
            let name_edit = edit.as_ref().and_then(|v| {
                if v.reset {
                    Some((at, None))
                } else {
                    v.display_name
                        .as_deref()
                        .and_then(|s| valid_name(key, s))
                        .map(|s| (at, Some(s.to_owned())))
                }
            });
            let observed = ingested
                .as_ref()
                .map(|v| v.name.as_str())
                .and_then(|s| observed_name(key, s));
            let key_owned = key.clone();
            let icon_png = icon.map(|(_, png)| (icon_at, png));
            apps_meta.push(DecryptedAppMetaDelta {
                os: os.to_owned(),
                app_key: key_owned,
                observed_name: observed.map(str::to_owned),
                name_edit,
                icon_png,
                settings,
                category_source: app.category_source,
                updated_at: app.updated_at,
            });
        }

        let mut domains_meta = Vec::with_capacity(raw_delta.domains_meta.len());
        for dom in &raw_delta.domains_meta {
            let plain: DomainUserMetaPlain = keyring.decrypt_json_b64(
                &format!("v1:domain_meta:{}:{}", dom.domain_tag, dom.updated_at),
                &dom.enc_user_meta,
            )?;
            domains_meta.push(DecryptedDomainMetaDelta {
                domain: plain.domain,
                display_name: plain.display_name,
                category: plain.category,
                category_id: plain.category_id,
                category_source: dom.category_source,
                brand_color: plain.brand_color,
                updated_at: dom.updated_at,
            });
        }

        let dec_delta = DecryptedPullDelta {
            pull_cursor: raw_delta.pull_cursor,
            latest_batch_seq: raw_delta.latest_batch_seq,
            has_more_batches: raw_delta.has_more_batches,
            latest_meta_seq: raw_delta.latest_meta_seq,
            records,
            apps_meta,
            domains_meta,
            categories,
            health_alerts: raw_delta.health_alerts,
        };

        let count = store
            .apply_decrypted_remote_delta(&dec_delta, now_ms)
            .map_err(|e| format!("apply_decrypted_remote_delta: {e}"))?;

        if let Some(mut cs) = raw_delta.cloud_storage {
            cs.measured_at.get_or_insert(now_ms);
            remember_batch_limit(store, now_ms, cs.batch_records);
            save_cached_cloud_storage(store, &cs);
        }

        Ok(AppliedPullSummary {
            records_applied: count,
            has_more_batches: dec_delta.has_more_batches,
            latest_batch_seq: dec_delta.latest_batch_seq,
            latest_meta_seq: dec_delta.latest_meta_seq,
        })
    }

    // ---------- Zero-Knowledge Encrypted Cloud History Search & Export Helpers ----------

    #[allow(clippy::too_many_arguments)]
    pub fn build_cloud_history_search_url(
        keyring: &E2eeKeyring,
        base_url: &str,
        from_ms: i64,
        to_ms: i64,
        kind: &str, // "all" | "web" | "app"
        query: Option<&str>,
        domain: Option<&str>,
        origin_kind: Option<u8>,
        limit: usize,
    ) -> String {
        Self::build_cloud_history_search_url_v2(
            keyring,
            base_url,
            from_ms,
            to_ms,
            kind,
            query,
            domain,
            origin_kind,
            limit,
            false,
            false,
            None,
        )
    }

    fn history_fetch_limit(limit: usize) -> usize {
        (limit.clamp(1, 250) * 3).min(500)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn build_cloud_history_search_url_v2(
        keyring: &E2eeKeyring,
        base_url: &str,
        from_ms: i64,
        to_ms: i64,
        kind: &str, // "all" | "web" | "app"
        query: Option<&str>,
        domain: Option<&str>,
        origin_kind: Option<u8>,
        limit: usize,
        stream_blobs: bool,
        skip_r2: bool,
        store: Option<&LocalStore>,
    ) -> String {
        let fetch_limit = Self::history_fetch_limit(limit);
        let clean_kind = match kind.trim().to_ascii_lowercase().as_str() {
            "web" => "web",
            "app" => "app",
            _ => "all",
        };
        let mut url = format!(
            "{}/v1/history/search?from={from_ms}&to={to_ms}&kind={clean_kind}&limit={fetch_limit}",
            base_url.trim_end_matches('/')
        );
        if stream_blobs {
            url.push_str("&stream_blobs=1");
        }
        if skip_r2 {
            url.push_str("&skip_r2=1");
        }
        if let Some(ok) = origin_kind {
            url.push_str(&format!("&origin_kind={ok}"));
        }
        // Older clients require every app hit to contain an encrypted window title.
        if clean_kind != "web"
            && origin_kind != Some(0)
            && domain.is_none_or(|d| d.trim().is_empty())
        {
            let keys = query
                .filter(|q| !q.trim().is_empty())
                .and_then(|q| store?.matching_android_keys(q).ok());
            // An unrelated keyword should not fill a mixed result set with phone usage.
            if origin_kind == Some(1) || keys.as_ref().is_none_or(|keys| !keys.is_empty()) {
                url.push_str("&android_apps=1");
            }
            // Very broad matches (e.g. "com") use the bounded recent window instead
            // of sending a URL that could exceed the Worker's request size limit.
            if let Some(keys) = keys.filter(|k| (1..=256).contains(&k.len())) {
                let tags: Vec<_> = keys
                    .iter()
                    .map(|k| keyring.app_tag_hex("android", k))
                    .collect();
                url.push_str("&android_tags=");
                url.push_str(&tags.join(","));
            }
        }
        if let Some(d) = domain.map(str::trim).filter(|s| !s.is_empty()) {
            url.push_str("&domain_tag=");
            url.push_str(&keyring.domain_tag_hex(d));
        }
        let (q_bf, q_pbits) = keyring.compute_query_bloom(query, domain);
        if q_bf.iter().any(|&w| w != 0) {
            let bf_csv = q_bf
                .iter()
                .map(|w| w.to_string())
                .collect::<Vec<_>>()
                .join(",");
            url.push_str("&bf=");
            url.push_str(&bf_csv);
        }
        if !q_pbits.is_empty() {
            let pbits_csv = q_pbits
                .iter()
                .map(|b| b.to_string())
                .collect::<Vec<_>>()
                .join(",");
            url.push_str("&pbits=");
            url.push_str(&pbits_csv);
        }
        url
    }

    pub fn decrypt_cloud_history_response(
        keyring: &E2eeKeyring,
        resp_json: &str,
        query: Option<&str>,
        domain: Option<&str>,
        limit: usize,
    ) -> Result<(Vec<WebVisitRecord>, Vec<CoalescedAppTitleSession>, usize), String> {
        #[derive(Deserialize)]
        struct RawEncryptedVisitItem {
            record_id: String,
            source_id: String,
            url_tag: String,
            enc_url: String,
            #[serde(default)]
            enc_title: Option<String>,
            visited_at: i64,
            origin_kind: u8,
            #[serde(default)]
            origin_visit_id: Option<String>,
        }
        #[derive(Deserialize)]
        struct RawEncryptedAppTitleItem {
            record_id: String,
            source_id: String,
            #[serde(default)]
            os: String,
            app_tag: String,
            #[serde(default)]
            enc_app_meta: Option<String>,
            title_tag: Option<String>,
            enc_window_title: Option<String>,
            start_at: i64,
            end_at: i64,
            #[serde(default)]
            active_ms: i64,
        }
        #[derive(Deserialize)]
        struct RawUnifiedSearchResp {
            #[serde(default)]
            web_items: Vec<RawEncryptedVisitItem>,
            #[serde(default)]
            app_items: Vec<RawEncryptedAppTitleItem>,
            #[serde(default)]
            r2_partitions_scanned: usize,
        }

        let parsed: RawUnifiedSearchResp =
            serde_json::from_str(resp_json).map_err(|e| format!("parse cloud history: {e}"))?;
        let q_lower = query
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_lowercase);
        let d_lower = domain
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_ascii_lowercase());

        let mut web_out = Vec::with_capacity(parsed.web_items.len().min(limit));
        for it in parsed.web_items {
            let Ok(url) =
                keyring.decrypt_str_b64(&format!("v1:page_url:{}", it.url_tag), &it.enc_url)
            else {
                continue;
            };
            let dom = extract_domain_from_url(&url);
            let title = match it.enc_title.as_deref() {
                Some(ct) => keyring
                    .decrypt_str_b64(&format!("v1:page_title:{}", it.url_tag), ct)
                    .ok(),
                None => None,
            };

            if let Some(ref d) = d_lower {
                if !crate::web_history::domain_matches_filter(&dom, d) {
                    continue;
                }
            }
            if let Some(ref q) = q_lower {
                let hay_dom = dom.to_lowercase();
                let hay_title = title.as_deref().unwrap_or("").to_lowercase();
                if !url_text_matches_query(&url, q)
                    && !hay_dom.contains(q)
                    && !hay_title.contains(q)
                {
                    continue;
                }
            }

            web_out.push(WebVisitRecord {
                record_id: it.record_id,
                source_id: it.source_id,
                url,
                domain: dom,
                title,
                visited_at: it.visited_at,
                origin_kind: it.origin_kind,
                origin_visit_id: it.origin_visit_id,
            });
            if web_out.len() >= limit {
                break;
            }
        }

        let mut app_out = Vec::with_capacity(parsed.app_items.len());
        for it in parsed.app_items {
            let meta = it.enc_app_meta.as_deref().and_then(|ct| {
                keyring
                    .decrypt_json_b64::<AppIngestMetaPlain>(
                        &format!("v1:app_ingest:{}", it.app_tag),
                        ct,
                    )
                    .ok()
            });
            let window_title = match (it.title_tag, it.enc_window_title) {
                (Some(tag), Some(ct)) => {
                    let Ok(title) = keyring.decrypt_str_b64(&format!("v1:app_title:{tag}"), &ct)
                    else {
                        continue;
                    };
                    Some(title)
                }
                (None, None) if meta.as_ref().is_some_and(|m| m.os == "android") => None,
                _ => continue,
            };
            let (eff_os, app_key, obs_name, browser_family) = match meta {
                Some(m) => {
                    let obs = observed_name(&m.app_key, &m.name).map(str::to_owned);
                    (
                        if m.os.is_empty() { it.os.clone() } else { m.os },
                        m.app_key,
                        obs,
                        m.browser_family,
                    )
                }
                None => (
                    if it.os.is_empty() {
                        "windows".to_string()
                    } else {
                        it.os.clone()
                    },
                    format!("app_tag:{}", it.app_tag),
                    None,
                    None,
                ),
            };
            // Note: final query substring post-filtering on `app_out` happens inside
            // `enrich_history_search_items` AFTER resolving custom/preset app names!
            let dur = (it.end_at - it.start_at).max(0);
            app_out.push(CoalescedAppTitleSession {
                record_id: it.record_id,
                source_id: it.source_id,
                os: eff_os,
                app_key,
                observed_app_name: obs_name,
                browser_family,
                window_title,
                start_at: it.start_at,
                end_at: it.end_at,
                active_ms: if it.active_ms > 0 { it.active_ms } else { dur },
            });
        }

        Ok((web_out, app_out, parsed.r2_partitions_scanned))
    }

    pub fn extract_matched_manifests_from_search_response(
        resp_json: &str,
    ) -> Vec<ColdManifestDescriptor> {
        #[derive(Deserialize)]
        struct Envelope {
            #[serde(default)]
            matched_manifests: Vec<ColdManifestDescriptor>,
        }
        serde_json::from_str::<Envelope>(resp_json)
            .map(|e| e.matched_manifests)
            .unwrap_or_default()
    }

    pub fn parse_archive_manifests_response(
        resp_json: &str,
    ) -> Result<Vec<ColdManifestDescriptor>, String> {
        #[derive(Deserialize)]
        struct Envelope {
            #[serde(default)]
            manifests: Vec<ColdManifestDescriptor>,
        }
        serde_json::from_str::<Envelope>(resp_json)
            .map(|e| e.manifests)
            .map_err(|e| format!("parse archive manifests: {e}"))
    }

    #[allow(clippy::too_many_arguments)]
    pub fn merge_and_enrich_cloud_history(
        store: &LocalStore,
        keyring: Option<&E2eeKeyring>,
        resp_json: Option<&str>,
        from_ms: i64,
        to_ms: i64,
        kind: &str,
        query: Option<&str>,
        domain: Option<&str>,
        origin_kind: Option<u8>,
        tz: chrono_tz::Tz,
        day_cutoff_hour: u8,
        limit: usize,
    ) -> Result<UnifiedHistorySearchResponse, String> {
        Self::merge_and_enrich_cloud_history_with_psta(
            store,
            keyring,
            resp_json,
            &[],
            from_ms,
            to_ms,
            kind,
            query,
            domain,
            origin_kind,
            tz,
            day_cutoff_hour,
            limit,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn merge_and_enrich_cloud_history_with_psta(
        store: &LocalStore,
        keyring: Option<&E2eeKeyring>,
        resp_json: Option<&str>,
        cold_psta_blobs: &[Vec<u8>],
        from_ms: i64,
        to_ms: i64,
        kind: &str,
        query: Option<&str>,
        domain: Option<&str>,
        origin_kind: Option<u8>,
        tz: chrono_tz::Tz,
        day_cutoff_hour: u8,
        limit: usize,
    ) -> Result<UnifiedHistorySearchResponse, String> {
        let Some((ring, json)) = keyring.zip(resp_json.filter(|s| !s.trim().is_empty())) else {
            let items = search_unified_history(
                store,
                from_ms,
                to_ms,
                query,
                domain,
                kind,
                origin_kind,
                tz,
                day_cutoff_hour,
                limit,
            )
            .map_err(|e| e.to_string())?;
            return Ok(UnifiedHistorySearchResponse {
                items,
                r2_partitions_scanned: 0,
            });
        };

        // Keep the bounded candidate window already requested from the Worker.
        // Truncating before combining visits can hide an intervening navigation.
        let fetch_limit = Self::history_fetch_limit(limit);
        let (cloud_web, cloud_apps, server_r2_scanned) =
            Self::decrypt_cloud_history_response(ring, json, query, domain, fetch_limit)?;
        let r2_partitions_scanned = server_r2_scanned + cold_psta_blobs.len();

        let kind_norm = kind.trim().to_ascii_lowercase();
        let has_domain = domain.map(str::trim).is_some_and(|s| !s.is_empty());
        let include_web = kind_norm != "app";
        let include_app = kind_norm != "web" && !has_domain;
        let raw_scan_cap = (limit * 12).clamp(300, 4000);

        let mut web_seen = HashSet::new();
        let mut merged_web = Vec::new();
        let mut app_seen = HashSet::new();
        let mut merged_apps = Vec::new();

        if include_web {
            for w in cloud_web {
                if web_seen.insert(w.record_id.clone()) {
                    merged_web.push(w);
                }
            }
        }
        if include_app {
            for a in cloud_apps {
                if origin_kind.is_none_or(|k| k == a.origin_kind())
                    && app_seen.insert(a.record_id.clone())
                {
                    merged_apps.push(a);
                }
            }
        }

        // Streamed zero-Worker-CPU cold `PSTA v1` partitions
        let app_names = if include_app && !cold_psta_blobs.is_empty() {
            store.load_app_names().map_err(|e| e.to_string())?
        } else {
            Default::default()
        };
        for blob in cold_psta_blobs {
            let need_web = include_web && merged_web.len() < fetch_limit;
            let need_app = include_app && merged_apps.len() < raw_scan_cap;
            if !need_web && !need_app {
                break;
            }
            if let Ok((p_web, p_app)) = search_psta_with_app_names(
                blob,
                ring,
                from_ms,
                to_ms,
                need_web,
                need_app,
                query,
                domain,
                origin_kind,
                fetch_limit,
                raw_scan_cap,
                &app_names,
            ) {
                for w in p_web {
                    if web_seen.insert(w.record_id.clone()) {
                        merged_web.push(w);
                    }
                }
                for a in p_app {
                    if app_seen.insert(a.record_id.clone()) {
                        merged_apps.push(a);
                    }
                }
            }
        }

        let web_groups = if include_web {
            history_visits(
                store,
                from_ms,
                to_ms,
                query,
                domain,
                origin_kind,
                tz,
                day_cutoff_hour,
                limit,
                merged_web,
            )
            .map_err(|e| e.to_string())?
        } else {
            Vec::new()
        };

        if include_app {
            let local_apps = local_history_apps(store, from_ms, to_ms, origin_kind, query, raw_scan_cap)
                .map_err(|e| e.to_string())?;
            merged_apps.extend(
                local_apps.into_iter().filter(|a| app_seen.insert(a.record_id.clone())),
            );
        }

        let items = enrich_history_search_items(
            store,
            web_groups,
            merged_apps,
            query,
            from_ms,
            to_ms,
            tz,
            day_cutoff_hour,
            limit,
        )
        .map_err(|e| e.to_string())?;

        Ok(UnifiedHistorySearchResponse {
            items,
            r2_partitions_scanned,
        })
    }

    /// Decrypt encrypted NDJSON lines returned by `POST /v1/export` back into plaintext NDJSON.
    pub fn decrypt_cloud_export_ndjson(
        keyring: &E2eeKeyring,
        encrypted_ndjson: &str,
    ) -> Result<String, String> {
        #[derive(Deserialize)]
        struct ExportLine {
            source_id: String,
            #[serde(default)]
            os: String,
            #[serde(flatten)]
            record: EncryptedIngestRecord,
        }

        let mut out_lines = Vec::new();
        for line in encrypted_ndjson.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let parsed: ExportLine =
                serde_json::from_str(trimmed).map_err(|e| format!("parse export line: {e}"))?;
            let (os, bf, rec) = Self::decrypt_ingest_record(keyring, &parsed.os, &parsed.record)?;
            let plain_json = match rec {
                IngestRecord::AppSession {
                    record_id,
                    app_key,
                    app_name,
                    browser_family,
                    window_title,
                    start_at,
                    end_at,
                    quality,
                    is_continued,
                } => serde_json::json!({
                    "kind": "app_session",
                    "record_id": record_id,
                    "source_id": parsed.source_id,
                    "os": os,
                    "app_key": app_key,
                    "app_name": app_name,
                    "browser_family": browser_family.or(bf),
                    "window_title": window_title,
                    "start_at": start_at,
                    "end_at": end_at,
                    "quality": quality,
                    "is_continued": is_continued,
                }),
                IngestRecord::WebSession {
                    record_id,
                    browser_family,
                    url,
                    domain,
                    title,
                    start_at,
                    end_at,
                    quality,
                    is_continued,
                } => serde_json::json!({
                    "kind": "web_session",
                    "record_id": record_id,
                    "source_id": parsed.source_id,
                    "os": os,
                    "browser_family": browser_family.or(bf),
                    "url": url,
                    "domain": domain,
                    "title": title,
                    "start_at": start_at,
                    "end_at": end_at,
                    "quality": quality,
                    "is_continued": is_continued,
                }),
                IngestRecord::WebVisit {
                    record_id,
                    url,
                    domain,
                    title,
                    visited_at,
                    origin_kind,
                    origin_visit_id,
                } => serde_json::json!({
                    "kind": "web_visit",
                    "record_id": record_id,
                    "source_id": parsed.source_id,
                    "os": os,
                    "url": url,
                    "domain": domain,
                    "title": title,
                    "visited_at": visited_at,
                    "origin_kind": origin_kind,
                    "origin_visit_id": origin_visit_id,
                }),
                IngestRecord::DeviceState {
                    record_id,
                    state_kind,
                    state,
                    start_at,
                    end_at,
                    quality,
                    is_continued,
                } => serde_json::json!({
                    "kind": "device_state",
                    "record_id": record_id,
                    "source_id": parsed.source_id,
                    "os": os,
                    "state_kind": state_kind,
                    "state": state,
                    "start_at": start_at,
                    "end_at": end_at,
                    "quality": quality,
                    "is_continued": is_continued,
                }),
                IngestRecord::CollectionGap {
                    record_id,
                    stream_kind,
                    reason,
                    start_at,
                    end_at,
                    quality,
                    is_continued,
                } => serde_json::json!({
                    "kind": "collection_gap",
                    "record_id": record_id,
                    "source_id": parsed.source_id,
                    "os": os,
                    "stream_kind": stream_kind,
                    "reason": reason,
                    "start_at": start_at,
                    "end_at": end_at,
                    "quality": quality,
                    "is_continued": is_continued,
                }),
            };
            out_lines.push(plain_json.to_string());
        }
        Ok(out_lines.join("\n"))
    }

    /// Merge decrypted cold `PSTA v1` blobs + hot D1 encrypted NDJSON into deduplicated plaintext NDJSON.
    pub fn merge_hybrid_export_ndjson(
        keyring: &E2eeKeyring,
        hot_encrypted_ndjson: &str,
        cold_psta_blobs: &[Vec<u8>],
        from_ms: i64,
        to_ms: i64,
    ) -> Result<String, String> {
        let mut seen = HashSet::new();
        let mut out_lines = Vec::new();

        for blob in cold_psta_blobs {
            for (dedupe_key, line) in
                decode_psta_v1_to_plain_ndjson_lines(blob, keyring, from_ms, to_ms)?
            {
                if seen.insert(dedupe_key) {
                    out_lines.push(line);
                }
            }
        }

        let hot_plain = Self::decrypt_cloud_export_ndjson(keyring, hot_encrypted_ndjson)?;
        for line in hot_plain.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) {
                let kind = val.get("kind").and_then(|v| v.as_str()).unwrap_or("");
                let sid = val.get("source_id").and_then(|v| v.as_str()).unwrap_or("");
                let rid = val.get("record_id").and_then(|v| v.as_str()).unwrap_or("");
                let key = format!("{kind}|{sid}|{rid}");
                if !seen.insert(key) {
                    continue;
                }
            }
            out_lines.push(trimmed.to_string());
        }

        Ok(out_lines.join("\n"))
    }
}
