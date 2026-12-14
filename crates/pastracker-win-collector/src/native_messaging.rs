//! User-initiated `HKCU` Native Messaging host registration for Chromium browsers on Windows.
//!
//! Policy note: This module NEVER force-installs any browser extension (`ExtensionInstallForcelist`
//! or `External Extensions` are untouched). It ONLY registers the `dev.pastracker.nmhost` stdio
//! manifest under `HKCU\Software\...\NativeMessagingHosts` when explicitly requested by the user
//! from the Windows Settings screen, allowing a manually-installed Pastracker browser extension
//! (locked via `allowed_origins`) to write directly to local `pastracker.db`.

use std::path::{Path, PathBuf};

use pastracker_core::models::LocalBrowserSourceInfo;
use pastracker_core::native_bridge::NATIVE_HOST_NAME;
use pastracker_core::LocalStore;
use serde::{Deserialize, Serialize};

pub const MANIFEST_FILENAME: &str = "dev.pastracker.nmhost.json";
pub const NMHOST_EXE_NAME: &str = "pastracker-nmhost.exe";
const KV_CUSTOM_EXT_ID: &str = "native_messaging_ext_id";

pub const CHROMIUM_NM_REGISTRY_TARGETS: &[(&str, &str, &str)] = &[
    (
        "chrome",
        "Google Chrome",
        r"Software\Google\Chrome\NativeMessagingHosts\dev.pastracker.nmhost",
    ),
    (
        "edge",
        "Microsoft Edge",
        r"Software\Microsoft\Edge\NativeMessagingHosts\dev.pastracker.nmhost",
    ),
    (
        "brave",
        "Brave",
        r"Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\dev.pastracker.nmhost",
    ),
    (
        "vivaldi",
        "Vivaldi",
        r"Software\Vivaldi\NativeMessagingHosts\dev.pastracker.nmhost",
    ),
];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NativeMessagingStatus {
    pub host_name: String,
    pub registered: bool,
    pub host_exe_path: String,
    pub host_exe_exists: bool,
    pub manifest_path: String,
    pub manifest_exists: bool,
    pub extension_id: String,
    pub registered_browsers: Vec<String>,
    pub linked_sources: Vec<LocalBrowserSourceInfo>,
}

/// Validate and normalize a Chromium 32-character Extension ID (`'a'..='p'`).
pub fn normalize_extension_id(raw: &str) -> Result<String, String> {
    let trimmed = raw
        .trim()
        .trim_start_matches("chrome-extension://")
        .trim_start_matches("extension://")
        .trim_end_matches('/')
        .trim()
        .to_ascii_lowercase();
    if trimmed.len() != 32 || !trimmed.bytes().all(|b| (b'a'..=b'p').contains(&b)) {
        return Err(
            "拡張機能 ID は 'a'〜'p' の32文字である必要があります（例: abcdefghijklmnopabcdefghijklmnop）。"
                .to_string(),
        );
    }
    Ok(trimmed)
}

pub fn resolve_nmhost_exe_path() -> PathBuf {
    if let Ok(cur) = std::env::current_exe() {
        if let Some(dir) = cur.parent() {
            let candidate = dir.join(NMHOST_EXE_NAME);
            if candidate.exists() {
                return candidate;
            }
            // Fallback when running tests inside target/debug/deps/
            if let Some(parent_dir) = dir.parent() {
                let parent_candidate = parent_dir.join(NMHOST_EXE_NAME);
                if parent_candidate.exists() {
                    return parent_candidate;
                }
            }
            return candidate;
        }
    }
    PathBuf::from(NMHOST_EXE_NAME)
}

pub fn build_native_host_manifest_json(host_exe_path: &Path, extension_id: &str) -> String {
    let origins = vec![format!("chrome-extension://{extension_id}/")];
    serde_json::to_string_pretty(&serde_json::json!({
        "name": NATIVE_HOST_NAME,
        "description": "Pastracker Local Native Messaging Host (SQLite WAL Bridge)",
        "path": host_exe_path.to_string_lossy(),
        "type": "stdio",
        "allowed_origins": origins,
    }))
    .unwrap_or_default()
}

