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
use pastracker_core::models::{
    ActivityTimelineLive, CoverageUpdate, UnifiedHistorySearchResponse,
};
use pastracker_core::sync::{SansIoSync, normalize_cloud_base_url};
use pastracker_core::{E2eeKeyring, LocalStore};
use serde::{Deserialize, Serialize};

use crate::credentials::{
    CRED_APP_SYNC_TOKEN_KEY, CRED_INGEST_TOKEN_KEY, load_or_init_e2ee_keyring, load_secret,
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
    pub d1_hot_counts: CloudHotCounts,
    #[serde(default)]
    pub r2_active_manifests: usize,
    #[serde(default)]
    pub r2_total_records: usize,
    #[serde(default)]
    pub r2_compressed_bytes: u64,
    pub r2_oldest_ym: Option<String>,
    pub r2_newest_ym: Option<String>,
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

    // 1. Push local pending log batches (`POST /v1/ingest` using `pst_ing_*`, zero-knowledge E2EE)
    if let Some(ing_tok) = ingest_token.filter(|s| !s.trim().is_empty()) {
        let auth_header = format!("Bearer {}", ing_tok.trim());
        let ingest_url = format!("{base_url}/v1/ingest");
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

            let Some(prepared) = SansIoSync::prepare_ingest_batch(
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
            let ack = SansIoSync::apply_ingest_ack(
                store,
                &prepared.batch_id,
                prepared.record_count,
                &resp.body,
                now_ms,
            )?;
            result.pushed_records += ack.accepted_count;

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
            SansIoSync::apply_meta_push_ack(store, &meta_push.mutation_keys, &resp.body)?;
            result.pushed_meta += count;
        }

        // 2b. Pull & decrypt multi-device records, metadata & health alerts
        for _ in 0..10 {
            let pull_url = SansIoSync::build_pull_url(store, &base_url, Some(source_id))?;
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
                SansIoSync::apply_pull_delta_detailed(store, keyring, &resp.body, now_utc_ms())?;
            result.pulled_records += summary.records_applied;
            result.latest_batch_seq = summary.latest_batch_seq;
            if !summary.has_more_batches {
                break;
            }
        }
    }

    Ok(result)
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
        let url = SansIoSync::build_cloud_history_search_url(
            &keyring,
            &base_url,
            from_ms,
            to_ms,
            kind,
            query,
            domain,
            origin_kind,
            clamped_limit,
        );

        let auth = format!("Bearer {}", app_sync_token.trim());
        let resp = winhttp::send_https_request("GET", &url, &[("Authorization", &auth)], None)?;
        if resp.status != 200 {
            return Err(format!("Cloud search HTTP {}: {}", resp.status, resp.body));
        }

        let store = LocalStore::open(&self.db_path).map_err(|e| e.to_string())?;
        let tz = parse_tz("Asia/Tokyo");
        SansIoSync::merge_and_enrich_cloud_history(
            &store,
            Some(&keyring),
            Some(&resp.body),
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
        let url = format!("{base_url}/v1/export");
        let auth = format!("Bearer {}", app_sync_token.trim());
        let body = serde_json::json!({
            "from": from_ms,
            "to": to_ms,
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
        SansIoSync::decrypt_cloud_export_ndjson(&keyring, &parsed.ndjson)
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
