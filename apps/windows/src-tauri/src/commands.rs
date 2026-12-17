use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use crate::ui_process::ResidentClient;

use chrono::NaiveDate;
use pastracker_core::analytics::{
    compute_apps_sites_view_with_live, compute_entity_detail_for_period, logical_date_for_utc,
    parse_tz, search_unified_history,
};
use pastracker_core::cf_analytics::{
    CloudflareMonitorConfig, CloudflareUsageReport, load_cached_usage_report, load_monitor_config,
    save_monitor_config,
};
use pastracker_core::id::new_uuid_v4;
use pastracker_core::models::*;
use pastracker_core::pairing::{
    create_approval_request, decode_qr_from_luma_b64, parse_pairing_uri, ParsedPairingUri,
};
use pastracker_core::privacy::SanitizedWebResult;
use pastracker_core::timeline_blocks::{compute_timeline_day_view, compute_week_timeline_view};
use pastracker_core::{E2eeKeyring, LocalStore};
use pastracker_win_collector::credentials::{
    CRED_APP_SYNC_TOKEN_KEY, CRED_CF_ANALYTICS_TOKEN_KEY, CRED_E2EE_MASTER_KEY,
    CRED_INGEST_TOKEN_KEY, delete_secret, load_or_init_e2ee_keyring, load_secret, save_secret,
};
use pastracker_win_collector::icon_extractor::IconCache;
use pastracker_win_collector::native_messaging::{
    get_native_messaging_status, register_native_messaging_host, unregister_native_messaging_host,
    NativeMessagingStatus,
};
use pastracker_win_collector::pairing::{
    default_windows_device_name, ActivePollSession, ApprovalPollResult, ApprovalWaitView,
    InviteJoinWaitView, PairingInviteView, PairingSessionStatus, PendingInvitePeerRequest,
    RemoteDevicesResponse, RevokeDeviceResponse,
};
use pastracker_win_collector::startup::{
    StartupStatus, get_startup_status, register_logon_task_and_sync, set_startup_enabled,
    unregister_logon_task_and_sync,
};
use pastracker_win_collector::win_events::now_utc_ms;
use pastracker_win_collector::{CloudArchiveRunResult, CloudArchiveStatus, WindowsCloud};
use serde::Serialize;
use tauri::State;

pub struct AppState {
    pub db_path: PathBuf,
    pub source_id: String,
    pub store: Mutex<LocalStore>,
    pub collector: Arc<ResidentClient>,
    pub cloud: Arc<WindowsCloud>,
    pub icons: Arc<IconCache>,
    pub pending_approval: Mutex<Option<ActivePollSession>>,
}

#[derive(Debug, Clone, Serialize)]
pub struct LocalSystemStatus {
    pub source_id: String,
    pub pending_count: usize,
    pub quarantine_count: usize,
    pub pending_meta_count: usize,
    pub local_db_bytes: u64,
    pub day_cutoff_hour: u8,
    pub ingest_endpoint: String,
    pub has_ingest_token: bool,
    pub has_app_sync_token: bool,
    pub has_e2ee_key: bool,
    pub e2ee_key_id: Option<String>,
    pub has_cf_monitor_config: bool,
    pub device_name: String,
    pub last_push_at: Option<i64>,
    pub last_pull_at: Option<i64>,
    pub last_pull_batch_seq: i64,
    pub health_alerts: Vec<RemoteHealthAlert>,
    pub native_messaging: NativeMessagingStatus,
    pub startup: StartupStatus,
}