pub fn get_native_messaging_status(data_dir: &Path, store: &LocalStore) -> NativeMessagingStatus {
    let host_exe = resolve_nmhost_exe_path();
    let manifest = data_dir.join(MANIFEST_FILENAME);
    let saved_ext_id = store
        .get_kv(KV_CUSTOM_EXT_ID)
        .ok()
        .flatten()
        .and_then(|s| normalize_extension_id(&s).ok())
        .unwrap_or_default();

    let expected_manifest_str = manifest.to_string_lossy().to_string();
    let registered_browsers = query_registered_browsers(&expected_manifest_str);
    let manifest_exists = manifest.exists();
    let host_exe_exists = host_exe.exists();
    let registered = !registered_browsers.is_empty() && manifest_exists;
    let linked_sources = store.list_local_browser_sources().unwrap_or_default();

    NativeMessagingStatus {
        host_name: NATIVE_HOST_NAME.to_string(),
        registered,
        host_exe_path: host_exe.to_string_lossy().to_string(),
        host_exe_exists,
        manifest_path: expected_manifest_str,
        manifest_exists,
        extension_id: saved_ext_id,
        registered_browsers,
        linked_sources,
    }
}

pub fn register_native_messaging_host(
    data_dir: &Path,
    store: &LocalStore,
    extension_id_override: Option<&str>,
) -> Result<NativeMessagingStatus, String> {
    let ext_id = match extension_id_override.map(str::trim).filter(|s| !s.is_empty()) {
        Some(custom) => normalize_extension_id(custom)?,
        None => store
            .get_kv(KV_CUSTOM_EXT_ID)
            .ok()
            .flatten()
            .and_then(|s| normalize_extension_id(&s).ok())
            .ok_or_else(|| {
                "拡張機能 ID を入力してください（pnpm build:browser 実行後の dist/extension-id.txt またはブラウザの拡張機能画面で確認できます）。"
                    .to_string()
            })?,
    };

    let host_exe = resolve_nmhost_exe_path();
    if !host_exe.exists() {
        return Err(format!(
            "ネイティブホスト実行ファイルが見つかりません: {}（先に cargo build --workspace で pastracker-nmhost をビルドしてください）",
            host_exe.to_string_lossy()
        ));
    }

    std::fs::create_dir_all(data_dir).map_err(|e| format!("create data dir: {e}"))?;
    let manifest_path = data_dir.join(MANIFEST_FILENAME);
    let manifest_json = build_native_host_manifest_json(&host_exe, &ext_id);
    std::fs::write(&manifest_path, manifest_json.as_bytes())
        .map_err(|e| format!("write native host manifest: {e}"))?;

    let manifest_str = manifest_path.to_string_lossy().to_string();
    write_hkcu_registry_keys(&manifest_str)?;
    let _ = store.set_kv(KV_CUSTOM_EXT_ID, &ext_id);

    Ok(get_native_messaging_status(data_dir, store))
}

pub fn unregister_native_messaging_host(
    data_dir: &Path,
    store: &LocalStore,
) -> Result<NativeMessagingStatus, String> {
    delete_hkcu_registry_keys()?;
    let manifest_path = data_dir.join(MANIFEST_FILENAME);
    if manifest_path.exists() {
        let _ = std::fs::remove_file(&manifest_path);
    }
    Ok(get_native_messaging_status(data_dir, store))
}

#[cfg(windows)]
fn to_wide_null(s: &str) -> Vec<u16> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    OsStr::new(s).encode_wide().chain(Some(0)).collect()
}

#[cfg(windows)]
fn write_hkcu_registry_keys(manifest_path: &str) -> Result<(), String> {
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_WRITE,
        REG_OPTION_NON_VOLATILE, REG_SZ,
    };

    let val_w = to_wide_null(manifest_path);
    let val_bytes_len = (val_w.len() * 2) as u32;

    for &(_id, label, subkey) in CHROMIUM_NM_REGISTRY_TARGETS {
        let sub_w = to_wide_null(subkey);
        let mut hkey: HKEY = core::ptr::null_mut();
        let rc = unsafe {
            RegCreateKeyExW(
                HKEY_CURRENT_USER,
                sub_w.as_ptr(),
                0,
                core::ptr::null(),
                REG_OPTION_NON_VOLATILE,
                KEY_WRITE,
                core::ptr::null(),
                &mut hkey,
                core::ptr::null_mut(),
            )
        };
        if rc != 0 {
            return Err(format!("{label} のレジストリキー作成に失敗しました (error {rc})"));
        }
        let set_rc = unsafe {
            RegSetValueExW(
                hkey,
                core::ptr::null(),
                0,
                REG_SZ,
                val_w.as_ptr() as *const u8,
                val_bytes_len,
            )
        };
        unsafe {
            RegCloseKey(hkey);
        }
        if set_rc != 0 {
            return Err(format!("{label} のレジストリ値設定に失敗しました (error {set_rc})"));
        }
    }
    Ok(())
}

