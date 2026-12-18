#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;
mod ui_process;

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use pastracker_core::LocalStore;
use pastracker_core::analytics::{logical_date_for_utc, parse_tz};
use pastracker_core::models::DeviceScope;
use pastracker_core::timeline_blocks::compute_timeline_day_view;
use pastracker_win_collector::{SyncReason, WindowsCloud};
use pastracker_win_collector::icon_extractor::{self, IconCache};
use pastracker_win_collector::win_events::now_utc_ms;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use ui_process::{ResidentClient, UiHost};

const SYNC_ARG: &str = "--sync-child";

use crate::commands::AppState;

const DARK_CANVAS: tauri::window::Color = tauri::window::Color(16, 16, 16, 255);
const KV_WINDOW_MAXIMIZED: &str = "windows_main_window_maximized";

fn resolve_data_dir() -> PathBuf {
    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let dir = base.join("Pastracker");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

/// Inject a local snapshot for the first paint.
fn open_main_window(app: &AppHandle) -> tauri::Result<()> {
    let state = app.state::<AppState>();
    let names_pending = !APP_NAMES.is_completed();
    let live = state.collector.activity_snapshot();
    let (boot_script, start_maximized) = if let Ok(store) = state.store.lock() {
        let now_ms = now_utc_ms();
        let tz = parse_tz("Asia/Tokyo");
        let cutoff = store.day_cutoff_hour().unwrap_or_default();
        let date = logical_date_for_utc(now_ms, tz, cutoff);
        let boot_script = compute_timeline_day_view(
            &store,
            date,
            tz,
            cutoff,
            DeviceScope::All,
            DeviceScope::Windows,
            now_ms,
            live,
        )
        .ok()
        .and_then(|vm| serde_json::to_string(&vm).ok())
        .map(|json| {
            format!(
                "window.__PASTRACKER_BOOT__ = {json}; window.__PASTRACKER_BOOT_CUTOFF__ = {cutoff}; window.__PASTRACKER_NAMES_PENDING__ = {names_pending};"
            )
        })
        .unwrap_or_default();
        let maximized = store.get_kv(KV_WINDOW_MAXIMIZED).ok().flatten().as_deref() == Some("1");
        (boot_script, maximized)
    } else {
        (String::new(), false)
    };

    let udf_dir = resolve_data_dir().join("WebView2UDF");
    let mut builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title("Pastracker")
        .inner_size(1360.0, 880.0)
        .min_inner_size(1024.0, 680.0)
        .decorations(false)
        .shadow(true)
        .center()
        .visible(!start_maximized)
        .theme(Some(tauri::Theme::Dark))
        .background_color(DARK_CANVAS)
        .data_directory(udf_dir)
        .additional_browser_args(
            "--disable-background-networking --disable-component-update --disable-sync --disk-cache-size=1048576",
        )
        .on_navigation(|url| {
            // Lock High-IL WebView2 strictly to local Tauri origin (never render arbitrary external web pages)
            url.as_str() == "about:blank"
                || matches!(
                    url.host_str(),
                    Some("tauri.localhost")
                        | Some("ipc.localhost")
                        | Some("localhost")
                        | Some("127.0.0.1")
                )
                || url.scheme() == "tauri"
        });

    if !boot_script.is_empty() {
        builder = builder.initialization_script(&boot_script);
    }

    let window = builder.build()?;
    if start_maximized {
        // Tauri attaches the frameless resize border during build(). Maximize
        // afterwards so it receives WM_SIZE and stops intercepting edge clicks.
        window.maximize()?;
        window.show()?;
    }

    // Closing the dashboard exits this process. Save before the native window is destroyed.
    let main = window.clone();
    let minimized = std::sync::atomic::AtomicBool::new(false);
    window.on_window_event(move |event| {
        // WM_SIZE reports a zero client area when minimized. A focus change
        // (Alt+Tab) or a normal resize must not trigger cloud traffic.
        if let WindowEvent::Resized(size) = event {
            let hidden = size.width == 0 || size.height == 0;
            if minimized.swap(hidden, std::sync::atomic::Ordering::Relaxed) && !hidden {
                main.state::<AppState>().collector.dashboard_shown();
            }
        }
        if matches!(event, WindowEvent::CloseRequested { .. })
            && let Ok(maximized) = main.is_maximized()
            && maximized != start_maximized
            && let Ok(store) = main.state::<AppState>().store.lock()
        {
            let _ = store.set_kv(KV_WINDOW_MAXIMIZED, if maximized { "1" } else { "0" });
        }
    });
    Ok(())
}

// The first WebView may receive its boot snapshot while the background
// worker is still resolving names. Both entry points join the same scan.
static APP_NAMES: std::sync::Once = std::sync::Once::new();

fn refresh_historical_app_names(state: &AppState) -> tauri::async_runtime::JoinHandle<()> {
    let db_path = state.db_path.clone();
    let source_id = state.source_id.clone();
    let collector = state.collector.clone();
    tauri::async_runtime::spawn_blocking(move || {
        APP_NAMES.call_once(|| {
            #[cfg(windows)]
            {
                use pastracker_win_collector::app_resolver::query_file_description;
                let apps = pastracker_win_collector::installed_apps::load();
                let Ok(store) = LocalStore::open(db_path) else {
                    return;
                };
                // New windows live in the resident until their first checkpoint.
                if let Some(session) = collector
                    .activity_snapshot()
                    .and_then(|live| live.foreground)
                    && let Some(app) = apps.lookup(&session.app_key)
                {
                    let _ = store.remember_registered_app_name(
                        &session.app_key,
                        &app.name,
                        now_utc_ms(),
                    );
                }
                let _ = store.repair_windows_registrations(&source_id, now_utc_ms(), |key| {
                    apps.lookup(key).map(|app| app.name)
                });
                let Ok(keys) = store.app_names_due(&source_id, "windows", now_utc_ms()) else {
                    return;
                };
                for key in keys {
                    let Some(path) = icon_extractor::expand_normalized_exe_path(&key) else {
                        continue;
                    };
                    if let Some(name) = path.to_str().and_then(query_file_description) {
                        let _ = store.remember_local_app_name(&key, "windows", &name, now_utc_ms());
                    }
                }
            }
        });
    })
}

#[tauri::command]
async fn cmd_wait_for_app_names(state: tauri::State<'_, AppState>) -> Result<(), String> {
    refresh_historical_app_names(&state)
        .await
        .map_err(|e| e.to_string())
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let data_dir = resolve_data_dir();
    if let Some(arg) = std::env::args_os().nth(1) {
        if arg == "--register-browser" {
            pastracker_win_collector::native_messaging::register_bundled_host(&data_dir)?;
            return Ok(());
        }
        if arg == "--set-startup=on" {
            pastracker_win_collector::startup::set_startup_from_installer(true)?;
            return Ok(());
        }
        if arg == "--set-startup=off" {
            pastracker_win_collector::startup::set_startup_from_installer(false)?;
            return Ok(());
        }
    }
    let db_path = data_dir.join("pastracker.db");
    if std::env::args_os().any(|a| a == SYNC_ARG) {
        // Only the short-lived child touches WinHTTP and the encryption keys.
        // Its stdin closes if the resident exits during a request.
        use std::io::Read;
        let mut start = [0];
        std::io::stdin().read_exact(&mut start)?;
        let reason = SyncReason::from_byte(start[0]).ok_or("missing sync request")?;
        std::thread::spawn(|| {
            let _ = std::io::stdin().read(&mut [0]);
            std::process::exit(0);
        });
        pastracker_win_collector::run_background_sync(&db_path, reason)?;
        return Ok(());
    }
    #[cfg(windows)]
    if !std::env::args_os().any(|a| a == ui_process::UI_ARG) {
        use std::io::Write;
        use std::process::{Command, Stdio};
        let mut ui = UiHost::default();
        let updates = ui.updates.clone();
        let exe = std::env::current_exe()?;
        return pastracker_win_collector::win_events::run_resident(
            db_path,
            std::env::args_os().any(|a| a == "--background"),
            std::env::args_os().any(|a| a == "--seed-demo"),
            move |collector| {
                if let Err(err) = ui.open(collector) {
                    eprintln!("Pastracker UI: {err}");
                }
            },
            move |reason| {
                let Ok(mut child) = Command::new(&exe)
                    .arg(SYNC_ARG)
                    .stdin(Stdio::piped())
                    .spawn()
                else {
                    return false;
                };
                // Child::wait would otherwise close stdin, terminating the sync.
                let mut control = child.stdin.take().unwrap();
                if control.write_all(&[reason as u8]).is_err() {
                    drop(control);
                    let _ = child.wait();
                    return false;
                }
                let success = child.wait().is_ok_and(|status| status.success());
                if !reason.upload_only() {
                    updates.synced();
                }
                success
            },
        );
    }

    // This process never starts hooks, a second tray, recovery or automatic sync.
    let store = LocalStore::open(&db_path)?;
    let source_id = store
        .get_kv("windows_source_id")?
        .ok_or("resident is not initialized")?;
    let cloud = Arc::new(WindowsCloud {
        db_path: db_path.clone(),
        source_id: source_id.clone(),
    });
    let icons = Arc::new(IconCache::new(&data_dir, Some(db_path.clone())));
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            cmd_wait_for_app_names,
            commands::cmd_dashboard_shown,
            commands::cmd_get_timeline_day_view,
            commands::cmd_get_week_timeline_view,
            commands::cmd_list_categories,
            commands::cmd_upsert_category,
            commands::cmd_delete_category,
            commands::cmd_reorder_categories,
            commands::cmd_get_apps_sites_view,
            commands::cmd_get_entity_detail,
            commands::cmd_search_unified_history,
            commands::cmd_open_external_url,
            commands::cmd_update_entity_meta,
            commands::cmd_set_app_name,
            commands::cmd_set_pause,
            commands::cmd_resume_collection,
            commands::cmd_dry_run_sanitize_web,
            commands::cmd_get_system_status,
            commands::cmd_save_settings,
            commands::cmd_get_e2ee_master_key,
            commands::cmd_generate_e2ee_master_key,
            commands::cmd_set_day_cutoff_hour,
            commands::cmd_get_startup_status,
            commands::cmd_set_startup_enabled,
            commands::cmd_register_logon_task,
            commands::cmd_unregister_logon_task,
            commands::cmd_get_native_messaging_status,
            commands::cmd_register_native_messaging,
            commands::cmd_unregister_native_messaging,
            commands::cmd_trigger_sync_now,
            commands::cmd_get_cloud_archive_status,
            commands::cmd_run_cloud_archive,
            commands::cmd_get_cloudflare_monitor_config,
            commands::cmd_save_cloudflare_monitor_config,
            commands::cmd_get_cached_cloudflare_usage_report,
            commands::cmd_get_cloudflare_usage_report,
            commands::cmd_export_ndjson,
            commands::cmd_get_app_icons,
            commands::cmd_get_app_icon_status,
            commands::cmd_get_last_pull_at,
            commands::cmd_refresh_app_icon,
            commands::cmd_set_window_theme,
            commands::cmd_parse_pairing_uri,
            commands::cmd_decode_qr_luma,
            commands::cmd_create_pairing_invite,
            commands::cmd_get_pairing_session_status,
            commands::cmd_approve_invite_session,
            commands::cmd_reject_invite_session,
            commands::cmd_submit_invite_join,
            commands::cmd_start_approval_wait,
            commands::cmd_cancel_approval_wait,
            commands::cmd_poll_approval_wait,
            commands::cmd_approve_pairing_request,
            commands::cmd_self_register_ingest_token,
            commands::cmd_list_remote_devices,
            commands::cmd_revoke_remote_device,
        ])
        .setup(move |app| {
            let collector = ResidentClient::connect(app.handle())?;
            app.manage(AppState {
                db_path,
                source_id,
                store: Mutex::new(store),
                collector,
                cloud,
                icons,
                pending_approval: Mutex::new(None),
            });
            drop(refresh_historical_app_names(&app.state::<AppState>()));
            open_main_window(app.handle())?;
            Ok(())
        })
        .run(tauri::generate_context!())?;
    Ok(())
}
