//! Pastracker Native Messaging Host (`pastracker-nmhost.exe`).
//! Spawned on-demand by Chrome / Edge / Brave / Vivaldi via `chrome.runtime.sendNativeMessage`
//! (`type: "stdio"`), commits browser activity directly into `%LOCALAPPDATA%\Pastracker\pastracker.db`
//! (SQLite WAL), returns unified Windows pause & privacy state, and exits immediately with 0 resident RAM.

use std::io;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use pastracker_core::native_bridge::{
    NATIVE_BRIDGE_PROTOCOL_VERSION, NATIVE_HOST_NAME,
    handle_native_message_with_pause_notification, read_native_frame, write_native_frame,
};

fn now_utc_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn resolve_default_db_path() -> PathBuf {
    let base = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let dir = base.join("Pastracker");
    let _ = std::fs::create_dir_all(&dir);
    dir.join("pastracker.db")
}

fn parse_cli_db_override() -> (Option<PathBuf>, bool) {
    let mut args = std::env::args().skip(1);
    let mut db_override: Option<PathBuf> = None;
    let mut print_info = false;

    while let Some(arg) = args.next() {
        if arg == "--db" {
            if let Some(p) = args.next() {
                db_override = Some(PathBuf::from(p));
            }
        } else if arg == "--version" || arg == "--info" {
            print_info = true;
        }
    }
    (db_override, print_info)
}

fn notify_resident(_db: &std::path::Path) {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::UI::WindowsAndMessaging::{FindWindowW, PostMessageW, WM_APP};
        let title: Vec<_> = _db.as_os_str().encode_wide().chain(Some(0)).collect();
        // tray::SETTINGS_CHANGED carries no user data. The resident rereads SQLite.
        unsafe {
            let hwnd = FindWindowW(
                windows_sys::w!("PastrackerWinCollectorClass"),
                title.as_ptr(),
            );
            if !hwnd.is_null() {
                PostMessageW(hwnd, WM_APP + 3, 0, 0);
            }
        }
    }
}

fn main() {
    let (db_override, print_info) = parse_cli_db_override();
    let db_path = db_override.unwrap_or_else(resolve_default_db_path);

    if print_info {
        println!(
            "{}",
            serde_json::json!({
                "host": NATIVE_HOST_NAME,
                "version": env!("CARGO_PKG_VERSION"),
                "protocol_version": NATIVE_BRIDGE_PROTOCOL_VERSION,
                "db_path": db_path.to_string_lossy(),
            })
        );
        return;
    }

    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = stdin.lock();
    let mut writer = stdout.lock();

    while let Ok(Some(frame)) = read_native_frame(&mut reader) {
        if frame.is_empty() {
            continue;
        }
        let raw_json = match std::str::from_utf8(&frame) {
            Ok(s) => s,
            Err(_) => {
                let err = r#"{"ok":false,"protocol_version":1,"host_version":"0.1.0","accepted_count":0,"persisted_count":0,"rejected":[],"error":"INVALID_UTF8"}"#;
                if write_native_frame(&mut writer, err.as_bytes()).is_err() {
                    break;
                }
                continue;
            }
        };
        let resp_json =
            handle_native_message_with_pause_notification(&db_path, raw_json, now_utc_ms(), || {
                notify_resident(&db_path)
            });
        if write_native_frame(&mut writer, resp_json.as_bytes()).is_err() {
            break;
        }
    }
}