#[cfg(not(windows))]
fn write_hkcu_registry_keys(_manifest_path: &str) -> Result<(), String> {
    Ok(())
}

#[cfg(windows)]
fn delete_hkcu_registry_keys() -> Result<(), String> {
    use windows_sys::Win32::Foundation::ERROR_FILE_NOT_FOUND;
    use windows_sys::Win32::System::Registry::{RegDeleteKeyW, HKEY_CURRENT_USER};

    for &(_id, label, subkey) in CHROMIUM_NM_REGISTRY_TARGETS {
        let sub_w = to_wide_null(subkey);
        let rc = unsafe { RegDeleteKeyW(HKEY_CURRENT_USER, sub_w.as_ptr()) };
        if rc != 0 && rc != ERROR_FILE_NOT_FOUND {
            return Err(format!("{label} のレジストリキー削除に失敗しました (error {rc})"));
        }
    }
    Ok(())
}

#[cfg(not(windows))]
fn delete_hkcu_registry_keys() -> Result<(), String> {
    Ok(())
}

#[cfg(windows)]
fn query_registered_browsers(expected_manifest: &str) -> Vec<String> {
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, KEY_READ, REG_SZ,
    };

    let mut out = Vec::new();
    for &(_id, label, subkey) in CHROMIUM_NM_REGISTRY_TARGETS {
        let sub_w = to_wide_null(subkey);
        let mut hkey: HKEY = core::ptr::null_mut();
        let rc = unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, sub_w.as_ptr(), 0, KEY_READ, &mut hkey) };
        if rc != 0 {
            continue;
        }
        let mut vtype: u32 = 0;
        let mut byte_len: u32 = 2048;
        let mut buf = vec![0u16; (byte_len as usize) / 2];
        let qrc = unsafe {
            RegQueryValueExW(
                hkey,
                core::ptr::null(),
                core::ptr::null(),
                &mut vtype,
                buf.as_mut_ptr() as *mut u8,
                &mut byte_len,
            )
        };
        unsafe {
            RegCloseKey(hkey);
        }
        if qrc == 0 && vtype == REG_SZ && byte_len >= 2 {
            let u16_len = (byte_len as usize) / 2;
            let val = String::from_utf16_lossy(&buf[..u16_len])
                .trim_matches('\0')
                .to_string();
            if val.eq_ignore_ascii_case(expected_manifest) {
                out.push(label.to_string());
            }
        }
    }
    out
}

#[cfg(not(windows))]
fn query_registered_browsers(_expected_manifest: &str) -> Vec<String> {
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    const DUMMY_EXTENSION_ID: &str = "abcdefghijklmnopabcdefghijklmnop";

    #[test]
    fn validates_and_normalizes_extension_id() {
        assert_eq!(
            normalize_extension_id(&format!("chrome-extension://{DUMMY_EXTENSION_ID}/")).unwrap(),
            DUMMY_EXTENSION_ID
        );
        assert!(normalize_extension_id("invalid-short").is_err());
        assert!(normalize_extension_id("zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz").is_err());
    }

    #[test]
    fn builds_valid_stdio_native_host_manifest() {
        let json = build_native_host_manifest_json(
            Path::new(r"C:\Tools\Pastracker\pastracker-nmhost.exe"),
            DUMMY_EXTENSION_ID,
        );
        let v: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(v["name"], "dev.pastracker.nmhost");
        assert_eq!(v["type"], "stdio");
        assert_eq!(v["allowed_origins"].as_array().unwrap().len(), 1);
        assert_eq!(
            v["allowed_origins"][0],
            format!("chrome-extension://{DUMMY_EXTENSION_ID}/")
        );
    }

    #[test]
    fn register_requires_extension_id_when_unset() {
        let store = LocalStore::open_in_memory().unwrap();
        let err = register_native_messaging_host(Path::new("."), &store, None).unwrap_err();
        assert!(err.contains("拡張機能 ID"));
    }
}
