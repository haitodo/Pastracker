pub mod app_resolver;
pub mod credentials;
pub mod installed_apps;
pub mod native_messaging;
pub mod task_scheduler;
#[cfg(windows)]
mod tray;
pub mod win_events;
pub mod winhttp;

use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Sender};
use std::thread;
use std::time::Duration;

use pastracker_core::analytics::parse_tz;
use pastracker_core::cf_analytics::{
    CF_BILLABLE_CACHE_TTL_MS, CF_GRAPHQL_ENDPOINT, CF_USAGE_BG_SYNC_TTL_MS,
    CF_USAGE_UI_CACHE_TTL_MS, CloudflareUsageReport, build_billable_usage_url,
    build_fallback_usage_report, build_graphql_usage_request_body, load_cached_billable,
    load_cached_cloud_storage, load_cached_usage_report, load_monitor_config,
    parse_billable_usage_response, parse_graphql_usage_response, save_cached_billable,
    save_cached_usage_report, should_refresh_usage_cache,
};
use pastracker_core::models::{
    ActivityTimelineLive, ColdManifestDescriptor, CoverageUpdate, UnifiedHistorySearchResponse,
};
use pastracker_core::psta::verify_psta_sha256;
use pastracker_core::sync::{SansIoSync, normalize_cloud_base_url};
use pastracker_core::{E2eeKeyring, LocalStore};
use serde::{Deserialize, Serialize};

use crate::credentials::{
    CRED_APP_SYNC_TOKEN_KEY, CRED_CF_ANALYTICS_TOKEN_KEY, CRED_INGEST_TOKEN_KEY,
    load_or_init_e2ee_keyring, load_secret,
};
use crate::win_events::{CollectorCommand, now_utc_ms};