#[derive(Debug, Clone, Serialize)]
pub struct GeneratedE2eeKeyResponse {
    pub master_key: String,
    pub key_id: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct ExportPayloadResponse {
    pub source: String,
    pub record_count: usize,
    pub ndjson: String,
}

fn parse_scope(scope: &str) -> DeviceScope {
    match scope {
        "windows" => DeviceScope::Windows,
        "android" => DeviceScope::Android,
        _ => DeviceScope::All,
    }
}

fn resolve_date(opt_iso: Option<String>, cutoff: u8, now_ms: i64) -> NaiveDate {
    let tz = parse_tz("Asia/Tokyo");
    opt_iso
        .and_then(|s| NaiveDate::parse_from_str(&s, "%Y-%m-%d").ok())
        .unwrap_or_else(|| logical_date_for_utc(now_ms, tz, cutoff))
}

fn live_snapshot_for_scope(
    collector: &ResidentClient,
    scope: DeviceScope,
) -> Option<ActivityTimelineLive> {
    (scope != DeviceScope::Android)
        .then(|| collector.activity_snapshot())
        .flatten()
}

#[tauri::command]
pub async fn cmd_get_timeline_day_view(
    state: State<'_, AppState>,
    logical_date: Option<String>,
    day_cutoff_hour: u8,
    scope: String,
) -> Result<TimelineDayViewModel, String> {
    let path = state.db_path.clone();
    let collector = state.collector.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let scope = parse_scope(&scope);
        let live = live_snapshot_for_scope(&collector, scope);
        let now_ms = now_utc_ms();
        let date = resolve_date(logical_date, day_cutoff_hour, now_ms);
        let store = LocalStore::open(&path).map_err(|err| err.to_string())?;
        compute_timeline_day_view(
            &store,
            date,
            parse_tz("Asia/Tokyo"),
            day_cutoff_hour,
            scope,
            DeviceScope::Windows,
            now_ms,
            live,
        )
        .map_err(|err| err.to_string())
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
pub async fn cmd_get_week_timeline_view(
    state: State<'_, AppState>,
    anchor_date: Option<String>,
    day_cutoff_hour: u8,
    scope: String,
) -> Result<WeekTimelineViewModel, String> {
    let path = state.db_path.clone();
    let collector = state.collector.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let scope = parse_scope(&scope);
        let live = live_snapshot_for_scope(&collector, scope);
        let now_ms = now_utc_ms();
        let date = resolve_date(anchor_date, day_cutoff_hour, now_ms);
        let store = LocalStore::open(&path).map_err(|err| err.to_string())?;
        compute_week_timeline_view(
            &store,
            date,
            parse_tz("Asia/Tokyo"),
            day_cutoff_hour,
            scope,
            DeviceScope::Windows,
            now_ms,
            live,
        )
        .map_err(|err| err.to_string())
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
pub fn cmd_list_categories(state: State<'_, AppState>) -> Result<Vec<CategoryDef>, String> {
    let store = state.store.lock().map_err(|_| "store lock poisoned".to_string())?;
    store.list_categories().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn cmd_upsert_category(
    state: State<'_, AppState>,
    id: Option<String>,
    name: String,
    subtitle: String,
    color_hex: String,
    role: Option<String>,
    sort_order: Option<i32>,
) -> Result<Vec<CategoryDef>, String> {
    let store = state.store.lock().map_err(|_| "store lock poisoned".to_string())?;
    let existing = store.list_categories().map_err(|e| e.to_string())?;
    let resolved_id = id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("cat_{}", &new_uuid_v4()[..8]));
    let existing_cat = existing.iter().find(|c| c.id == resolved_id);
    let next_order = sort_order.unwrap_or_else(|| {
        existing_cat
            .map(|c| c.sort_order)
            .unwrap_or_else(|| existing.iter().map(|c| c.sort_order).max().unwrap_or(0) + 1)
    });
    let resolved_role = role
        .as_deref()
        .map(CategoryRole::parse)
        .or_else(|| existing_cat.map(|c| c.role))
        .unwrap_or(CategoryRole::Neutral);
    let def = CategoryDef {
        id: resolved_id,
        name,
        subtitle,
        color_hex,
        role: resolved_role,
        sort_order: next_order,
        is_system: existing_cat.map(|c| c.is_system).unwrap_or(false),
    };
    store
        .upsert_category(&def, now_utc_ms())
        .map_err(|e| e.to_string())?;
    store.list_categories().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn cmd_delete_category(
    state: State<'_, AppState>,
    category_id: String,
) -> Result<Vec<CategoryDef>, String> {
    let store = state.store.lock().map_err(|_| "store lock poisoned".to_string())?;
    store
        .delete_category(&category_id, now_utc_ms())
        .map_err(|e| e.to_string())?;
    store.list_categories().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn cmd_reorder_categories(
    state: State<'_, AppState>,
    ordered_ids: Vec<String>,
) -> Result<Vec<CategoryDef>, String> {
    let store = state.store.lock().map_err(|_| "store lock poisoned".to_string())?;
    store
        .reorder_categories(&ordered_ids, now_utc_ms())
        .map_err(|e| e.to_string())?;
    store.list_categories().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn cmd_get_apps_sites_view(
    state: State<'_, AppState>,
    anchor_date: Option<String>,
    period: String,
    day_cutoff_hour: u8,
    scope: String,
) -> Result<AppsSitesViewModel, String> {
    let dev_scope = parse_scope(&scope);
    let live = live_snapshot_for_scope(&state.collector, dev_scope);
    let now_ms = now_utc_ms();
    let tz = parse_tz("Asia/Tokyo");
    let date = resolve_date(anchor_date, day_cutoff_hour, now_ms);
    let store = state.store.lock().map_err(|_| "store lock poisoned".to_string())?;
    compute_apps_sites_view_with_live(
        &store,
        date,
        &period,
        tz,
        day_cutoff_hour,
        dev_scope,
        live.as_ref(),
    )
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn cmd_get_entity_detail(
    state: State<'_, AppState>,
    entity_key: String,
    anchor_date: Option<String>,
    period: Option<String>,
    day_cutoff_hour: u8,
    scope: String,
) -> Result<Option<EntityDetailViewModel>, String> {
    let now_ms = now_utc_ms();
    let tz = parse_tz("Asia/Tokyo");
    let date = resolve_date(anchor_date, day_cutoff_hour, now_ms);
    let period_str = period.as_deref().unwrap_or("all");
    let store = state.store.lock().map_err(|_| "store lock poisoned".to_string())?;
    compute_entity_detail_for_period(
        &store,
        &entity_key,
        date,
        period_str,
        tz,
        day_cutoff_hour,
        parse_scope(&scope),
    )
    .map_err(|e| e.to_string())
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn cmd_search_unified_history(
    state: State<'_, AppState>,
    query: String,
    kind: Option<String>,
    domain: Option<String>,
    days: Option<i64>,
    origin_kind: Option<u8>,
    day_cutoff_hour: u8,
    use_cloud: bool,
) -> Result<UnifiedHistorySearchResponse, String> {
    let path = state.db_path.clone();
    let cloud = state.cloud.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let store = LocalStore::open(&path).map_err(|e| e.to_string())?;
        let now_ms = now_utc_ms();
        let to_ms = now_ms + 60_000;
        let from_ms = match days {
            Some(d) if d > 0 => now_ms - d.clamp(1, 3_650) * 86_400_000,
            _ => 0,
        };
        let tz = parse_tz("Asia/Tokyo");
        let kind_str = kind.as_deref().unwrap_or("all");

        if !use_cloud {
            let items = search_unified_history(
                &store,
                from_ms,
                to_ms,
                Some(&query),
                domain.as_deref(),
                kind_str,
                origin_kind,
                tz,
                day_cutoff_hour,
                200,
            )
            .map_err(|e| e.to_string())?;
            return Ok(UnifiedHistorySearchResponse {
                items,
                r2_partitions_scanned: 0,
            });
        }

        let endpoint = store
            .get_kv("ingest_endpoint")
            .ok()
            .flatten()
            .unwrap_or_default();
        let app_tok = load_secret(CRED_APP_SYNC_TOKEN_KEY).ok().flatten();

        if endpoint.trim().is_empty() || app_tok.is_none() {
            let items = search_unified_history(
                &store,
                from_ms,
                to_ms,
                Some(&query),
                domain.as_deref(),
                kind_str,
                origin_kind,
                tz,
                day_cutoff_hour,
                200,
            )
            .map_err(|e| e.to_string())?;
            return Ok(UnifiedHistorySearchResponse {
                items,
                r2_partitions_scanned: 0,
            });
        }

        cloud.search_cloud_unified_history(
            &endpoint,
            app_tok.as_deref().unwrap_or_default(),
            from_ms,
            to_ms,
            kind_str,
            Some(&query),
            domain.as_deref(),
            origin_kind,
            day_cutoff_hour,
            200,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn cmd_open_external_url(url: String) -> Result<(), String> {
    let trimmed = url.trim();
    if (!trimmed.starts_with("https://") && !trimmed.starts_with("http://"))
        || trimmed.chars().any(char::is_control)
    {
        return Err("http:// または https:// の URL のみ開くことができます。".to_string());
    }
    #[cfg(windows)]
    {
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::UI::Shell::ShellExecuteW;
        use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

        let verb: Vec<u16> = OsStr::new("open").encode_wide().chain(Some(0)).collect();
        let target: Vec<u16> = OsStr::new(trimmed).encode_wide().chain(Some(0)).collect();
        let res = unsafe {
            ShellExecuteW(
                core::ptr::null_mut(),
                verb.as_ptr(),
                target.as_ptr(),
                core::ptr::null(),
                core::ptr::null(),
                SW_SHOWNORMAL,
            )
        };
        if (res as isize) <= 32 {
            return Err("ブラウザで URL を開けませんでした。".to_string());
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub fn cmd_update_entity_meta(
    state: State<'_, AppState>,
    entity_type: String,
    key: String,
    display_name: Option<String>,
    category: u8,
    category_id: Option<String>,
    brand_color: Option<String>,
) -> Result<(), String> {
    let store = state.store.lock().map_err(|_| "store lock poisoned".to_string())?;
    let now_ms = now_utc_ms();
    store
        .upsert_entity_meta(
            &entity_type,
            &key,
            Some("windows"),
            display_name.as_deref(),
            category,
            category_id.as_deref(),
            brand_color.as_deref(),
            now_ms,
        )
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn cmd_set_app_name(
    state: State<'_, AppState>,
    key: String,
    name: Option<String>,
) -> Result<(), String> {
    let store = state.store.lock().map_err(|_| "store lock poisoned".to_string())?;
    store.set_app_custom_name(&key, name.as_deref(), now_utc_ms())
}

#[tauri::command]
pub fn cmd_set_pause(
    state: State<'_, AppState>,
    duration_minutes: Option<i64>,
) -> Result<PauseState, String> {
    let store = state.store.lock().map_err(|_| "store lock poisoned".to_string())?;
    let dur_ms = duration_minutes.map(|m| m.max(1) * 60_000);
    let pause = store.set_pause(now_utc_ms(), dur_ms).map_err(|e| e.to_string())?;
    state.collector.settings_changed();
    Ok(pause)
}

#[tauri::command]
pub fn cmd_resume_collection(state: State<'_, AppState>) -> Result<PauseState, String> {
    let store = state.store.lock().map_err(|_| "store lock poisoned".to_string())?;
    let pause = store
        .resume_if_due_or_manual(&state.source_id, "windows", now_utc_ms(), true)
        .map_err(|e| e.to_string())?;
    state.collector.settings_changed();
    Ok(pause)
}

#[tauri::command]
pub fn cmd_dry_run_sanitize_web(
    state: State<'_, AppState>,
    url: String,
    title: Option<String>,
) -> Result<SanitizedWebResult, String> {
    let store = state.store.lock().map_err(|_| "store lock poisoned".to_string())?;
    let engine = store.load_privacy_engine();
    Ok(engine.sanitize_web(&url, title.as_deref()))
}

#[tauri::command]
pub fn cmd_get_system_status(state: State<'_, AppState>) -> Result<LocalSystemStatus, String> {
    let store = state.store.lock().map_err(|_| "store lock poisoned".to_string())?;
    let (pending_count, pending_meta_count, quarantine_count) = store
        .queue_counts()
        .map_err(|e| e.to_string())?;
    let local_db_bytes = std::fs::metadata(&state.db_path)
        .map(|m| m.len())
        .unwrap_or(0);
    let day_cutoff_hour = store
        .get_kv("day_cutoff_hour")
        .ok()
        .flatten()
        .and_then(|s| s.parse::<u8>().ok())
        .unwrap_or(4);
    let ingest_endpoint = store
        .get_kv("ingest_endpoint")
        .ok()
        .flatten()
        .unwrap_or_default();
    let last_push_at = store
        .get_kv("last_push_at")
        .ok()
        .flatten()
        .and_then(|s| s.parse::<i64>().ok());
    let last_pull_at = store
        .get_kv("last_pull_at")
        .ok()
        .flatten()
        .and_then(|s| s.parse::<i64>().ok());
    let last_pull_batch_seq = store
        .get_kv("last_pull_batch_seq")
        .ok()
        .flatten()
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(0);
    let health_alerts: Vec<RemoteHealthAlert> = store
        .get_kv("remote_health_alerts")
        .ok()
        .flatten()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();

    let has_ingest_token = load_secret(CRED_INGEST_TOKEN_KEY)
        .ok()
        .flatten()
        .is_some_and(|s| !s.trim().is_empty());
    let has_app_sync_token = load_secret(CRED_APP_SYNC_TOKEN_KEY)
        .ok()
        .flatten()
        .is_some_and(|s| !s.trim().is_empty());
    let e2ee_key_id = load_or_init_e2ee_keyring()
        .ok()
        .map(|(_, r)| r.key_id_hex().to_string());
    let has_e2ee_key = e2ee_key_id.is_some();
    let has_cf_tok = load_secret(CRED_CF_ANALYTICS_TOKEN_KEY)
        .ok()
        .flatten()
        .is_some_and(|s| !s.trim().is_empty());
    let has_cf_monitor_config = !load_monitor_config(&store, has_cf_tok)
        .account_id
        .trim()
        .is_empty();
    let device_name = default_windows_device_name();

    let data_dir = state
        .db_path
        .parent()
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let native_messaging = get_native_messaging_status(&data_dir, &store);
    let startup = get_startup_status();

    Ok(LocalSystemStatus {
        source_id: state.source_id.clone(),
        pending_count,
        quarantine_count,
        pending_meta_count,
        local_db_bytes,
        day_cutoff_hour,
        ingest_endpoint,
        has_ingest_token,
        has_app_sync_token,
        has_e2ee_key,
        e2ee_key_id,
        has_cf_monitor_config,
        device_name,
        last_push_at,
        last_pull_at,
        last_pull_batch_seq,
        health_alerts,
        native_messaging,
        startup,
    })
}

#[tauri::command]
pub fn cmd_save_settings(
    state: State<'_, AppState>,
    day_cutoff_hour: u8,
    ingest_endpoint: String,
    token: Option<String>,
    app_sync_token: Option<String>,
    e2ee_master_key: Option<String>,
) -> Result<(), String> {
    if let Some(ref mk) = e2ee_master_key {
        let trimmed = mk.trim();
        if !trimmed.is_empty() && trimmed != "__CLEAR__" {
            // Validate key format before writing to DPAPI
            let _ = E2eeKeyring::from_secret(trimmed)?;
            save_secret(CRED_E2EE_MASTER_KEY, trimmed)?;
        }
    }
    let store = state.store.lock().map_err(|_| "store lock poisoned".to_string())?;
    store
        .set_kv("day_cutoff_hour", &day_cutoff_hour.min(12).to_string())
        .map_err(|e| e.to_string())?;
    store
        .set_kv("ingest_endpoint", ingest_endpoint.trim())
        .map_err(|e| e.to_string())?;
    if let Some(t) = token {
        let trimmed = t.trim();
        if trimmed == "__CLEAR__" {
            delete_secret(CRED_INGEST_TOKEN_KEY)?;
        } else if !trimmed.is_empty() {
            save_secret(CRED_INGEST_TOKEN_KEY, trimmed)?;
        }
    }
    if let Some(t) = app_sync_token {
        let trimmed = t.trim();
        if trimmed == "__CLEAR__" {
            delete_secret(CRED_APP_SYNC_TOKEN_KEY)?;
        } else if !trimmed.is_empty() {
            save_secret(CRED_APP_SYNC_TOKEN_KEY, trimmed)?;
        }
    }
    state.collector.settings_changed();
    Ok(())
}

#[tauri::command]
pub fn cmd_get_e2ee_master_key() -> Result<String, String> {
    load_or_init_e2ee_keyring().map(|(raw, _)| raw)
}

#[tauri::command]
pub fn cmd_generate_e2ee_master_key() -> Result<GeneratedE2eeKeyResponse, String> {
    let master_key = E2eeKeyring::generate_master_key();
    let ring = E2eeKeyring::from_secret(&master_key)?;
    save_secret(CRED_E2EE_MASTER_KEY, &master_key)?;
    Ok(GeneratedE2eeKeyResponse {
        master_key,
        key_id: ring.key_id_hex().to_string(),
    })
}

#[tauri::command]
pub fn cmd_set_day_cutoff_hour(
    state: State<'_, AppState>,
    day_cutoff_hour: u8,
) -> Result<u8, String> {
    let clamped = day_cutoff_hour.min(12);
    let store = state.store.lock().map_err(|_| "store lock poisoned".to_string())?;
    store
        .set_kv("day_cutoff_hour", &clamped.to_string())
        .map_err(|e| e.to_string())?;
    Ok(clamped)
}

#[tauri::command]
pub fn cmd_get_startup_status() -> Result<StartupStatus, String> {
    Ok(get_startup_status())
}

#[tauri::command]
pub fn cmd_set_startup_enabled(
    state: State<'_, AppState>,
    enabled: bool,
) -> Result<StartupStatus, String> {
    let store = state.store.lock().map_err(|_| "store lock poisoned".to_string())?;
    set_startup_enabled(&store, enabled)
}

#[tauri::command]
pub fn cmd_register_logon_task(
    state: State<'_, AppState>,
    highest_available: bool,
) -> Result<StartupStatus, String> {
    let store = state.store.lock().map_err(|_| "store lock poisoned".to_string())?;
    register_logon_task_and_sync(&store, highest_available)
}

#[tauri::command]
pub fn cmd_unregister_logon_task(state: State<'_, AppState>) -> Result<StartupStatus, String> {
    let store = state.store.lock().map_err(|_| "store lock poisoned".to_string())?;
    unregister_logon_task_and_sync(&store)
}

#[tauri::command]
pub fn cmd_get_native_messaging_status(
    state: State<'_, AppState>,
) -> Result<NativeMessagingStatus, String> {
    let data_dir = state.db_path.parent().ok_or("missing data directory")?;
    let store = state.store.lock().map_err(|_| "store lock poisoned".to_string())?;
    Ok(get_native_messaging_status(data_dir, &store))
}

#[tauri::command]
pub fn cmd_register_native_messaging(
    state: State<'_, AppState>,
    extension_id: Option<String>,
) -> Result<NativeMessagingStatus, String> {
    let data_dir = state
        .db_path
        .parent()
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let store = state.store.lock().map_err(|_| "store lock poisoned".to_string())?;
    register_native_messaging_host(&data_dir, &store, extension_id.as_deref())
}

#[tauri::command]
pub fn cmd_unregister_native_messaging(
    state: State<'_, AppState>,
) -> Result<NativeMessagingStatus, String> {
    let data_dir = state
        .db_path
        .parent()
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let store = state.store.lock().map_err(|_| "store lock poisoned".to_string())?;
    unregister_native_messaging_host(&data_dir, &store)
}

#[tauri::command]
pub fn cmd_dashboard_shown(state: State<'_, AppState>) {
    state.collector.dashboard_shown();
}

#[tauri::command]
pub async fn cmd_trigger_sync_now(
    state: State<'_, AppState>,
    replay_icons: Option<bool>,
) -> Result<String, String> {
    let endpoint = {
        let store = state.store.lock().map_err(|_| "store lock poisoned".to_string())?;
        store
            .get_kv("ingest_endpoint")
            .map_err(|e| e.to_string())?
            .unwrap_or_default()
    };
    if endpoint.trim().is_empty() {
        return Err("同期先クラウド API URL が設定されていません。".to_string());
    }
    let cloud = state.cloud.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let ingest_token = load_secret(CRED_INGEST_TOKEN_KEY)?.filter(|t| !t.trim().is_empty());
        let app_token = load_secret(CRED_APP_SYNC_TOKEN_KEY)?.filter(|t| !t.trim().is_empty());
        if replay_icons == Some(true) {
            if app_token.is_none() {
                return Err("画像の受信にはアプリ同期トークンが必要です".into());
            }
            LocalStore::open(&cloud.db_path)
                .and_then(|store| store.set_kv("replay_icon_meta", "1"))
                .map_err(|e| e.to_string())?;
        }
        if ingest_token.is_none() && app_token.is_none() {
            return Err(
                "トークン（pst_ing_* または pst_app_*）が資格情報マネージャーに保存されていません。"
                    .to_string(),
            );
        }
        let res = cloud.sync_full(
            &endpoint,
            ingest_token.as_deref(),
            app_token.as_deref(),
        )?;
        let mut parts = vec![if ingest_token.is_some() {
            format!("送信 {}件", res.pushed_records)
        } else {
            "ログ送信なし（書込専用トークン未設定）".into()
        }];
        if res.pushed_meta > 0 {
            parts.push(format!("設定同期 {}件", res.pushed_meta));
        }
        if app_token.is_some() {
            parts.push(format!(
                "受信 {}件 (seq #{})",
                res.pulled_records, res.latest_batch_seq
            ));
        } else {
            parts.push("受信なし（アプリ同期トークン未設定）".into());
        }
        Ok(parts.join(" / "))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn cmd_get_cloud_archive_status(
    state: State<'_, AppState>,
) -> Result<CloudArchiveStatus, String> {
    let endpoint = {
        let store = state.store.lock().map_err(|_| "store lock poisoned".to_string())?;
        store
            .get_kv("ingest_endpoint")
            .map_err(|e| e.to_string())?
            .unwrap_or_default()
    };
    if endpoint.trim().is_empty() {
        return Err("クラウド API URL が未設定です。".to_string());
    }
    let cloud = state.cloud.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let Some(app_token) = load_secret(CRED_APP_SYNC_TOKEN_KEY)? else {
            return Err(
                "アプリ同期トークン（pst_app_*）を設定すると R2 アーカイブ状態を取得できます。"
                    .to_string(),
            );
        };
        cloud.get_cloud_archive_status(&endpoint, &app_token)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn cmd_run_cloud_archive(
    state: State<'_, AppState>,
    hot_retention_days: Option<u32>,
) -> Result<CloudArchiveRunResult, String> {
    let endpoint = {
        let store = state.store.lock().map_err(|_| "store lock poisoned".to_string())?;
        store
            .get_kv("ingest_endpoint")
            .map_err(|e| e.to_string())?
            .unwrap_or_default()
    };
    if endpoint.trim().is_empty() {
        return Err("クラウド API URL が未設定です。".to_string());
    }
    let cloud = state.cloud.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let Some(app_token) = load_secret(CRED_APP_SYNC_TOKEN_KEY)? else {
            return Err("アプリ同期トークン（pst_app_*）が必要です。".to_string());
        };
        cloud.run_cloud_archive(&endpoint, &app_token, hot_retention_days)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn cmd_export_ndjson(
    state: State<'_, AppState>,
    target: String,
    days: Option<i64>,
) -> Result<ExportPayloadResponse, String> {
    let path = state.db_path.clone();
    let cloud = state.cloud.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let now_ms = now_utc_ms();
        let to_ms = now_ms + 60_000;
        let from_ms = match days {
            Some(d) if d > 0 => now_ms - d.clamp(1, 3_650) * 86_400_000,
            _ => 0,
        };
        let store = LocalStore::open(&path).map_err(|e| e.to_string())?;
        if target == "cloud" {
            let endpoint = store
                .get_kv("ingest_endpoint")
                .map_err(|e| e.to_string())?
                .unwrap_or_default();
            if endpoint.trim().is_empty() {
                return Err("クラウド API URL が未設定です。".to_string());
            }
            let Some(app_token) = load_secret(CRED_APP_SYNC_TOKEN_KEY)? else {
                return Err("クラウドエクスポートには pst_app_* トークンが必要です。".to_string());
            };
            let ndjson = cloud.export_cloud_ndjson(&endpoint, &app_token, from_ms, to_ms)?;
            let record_count = if ndjson.trim().is_empty() {
                0
            } else {
                ndjson.lines().count()
            };
            Ok(ExportPayloadResponse {
                source: "cloud_d1_r2".to_string(),
                record_count,
                ndjson,
            })
        } else {
            let ndjson = store
                .export_local_ndjson(from_ms, to_ms)
                .map_err(|e| e.to_string())?;
            let record_count = if ndjson.trim().is_empty() {
                0
            } else {
                ndjson.lines().count()
            };
            Ok(ExportPayloadResponse {
                source: "local_sqlite".to_string(),
                record_count,
                ndjson,
            })
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn cmd_get_app_icon_status(state: State<'_, AppState>, app_key: String) -> Result<String, String> {
    state.store.lock().map_err(|_| "store lock poisoned".to_string())?
        .app_icon_status(&app_key).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn cmd_get_last_pull_at(state: State<'_, AppState>) -> Result<Option<String>, String> {
    state.store.lock().map_err(|_| "store lock poisoned".to_string())?
        .get_kv("last_pull_at").map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn cmd_get_app_icons(
    state: State<'_, AppState>,
    app_keys: Vec<String>,
) -> Result<HashMap<String, String>, String> {
    let icons = state.icons.clone();
    tauri::async_runtime::spawn_blocking(move || icons.resolve_batch(&app_keys))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn cmd_refresh_app_icon(
    state: State<'_, AppState>,
    app_key: String,
) -> Result<Option<String>, String> {
    let icons = state.icons.clone();
    tauri::async_runtime::spawn_blocking(move || icons.refresh(&app_key))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn cmd_set_window_theme(window: tauri::WebviewWindow, theme: String) -> Result<(), String> {
    let target = if theme == "light" {
        tauri::Theme::Light
    } else {
        tauri::Theme::Dark
    };
    window.set_theme(Some(target)).map_err(|e| e.to_string())?;
    let bg = if theme == "light" {
        tauri::window::Color(255, 255, 255, 255)
    } else {
        crate::DARK_CANVAS
    };
    let _ = window.set_background_color(Some(bg));
    Ok(())
}

#[tauri::command]
pub fn cmd_get_cloudflare_monitor_config(
    state: State<'_, AppState>,
) -> Result<CloudflareMonitorConfig, String> {
    let has_tok = load_secret(CRED_CF_ANALYTICS_TOKEN_KEY)
        .ok()
        .flatten()
        .is_some_and(|s| !s.trim().is_empty());
    let store = state
        .store
        .lock()
        .map_err(|_| "store lock poisoned".to_string())?;
    Ok(load_monitor_config(&store, has_tok))
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub fn cmd_save_cloudflare_monitor_config(
    state: State<'_, AppState>,
    account_id: String,
    api_token: Option<String>,
    d1_database_id: Option<String>,
    r2_bucket_name: Option<String>,
    worker_script_name: Option<String>,
    billable_enabled: bool,
) -> Result<CloudflareMonitorConfig, String> {
    if let Some(tok) = api_token {
        let trimmed = tok.trim();
        if trimmed == "__CLEAR__" {
            delete_secret(CRED_CF_ANALYTICS_TOKEN_KEY)?;
        } else if !trimmed.is_empty() {
            save_secret(CRED_CF_ANALYTICS_TOKEN_KEY, trimmed)?;
        }
    }
    let store = state
        .store
        .lock()
        .map_err(|_| "store lock poisoned".to_string())?;
    save_monitor_config(
        &store,
        &account_id,
        d1_database_id.as_deref(),
        r2_bucket_name.as_deref(),
        worker_script_name.as_deref(),
        billable_enabled,
    )?;
    let has_tok = load_secret(CRED_CF_ANALYTICS_TOKEN_KEY)
        .ok()
        .flatten()
        .is_some_and(|s| !s.trim().is_empty());
    Ok(load_monitor_config(&store, has_tok))
}

#[tauri::command]
pub fn cmd_get_cached_cloudflare_usage_report(
    state: State<'_, AppState>,
) -> Result<CloudflareUsageReport, String> {
    let has_tok = load_secret(CRED_CF_ANALYTICS_TOKEN_KEY)
        .ok()
        .flatten()
        .is_some_and(|s| !s.trim().is_empty());
    let store = state
        .store
        .lock()
        .map_err(|_| "store lock poisoned".to_string())?;
    let cfg = load_monitor_config(&store, has_tok);
    Ok(load_cached_usage_report(&store, &cfg, now_utc_ms()))
}

#[tauri::command]
pub async fn cmd_get_cloudflare_usage_report(
    state: State<'_, AppState>,
    force_refresh: bool,
) -> Result<CloudflareUsageReport, String> {
    let cloud = state.cloud.clone();
    tauri::async_runtime::spawn_blocking(move || cloud.get_cloudflare_usage_report(force_refresh))
        .await
        .map_err(|e| e.to_string())?
}

// =========================================================================
// Zero-Knowledge Multi-Pattern Device Pairing & Per-Device Revocation
// =========================================================================

#[tauri::command]
pub fn cmd_parse_pairing_uri(raw_uri: String) -> Result<ParsedPairingUri, String> {
    parse_pairing_uri(&raw_uri)
}

#[tauri::command]
pub fn cmd_decode_qr_luma(
    width: usize,
    height: usize,
    luma_b64: String,
) -> Result<Option<String>, String> {
    decode_qr_from_luma_b64(width, height, &luma_b64)
}

#[tauri::command]
pub async fn cmd_create_pairing_invite(
    state: State<'_, AppState>,
) -> Result<PairingInviteView, String> {
    let cloud = state.cloud.clone();
    tauri::async_runtime::spawn_blocking(move || cloud.create_pairing_invite())
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn cmd_get_pairing_session_status(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<PairingSessionStatus, String> {
    let cloud = state.cloud.clone();
    tauri::async_runtime::spawn_blocking(move || cloud.get_pairing_session_status(&session_id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn cmd_approve_invite_session(
    state: State<'_, AppState>,
    session_id: String,
    peer_request: PendingInvitePeerRequest,
    include_cutoff_hour: bool,
    include_cf_monitor: bool,
) -> Result<String, String> {
    let cloud = state.cloud.clone();
    tauri::async_runtime::spawn_blocking(move || {
        cloud.approve_invite_session(
            &session_id,
            &peer_request,
            include_cutoff_hour,
            include_cf_monitor,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn cmd_reject_invite_session(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), String> {
    let cloud = state.cloud.clone();
    tauri::async_runtime::spawn_blocking(move || cloud.reject_invite_session(&session_id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn cmd_submit_invite_join(
    state: State<'_, AppState>,
    raw_uri: String,
    device_name: Option<String>,
) -> Result<InviteJoinWaitView, String> {
    let cloud = state.cloud.clone();
    let (active, view) = tauri::async_runtime::spawn_blocking(move || {
        cloud.submit_invite_join_request(&raw_uri, device_name.as_deref())
    })
    .await
    .map_err(|e| e.to_string())??;
    let mut guard = state
        .pending_approval
        .lock()
        .map_err(|_| "approval state lock poisoned".to_string())?;
    *guard = Some(active);
    Ok(view)
}

#[tauri::command]
pub fn cmd_start_approval_wait(
    state: State<'_, AppState>,
    device_name: Option<String>,
) -> Result<ApprovalWaitView, String> {
    let resolved_name = device_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(default_windows_device_name);
    let session = create_approval_request(&state.source_id, "windows", &resolved_name)?;
    let view = ApprovalWaitView {
        session_id: session.session_id.clone(),
        confirmation_code: session.confirmation_code.clone(),
        qr_svg: session.qr_svg.clone(),
        device_name: resolved_name.clone(),
        source_id: state.source_id.clone(),
    };
    let active = ActivePollSession {
        session_id: session.session_id,
        poll_secret: session.poll_secret,
        secret_key_b64: session.secret_key_b64,
        device_name: resolved_name,
        base_url: None,
    };
    let mut guard = state
        .pending_approval
        .lock()
        .map_err(|_| "approval state lock poisoned".to_string())?;
    *guard = Some(active);
    Ok(view)
}

#[tauri::command]
pub fn cmd_cancel_approval_wait(state: State<'_, AppState>) -> Result<(), String> {
    let mut guard = state
        .pending_approval
        .lock()
        .map_err(|_| "approval state lock poisoned".to_string())?;
    *guard = None;
    Ok(())
}

#[tauri::command]
pub async fn cmd_poll_approval_wait(
    state: State<'_, AppState>,
    endpoint: Option<String>,
) -> Result<ApprovalPollResult, String> {
    let snapshot = {
        let guard = state
            .pending_approval
            .lock()
            .map_err(|_| "approval state lock poisoned".to_string())?;
        guard.clone()
    };
    let Some(session) = snapshot else {
        return Err("待機中のペアリングセッションがありません。".to_string());
    };
    let cloud = state.cloud.clone();
    let collector = state.collector.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        cloud.poll_active_session(endpoint.as_deref(), &session)
    })
    .await
    .map_err(|e| e.to_string())??;

    if !matches!(result.status.as_str(), "pending" | "awaiting_approval") {
        if let Ok(mut guard) = state.pending_approval.lock() {
            *guard = None;
        }
    }
    if result.applied.is_some() {
        collector.settings_changed();
    }
    Ok(result)
}

#[tauri::command]
pub async fn cmd_approve_pairing_request(
    state: State<'_, AppState>,
    raw_uri: String,
    include_cutoff_hour: bool,
    include_cf_monitor: bool,
) -> Result<String, String> {
    let parsed = match parse_pairing_uri(&raw_uri)? {
        ParsedPairingUri::Approval(a) => a,
        ParsedPairingUri::Invite(_) => {
            return Err(
                "これは招待コードです。新規端末側の「ペアリングコードを貼り付け」で読み取ってください。"
                    .to_string(),
            );
        }
    };
    let cloud = state.cloud.clone();
    tauri::async_runtime::spawn_blocking(move || {
        cloud.approve_pairing_request(&parsed, include_cutoff_hour, include_cf_monitor)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn cmd_self_register_ingest_token(
    state: State<'_, AppState>,
    endpoint: Option<String>,
    app_sync_token: Option<String>,
    device_name: Option<String>,
) -> Result<String, String> {
    let cloud = state.cloud.clone();
    let collector = state.collector.clone();
    let msg = tauri::async_runtime::spawn_blocking(move || {
        cloud.self_register_ingest_token(
            endpoint.as_deref(),
            app_sync_token.as_deref(),
            device_name.as_deref(),
        )
    })
    .await
    .map_err(|e| e.to_string())??;
    collector.settings_changed();
    Ok(msg)
}

#[tauri::command]
pub async fn cmd_list_remote_devices(
    state: State<'_, AppState>,
) -> Result<RemoteDevicesResponse, String> {
    let cloud = state.cloud.clone();
    tauri::async_runtime::spawn_blocking(move || cloud.list_remote_devices())
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn cmd_revoke_remote_device(
    state: State<'_, AppState>,
    device_id: String,
) -> Result<RevokeDeviceResponse, String> {
    let cloud = state.cloud.clone();
    tauri::async_runtime::spawn_blocking(move || cloud.revoke_remote_device(&device_id))
        .await
        .map_err(|e| e.to_string())?
}