/// The UI and automatic sync run in different processes. An OS lock also
/// releases on a crash and never holds a SQLite write lock across HTTP.
fn sync_lock(db_path: &Path, wait: bool) -> Result<File, String> {
    let file = File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(db_path.with_extension("sync.lock"))
        .map_err(|e| e.to_string())?;
    let mut retries = if wait { 20 } else { 0 };
    loop {
        match file.try_lock() {
            Ok(()) => return Ok(file),
            Err(std::fs::TryLockError::WouldBlock) if retries > 0 => {
                retries -= 1;
                thread::sleep(Duration::from_millis(100));
            }
            Err(std::fs::TryLockError::WouldBlock) => {
                return Err("別の同期処理が進行中です。数秒後に再度お試しください。".into());
            }
            Err(e) => return Err(e.to_string()),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct CloudSyncResult {
    pub pushed_records: usize,
    pub pushed_meta: usize,
    pub pulled_records: usize,
    pub latest_batch_seq: i64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct CloudHotCounts {
    #[serde(default)]
    pub app_session: usize,
    #[serde(default)]
    pub web_session: usize,
    #[serde(default)]
    pub web_visit: usize,
    #[serde(default)]
    pub device_state: usize,
    #[serde(default)]
    pub collection_gap: usize,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct CloudArchiveStatus {
    #[serde(default)]
    pub r2_enabled: bool,
    #[serde(default)]
    pub hot_retention_days: u32,
    #[serde(default)]
    pub d1_size_bytes: u64,
    #[serde(default)]
    pub d1_hot_counts: CloudHotCounts,
    #[serde(default)]
    pub r2_active_manifests: usize,
    #[serde(default)]
    pub r2_total_records: usize,
    #[serde(default)]
    pub r2_compressed_bytes: u64,
    pub r2_oldest_ym: Option<String>,
    pub r2_newest_ym: Option<String>,
    #[serde(default)]
    pub r2_oldest_day: Option<String>,
    #[serde(default)]
    pub r2_newest_day: Option<String>,
    #[serde(default)]
    pub r2_hard_cap_bytes: u64,
    #[serde(default)]
    pub r2_cap_reached: bool,
    #[serde(default)]
    pub r2_cap_reason: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct CloudArchiveRunResult {
    #[serde(default)]
    pub r2_enabled: bool,
    #[serde(default)]
    pub hot_retention_days: u32,
    #[serde(default)]
    pub archived_partitions: usize,
    #[serde(default)]
    pub archived_records: usize,
    #[serde(default)]
    pub gc_deleted_pages: usize,
    #[serde(default)]
    pub gc_deleted_titles: usize,
    #[serde(default)]
    pub pruned_batches: usize,
    #[serde(default)]
    pub r2_cap_reached: bool,
    #[serde(default)]
    pub r2_cap_reason: Option<String>,
}

/// Called only in the on-demand sync child. Recheck settings after spawning.
/// No credentials, endpoints or activity records are put on the command line.
pub fn run_background_sync(db_path: &Path) -> Result<(), String> {
    let _guard = sync_lock(db_path, false)?;
    let store = LocalStore::open(db_path).map_err(|e| e.to_string())?;
    let Some(endpoint) = win_events::cloud_endpoint(&store) else {
        return Ok(());
    };
    let Some(source_id) = store
        .get_kv("windows_source_id")
        .map_err(|e| e.to_string())?
    else {
        return Ok(());
    };
    if store
        .get_pause_state()
        .map_err(|e| e.to_string())?
        .is_paused
    {
        return Ok(());
    }
    let ingest_tok = load_secret(CRED_INGEST_TOKEN_KEY).ok().flatten();
    let app_tok = load_secret(CRED_APP_SYNC_TOKEN_KEY).ok().flatten();
    if ingest_tok.is_none() && app_tok.is_none() {
        return Ok(());
    }
    let (_, keyring) = load_or_init_e2ee_keyring()?;
    execute_cloud_sync(
        &store,
        &source_id,
        &endpoint,
        ingest_tok.as_deref(),
        app_tok.as_deref(),
        &keyring,
    )
    .map(|_| ())
}

fn execute_cloud_sync(
    store: &LocalStore,
    source_id: &str,
    endpoint_or_base: &str,
    ingest_token: Option<&str>,
    app_sync_token: Option<&str>,
    keyring: &E2eeKeyring,
) -> Result<CloudSyncResult, String> {
    let Some(base_url) = normalize_cloud_base_url(endpoint_or_base) else {
        return Err("有効なクラウド API URL（https://...）を設定してください。".to_string());
    };

    let mut result = CloudSyncResult::default();

    // 1. Push local pending log batches (`POST /v2/ingest` multi-source coalesced E2EE)
    if let Some(ing_tok) = ingest_token.filter(|s| !s.trim().is_empty()) {
        let auth_header = format!("Bearer {}", ing_tok.trim());
        let ingest_url = format!("{base_url}/v2/ingest");
        let is_paused = store
            .get_pause_state()
            .map(|p| p.is_paused)
            .unwrap_or(false);
        let sync_mode = if store.has_pending_at_least(1_001).unwrap_or(false) {
            "backfill"
        } else {
            "normal"
        };

        for page in 0..20 {
            let now_ms = now_utc_ms();
            let coverage = if page == 0 {
                vec![CoverageUpdate {
                    stream_kind: "app".to_string(),
                    through_at: now_ms,
                    status: if is_paused { "paused" } else { "ok" }.to_string(),
                }]
            } else {
                Vec::new()
            };

            let Some(prepared) = SansIoSync::prepare_multi_ingest_batch(
                store, keyring, source_id, "windows", sync_mode, coverage,
            )?
            else {
                break;
            };

            let resp = winhttp::send_https_request(
                "POST",
                &ingest_url,
                &[
                    ("Content-Type", "application/json"),
                    ("Authorization", &auth_header),
                ],
                Some(&prepared.body_json),
            )?;
            if resp.status != 200 {
                return Err(format!("Ingest HTTP {}: {}", resp.status, resp.body));
            }
            let ack = SansIoSync::apply_multi_ingest_ack(
                store,
                &prepared.items,
                &resp.body,
                now_ms,
            )?;
            result.pushed_records += ack.results.iter().map(|r| r.accepted_count).sum::<usize>();

            if sync_mode == "backfill" {
                thread::sleep(Duration::from_millis(250));
            }
        }
    }

    // 2. Metadata LWW push + multi-device delta pull (`pst_app_*`)
    if let Some(app_tok) = app_sync_token.filter(|s| !s.trim().is_empty()) {
        let auth_header = format!("Bearer {}", app_tok.trim());

        // 2a. Push encrypted category / app_meta / domain_meta mutations (`POST /v1/sync/push-meta`)
        if let Some(meta_push) = SansIoSync::prepare_meta_push(store, keyring)? {
            let meta_url = format!("{base_url}/v1/sync/push-meta");
            let resp = winhttp::send_https_request(
                "POST",
                &meta_url,
                &[
                    ("Content-Type", "application/json"),
                    ("Authorization", &auth_header),
                ],
                Some(&meta_push.body_json),
            )?;
            if resp.status != 200 {
                return Err(format!("Meta push HTTP {}: {}", resp.status, resp.body));
            }
            let count = meta_push.mutation_keys.len();
            SansIoSync::apply_meta_push_ack_with_icons(
                store,
                &meta_push.mutation_keys,
                &meta_push.synced_icons,
                &resp.body,
            )?;
            result.pushed_meta += count;
        }

        // 2b. Pull & decrypt multi-device records, metadata, health alerts & zero-scan storage summary
        for pull_page in 0..10 {
            let now_ms = now_utc_ms();
            let pull_url = SansIoSync::build_pull_url_with_opts(
                store,
                &base_url,
                Some(source_id),
                now_ms,
                pull_page == 0,
            )?;
            let resp = winhttp::send_https_request(
                "GET",
                &pull_url,
                &[("Authorization", &auth_header)],
                None,
            )?;
            if resp.status != 200 {
                return Err(format!("Sync pull HTTP {}: {}", resp.status, resp.body));
            }
            let summary =
                SansIoSync::apply_pull_delta_detailed(store, keyring, &resp.body, now_ms)?;
            result.pulled_records += summary.records_applied;
            result.latest_batch_seq = summary.latest_batch_seq;
            if !summary.has_more_batches {
                break;
            }
        }
    }

    // 3. Piggyback zero-cost Cloudflare GraphQL Analytics refresh onto sync child (max once per 15m, never resident-polled!)
    let now_ms = now_utc_ms();
    if should_refresh_usage_cache(store, now_ms, CF_USAGE_BG_SYNC_TTL_MS) {
        let _ = refresh_cloudflare_usage_internal(store, false);
    }

    Ok(result)
}

fn fetch_or_cache_cold_psta_blobs(
    store: &LocalStore,
    base_url: &str,
    app_sync_token: &str,
    manifests: &[ColdManifestDescriptor],
) -> Result<Vec<Vec<u8>>, String> {
    if manifests.is_empty() {
        return Ok(Vec::new());
    }
    let auth = format!("Bearer {}", app_sync_token.trim());
    let now_ms = now_utc_ms();
    let mut blobs = Vec::with_capacity(manifests.len());

    for m in manifests {
        if let Ok(Some(cached)) = store.get_cached_psta_blob(&m.manifest_id, &m.sha256_hex, now_ms)
        {
            blobs.push(cached);
            continue;
        }
        let encoded_id = winhttp::url_encode_component(&m.manifest_id);
        let blob_url = format!("{base_url}/v1/archive/blob/{encoded_id}");
        let resp =
            winhttp::send_https_request_bytes("GET", &blob_url, &[("Authorization", &auth)], None)?;
        if resp.status == 404 {
            continue;
        }
        if resp.status != 200 {
            return Err(format!(
                "Archive blob HTTP {}: {}",
                resp.status,
                String::from_utf8_lossy(&resp.bytes)
            ));
        }
        verify_psta_sha256(&resp.bytes, &m.sha256_hex)?;
        let _ = store.put_cached_psta_blob(&m.manifest_id, &m.sha256_hex, &resp.bytes, now_ms);
        blobs.push(resp.bytes);
    }

    Ok(blobs)
}

fn refresh_cloudflare_usage_internal(
    store: &LocalStore,
    force_refresh: bool,
) -> Result<CloudflareUsageReport, String> {
    let now_ms = now_utc_ms();
    let token_opt = load_secret(CRED_CF_ANALYTICS_TOKEN_KEY)
        .ok()
        .flatten()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let config = load_monitor_config(store, token_opt.is_some());

    if config.account_id.trim().is_empty() || token_opt.is_none() {
        return Ok(load_cached_usage_report(store, &config, now_ms));
    }
    if !force_refresh && !should_refresh_usage_cache(store, now_ms, CF_USAGE_UI_CACHE_TTL_MS) {
        return Ok(load_cached_usage_report(store, &config, now_ms));
    }

    let token = token_opt.unwrap();
    let auth_header = format!("Bearer {token}");
    let gql_body = build_graphql_usage_request_body(&config.account_id, now_ms)?;
    let gql_resp = winhttp::send_https_request(
        "POST",
        CF_GRAPHQL_ENDPOINT,
        &[
            ("Content-Type", "application/json"),
            ("Authorization", &auth_header),
        ],
        Some(&gql_body),
    )?;
    if gql_resp.status != 200 {
        let err_msg = format!(
            "Cloudflare GraphQL HTTP {}: {}",
            gql_resp.status,
            gql_resp.body.chars().take(240).collect::<String>()
        );
        if force_refresh {
            return Err(err_msg);
        }
        return Ok(build_fallback_usage_report(
            &config,
            now_ms,
            load_cached_cloud_storage(store),
            Some(err_msg),
        ));
    }

    // Optional Billable Usage API (max once per 24h unless force_refresh; graceful fallback if 403/Alpha)
    let mut billable_warning: Option<String> = None;
    let billable = if config.billable_enabled {
        let cached = load_cached_billable(store);
        let fresh_enough = cached
            .as_ref()
            .is_some_and(|(_, ts)| !force_refresh && now_ms.saturating_sub(*ts) < CF_BILLABLE_CACHE_TTL_MS);
        if fresh_enough {
            cached.map(|(b, _)| b)
        } else if let Ok(b_url) = build_billable_usage_url(&config.account_id) {
            match winhttp::send_https_request("GET", &b_url, &[("Authorization", &auth_header)], None) {
                Ok(b_resp) if b_resp.status == 200 => match parse_billable_usage_response(&b_resp.body, now_ms) {
                    Ok(snap) => {
                        save_cached_billable(store, &snap, now_ms);
                        Some(snap)
                    }
                    Err(e) => {
                        billable_warning = Some(format!("Billable Usage API 取得スキップ: {e}"));
                        cached.map(|(b, _)| b)
                    }
                },
                Ok(b_resp) => {
                    billable_warning = Some(format!(
                        "Billable Usage API HTTP {}（Billing Read 権限がない場合は GraphQL 推定値のみ表示します）",
                        b_resp.status
                    ));
                    cached.map(|(b, _)| b)
                }
                Err(e) => {
                    billable_warning = Some(format!("Billable Usage API 接続エラー: {e}"));
                    cached.map(|(b, _)| b)
                }
            }
        } else {
            None
        }
    } else {
        None
    };

    let cloud_storage = load_cached_cloud_storage(store);
    let mut report =
        parse_graphql_usage_response(&gql_resp.body, &config, now_ms, billable, cloud_storage)?;
    if let Some(w) = billable_warning {
        report.warnings.push(w);
    }
    save_cached_usage_report(store, &report, now_ms);
    Ok(report)
}

#[derive(Clone)]
pub struct WindowsCollectorHandle {
    tx: Sender<CollectorCommand>,
}

impl WindowsCollectorHandle {
    pub fn settings_changed(&self) {
        let _ = self.tx.send(CollectorCommand::SettingsChanged);
    }

    pub fn activity_snapshot(&self) -> Option<ActivityTimelineLive> {
        let (reply, result) = mpsc::channel();
        self.tx
            .send(CollectorCommand::ActivitySnapshot(reply))
            .ok()?;
        result.recv_timeout(Duration::from_millis(250)).ok()
    }
}

pub struct WindowsCloud {
    pub db_path: PathBuf,
    pub source_id: String,
}

impl WindowsCloud {
    /// Execute full Sans-I/O zero-knowledge E2EE bidirectional sync over OS-native WinHTTP (Schannel TLS 1.3).
    pub fn sync_full(
        &self,
        endpoint_or_base: &str,
        ingest_token: Option<&str>,
        app_sync_token: Option<&str>,
    ) -> Result<CloudSyncResult, String> {
        let _guard = sync_lock(&self.db_path, true)?;
        let (_, keyring) = load_or_init_e2ee_keyring()?;
        let store = LocalStore::open(&self.db_path).map_err(|e| e.to_string())?;
        execute_cloud_sync(
            &store,
            &self.source_id,
            endpoint_or_base,
            ingest_token,
            app_sync_token,
            &keyring,
        )
    }

    pub fn sync_now(&self, ingest_endpoint: &str, bearer_token: &str) -> Result<usize, String> {
        let res = self.sync_full(ingest_endpoint, Some(bearer_token), None)?;
        Ok(res.pushed_records)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn search_cloud_unified_history(
        &self,
        endpoint_or_base: &str,
        app_sync_token: &str,
        from_ms: i64,
        to_ms: i64,
        kind: &str,
        query: Option<&str>,
        domain: Option<&str>,
        origin_kind: Option<u8>,
        day_cutoff_hour: u8,
        limit: usize,
    ) -> Result<UnifiedHistorySearchResponse, String> {
        let Some(base_url) = normalize_cloud_base_url(endpoint_or_base) else {
            return Err("クラウド API URL が設定されていません。".to_string());
        };
        let (_, keyring) = load_or_init_e2ee_keyring()?;
        let clamped_limit = limit.clamp(1, 250);
        let has_query = query.map(str::trim).is_some_and(|s| !s.is_empty());
        let has_domain = domain.map(str::trim).is_some_and(|s| !s.is_empty());
        // Skip cold R2 scan when browsing with empty query + no domain filter (recent hot D1 rows already satisfy `limit`)
        let skip_r2 = !has_query && !has_domain;
        let url = SansIoSync::build_cloud_history_search_url_v2(
            &keyring,
            &base_url,
            from_ms,
            to_ms,
            kind,
            query,
            domain,
            origin_kind,
            clamped_limit,
            true,
            skip_r2,
        );

        let auth = format!("Bearer {}", app_sync_token.trim());
        let resp = winhttp::send_https_request("GET", &url, &[("Authorization", &auth)], None)?;
        if resp.status != 200 {
            return Err(format!("Cloud search HTTP {}: {}", resp.status, resp.body));
        }

        let store = LocalStore::open(&self.db_path).map_err(|e| e.to_string())?;
        let manifests = SansIoSync::extract_matched_manifests_from_search_response(&resp.body);
        let cold_blobs =
            fetch_or_cache_cold_psta_blobs(&store, &base_url, app_sync_token, &manifests)?;
        let tz = parse_tz("Asia/Tokyo");
        SansIoSync::merge_and_enrich_cloud_history_with_psta(
            &store,
            Some(&keyring),
            Some(&resp.body),
            &cold_blobs,
            from_ms,
            to_ms,
            kind,
            query,
            domain,
            origin_kind,
            tz,
            day_cutoff_hour,
            clamped_limit,
        )
    }

    pub fn get_cloud_archive_status(
        &self,
        endpoint_or_base: &str,
        app_sync_token: &str,
    ) -> Result<CloudArchiveStatus, String> {
        let Some(base_url) = normalize_cloud_base_url(endpoint_or_base) else {
            return Err("クラウド API URL が設定されていません。".to_string());
        };
        let url = format!("{base_url}/v1/admin/archive/status");
        let auth = format!("Bearer {}", app_sync_token.trim());
        let resp = winhttp::send_https_request("GET", &url, &[("Authorization", &auth)], None)?;
        if resp.status != 200 {
            return Err(format!(
                "Archive status HTTP {}: {}",
                resp.status, resp.body
            ));
        }
        serde_json::from_str(&resp.body).map_err(|e| format!("parse archive status: {e}"))
    }

    pub fn run_cloud_archive(
        &self,
        endpoint_or_base: &str,
        app_sync_token: &str,
        hot_retention_days: Option<u32>,
    ) -> Result<CloudArchiveRunResult, String> {
        let Some(base_url) = normalize_cloud_base_url(endpoint_or_base) else {
            return Err("クラウド API URL が設定されていません。".to_string());
        };
        let url = format!("{base_url}/v1/admin/archive/run");
        let auth = format!("Bearer {}", app_sync_token.trim());
        let body = serde_json::json!({
            "hot_retention_days": hot_retention_days,
        })
        .to_string();
        let resp = winhttp::send_https_request(
            "POST",
            &url,
            &[
                ("Content-Type", "application/json"),
                ("Authorization", &auth),
            ],
            Some(&body),
        )?;
        if resp.status != 200 {
            return Err(format!("Archive run HTTP {}: {}", resp.status, resp.body));
        }
        serde_json::from_str(&resp.body).map_err(|e| format!("parse archive run: {e}"))
    }

    pub fn export_cloud_ndjson(
        &self,
        endpoint_or_base: &str,
        app_sync_token: &str,
        from_ms: i64,
        to_ms: i64,
    ) -> Result<String, String> {
        let Some(base_url) = normalize_cloud_base_url(endpoint_or_base) else {
            return Err("クラウド API URL が設定されていません。".to_string());
        };
        let (_, keyring) = load_or_init_e2ee_keyring()?;
        let store = LocalStore::open(&self.db_path).map_err(|e| e.to_string())?;
        let auth = format!("Bearer {}", app_sync_token.trim());

        // 1. Stream & locally cache cold R2 PSTA v1 partitions one-by-one (< 1 ms Worker CPU each)
        let manifests_url =
            format!("{base_url}/v1/archive/manifests?from={from_ms}&to={to_ms}");
        let m_resp = winhttp::send_https_request(
            "GET",
            &manifests_url,
            &[("Authorization", &auth)],
            None,
        )?;
        let cold_blobs = if m_resp.status == 200 {
            let manifests = SansIoSync::parse_archive_manifests_response(&m_resp.body)?;
            fetch_or_cache_cold_psta_blobs(&store, &base_url, app_sync_token, &manifests)?
        } else {
            Vec::new()
        };

        // 2. Fetch hot D1 records only (`hot_only: true`)
        let url = format!("{base_url}/v1/export");
        let body = serde_json::json!({
            "from": from_ms,
            "to": to_ms,
            "hot_only": true,
        })
        .to_string();
        let resp = winhttp::send_https_request(
            "POST",
            &url,
            &[
                ("Content-Type", "application/json"),
                ("Authorization", &auth),
            ],
            Some(&body),
        )?;
        if resp.status != 200 {
            return Err(format!("Cloud export HTTP {}: {}", resp.status, resp.body));
        }
        #[derive(Deserialize)]
        struct ExportResp {
            ndjson: String,
        }
        let parsed: ExportResp =
            serde_json::from_str(&resp.body).map_err(|e| format!("parse export: {e}"))?;
        SansIoSync::merge_hybrid_export_ndjson(&keyring, &parsed.ndjson, &cold_blobs, from_ms, to_ms)
    }

    pub fn get_cloudflare_usage_report(
        &self,
        force_refresh: bool,
    ) -> Result<CloudflareUsageReport, String> {
        let store = LocalStore::open(&self.db_path).map_err(|e| e.to_string())?;
        refresh_cloudflare_usage_internal(&store, force_refresh)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ui_and_auto_sync_share_an_exclusive_lock_per_database() {
        let db = std::env::temp_dir().join(format!(
            "sync-test-{}.db",
            pastracker_core::id::new_uuid_v4()
        ));
        let held = sync_lock(&db, false).unwrap();
        assert!(sync_lock(&db, false).is_err());
        drop(held);
        drop(sync_lock(&db, false).unwrap());
        std::fs::remove_file(db.with_extension("sync.lock")).unwrap();
    }
}
