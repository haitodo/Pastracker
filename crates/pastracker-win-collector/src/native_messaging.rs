//! User-initiated `HKCU` Native Messaging host registration for Chromium browsers on Windows.
//!
//! Policy note: This module NEVER force-installs any browser extension (`ExtensionInstallForcelist`
//! or `External Extensions` are untouched). It ONLY registers the `dev.pastracker.nmhost` stdio
//! manifest under `HKCU\Software\...\NativeMessagingHosts` when explicitly requested by the user
//! from the installer or Windows Settings, allowing a manually-installed Pastracker browser extension
//! (locked via `allowed_origins`) to write directly to local `pastracker.db`.

use std::path::{Path, PathBuf};

use pastracker_core::LocalStore;
use pastracker_core::models::LocalBrowserSourceInfo;
use pastracker_core::native_bridge::NATIVE_HOST_NAME;
use serde::{Deserialize, Serialize};

pub const MANIFEST_FILENAME: &str = "dev.pastracker.nmhost.json";
pub const NMHOST_EXE_NAME: &str = "pastracker-nmhost.exe";
const KV_CUSTOM_EXT_ID: &str = "native_messaging_ext_id";
const BUNDLED_EXTENSION_ID: Option<&str> = option_env!("PASTRACKER_EXTENSION_ID");
// NSIS reads this before removing the previous version. Keep the owning
// executable path so updates can repair even a missing host manifest.
const REGISTRATION_OWNER: &str = r"Software\pastracker\Pastracker\BrowserIntegration";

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
    pub bundled_extension_id: Option<String>,
    pub extension_dir: Option<PathBuf>,
    pub registration_error: Option<String>,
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
            return dir.join(NMHOST_EXE_NAME);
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

fn manifest_extension_id(bytes: &[u8], host_exe: &Path) -> Option<String> {
    let v: serde_json::Value = serde_json::from_slice(bytes).ok()?;
    let origins = v["allowed_origins"].as_array()?;
    if v["name"] != NATIVE_HOST_NAME
        || v["type"] != "stdio"
        || !v["path"]
            .as_str()?
            .eq_ignore_ascii_case(&host_exe.to_string_lossy())
        || origins.len() != 1
    {
        return None;
    }
    let origin = origins[0].as_str()?;
    let id = normalize_extension_id(origin).ok()?;
    (origin == format!("chrome-extension://{id}/")).then_some(id)
}

pub fn get_native_messaging_status(data_dir: &Path, store: &LocalStore) -> NativeMessagingStatus {
    let host_exe = resolve_nmhost_exe_path();
    let manifest = data_dir.join(MANIFEST_FILENAME);
    let expected_manifest_str = manifest.to_string_lossy().to_string();
    let registered_browsers = query_registered_browsers(&expected_manifest_str);
    let manifest_exists = manifest.exists();
    let host_exe_exists = host_exe.is_file();
    let active_id = std::fs::read(&manifest)
        .ok()
        .and_then(|bytes| manifest_extension_id(&bytes, &host_exe));
    let bundled_extension_id = BUNDLED_EXTENSION_ID.and_then(|s| normalize_extension_id(s).ok());
    let extension_dir = host_exe
        .parent()
        .map(|p| p.join("browser-extension"))
        .filter(|p| p.join("manifest.json").is_file());
    let registration_error = if !host_exe_exists {
        Some("連携用プログラムがありません。Windows 版を再インストールしてください。")
    } else if !manifest_exists && registered_browsers.is_empty() && !owns_registration(&host_exe) {
        None
    } else if active_id.is_none() {
        Some("登録ファイルが無効か、別のインストール先を参照しています。")
    } else if registered_browsers.len() != CHROMIUM_NM_REGISTRY_TARGETS.len() {
        Some("一部のブラウザに連携先が登録されていません。")
    } else {
        None
    };
    let registered = active_id.is_some() && registration_error.is_none();
    let extension_id = active_id
        .or_else(|| bundled_extension_id.clone())
        .or_else(|| {
            store
                .get_kv(KV_CUSTOM_EXT_ID)
                .ok()
                .flatten()
                .and_then(|s| normalize_extension_id(&s).ok())
        })
        .unwrap_or_default();
    let linked_sources = store.list_local_browser_sources().unwrap_or_default();

    NativeMessagingStatus {
        host_name: NATIVE_HOST_NAME.to_string(),
        registered,
        host_exe_path: host_exe.to_string_lossy().to_string(),
        host_exe_exists,
        manifest_path: expected_manifest_str,
        manifest_exists,
        extension_id,
        bundled_extension_id,
        extension_dir,
        registration_error: registration_error.map(String::from),
        registered_browsers,
        linked_sources,
    }
}

fn registration_id(
    store: &LocalStore,
    extension_id_override: Option<&str>,
    bundled_id: Option<&str>,
) -> Result<String, String> {
    if let Some(id) = extension_id_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(bundled_id)
    {
        return normalize_extension_id(id);
    }
    let saved = store.get_kv(KV_CUSTOM_EXT_ID).map_err(|e| e.to_string())?;
    normalize_extension_id(
        saved
            .as_deref()
            .ok_or("詳細設定で拡張機能 ID を入力してください。")?,
    )
}

pub fn register_native_messaging_host(
    data_dir: &Path,
    store: &LocalStore,
    extension_id_override: Option<&str>,
) -> Result<NativeMessagingStatus, String> {
    let ext_id = registration_id(store, extension_id_override, BUNDLED_EXTENSION_ID)?;
    register_host(data_dir, &ext_id)?;
    let _ = store.set_kv(KV_CUSTOM_EXT_ID, &ext_id);
    Ok(get_native_messaging_status(data_dir, store))
}

/// NSIS uses the same registration as Settings without opening the user's database
/// or launching the resident, WebView, or sync process.
pub fn register_bundled_host(data_dir: &Path) -> Result<(), String> {
    let id = BUNDLED_EXTENSION_ID.ok_or("ブラウザ拡張機能が同梱されていません。")?;
    register_host(data_dir, &normalize_extension_id(id)?)
}

fn register_host(data_dir: &Path, ext_id: &str) -> Result<(), String> {
    let host_exe = resolve_nmhost_exe_path();
    if !host_exe.is_file() {
        return Err(format!(
            "連携用プログラムが見つかりません: {}",
            host_exe.to_string_lossy()
        ));
    }

    std::fs::create_dir_all(data_dir).map_err(|e| format!("create data dir: {e}"))?;
    let manifest_path = data_dir.join(MANIFEST_FILENAME);
    let manifest_json = build_native_host_manifest_json(&host_exe, ext_id);
    std::fs::write(&manifest_path, manifest_json.as_bytes())
        .map_err(|e| format!("write native host manifest: {e}"))?;

    let manifest_str = manifest_path.to_string_lossy().to_string();
    write_hkcu_registry_keys(&manifest_str, &host_exe)
}

pub fn unregister_native_messaging_host(
    data_dir: &Path,
    store: &LocalStore,
) -> Result<NativeMessagingStatus, String> {
    let manifest_path = data_dir.join(MANIFEST_FILENAME);
    delete_hkcu_registry_keys(&manifest_path.to_string_lossy())?;
    if manifest_path.exists() {
        std::fs::remove_file(&manifest_path).map_err(|e| e.to_string())?;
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
fn write_hkcu_registry_keys(manifest_path: &str, host_exe: &Path) -> Result<(), String> {
    use windows_sys::Win32::System::Registry::{
        HKEY, HKEY_CURRENT_USER, KEY_WRITE, REG_OPTION_NON_VOLATILE, REG_SZ, RegCloseKey,
        RegCreateKeyExW, RegSetValueExW,
    };

    let host = host_exe.to_string_lossy();
    let keys = CHROMIUM_NM_REGISTRY_TARGETS
        .iter()
        .map(|&(_, label, key)| (label, key, manifest_path))
        .chain([("Pastracker", REGISTRATION_OWNER, host.as_ref())]);
    for (label, subkey, value) in keys {
        let val_w = to_wide_null(value);
        let val_bytes_len = (val_w.len() * 2) as u32;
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
            return Err(format!(
                "{label} のレジストリキー作成に失敗しました (error {rc})"
            ));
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
            return Err(format!(
                "{label} のレジストリ値設定に失敗しました (error {set_rc})"
            ));
        }
    }
    Ok(())
}

#[cfg(not(windows))]
fn write_hkcu_registry_keys(_manifest_path: &str, _host_exe: &Path) -> Result<(), String> {
    Ok(())
}

#[cfg(windows)]
fn delete_hkcu_registry_keys(expected_manifest: &str) -> Result<(), String> {
    use windows_sys::Win32::Foundation::ERROR_FILE_NOT_FOUND;
    use windows_sys::Win32::System::Registry::{HKEY_CURRENT_USER, RegDeleteKeyW};

    let keys = CHROMIUM_NM_REGISTRY_TARGETS
        .iter()
        .filter(|(_, _, key)| registry_matches(key, expected_manifest))
        .map(|&(_, label, key)| (label, key))
        .chain(
            owns_registration(&resolve_nmhost_exe_path())
                .then_some(("Pastracker", REGISTRATION_OWNER)),
        );
    for (label, subkey) in keys {
        let sub_w = to_wide_null(subkey);
        let rc = unsafe { RegDeleteKeyW(HKEY_CURRENT_USER, sub_w.as_ptr()) };
        if rc != 0 && rc != ERROR_FILE_NOT_FOUND {
            return Err(format!(
                "{label} のレジストリキー削除に失敗しました (error {rc})"
            ));
        }
    }
    Ok(())
}

#[cfg(not(windows))]
fn delete_hkcu_registry_keys(_expected_manifest: &str) -> Result<(), String> {
    Ok(())
}

fn owns_registration(host: &Path) -> bool {
    registry_matches(REGISTRATION_OWNER, &host.to_string_lossy())
}

fn query_registered_browsers(expected_manifest: &str) -> Vec<String> {
    CHROMIUM_NM_REGISTRY_TARGETS
        .iter()
        .filter(|(_, _, key)| registry_matches(key, expected_manifest))
        .map(|&(_, label, _)| label.to_string())
        .collect()
}

#[cfg(windows)]
fn registry_matches(key: &str, expected: &str) -> bool {
    use windows_sys::Win32::System::Registry::{HKEY_CURRENT_USER, RRF_RT_REG_SZ, RegGetValueW};

    let key = to_wide_null(key);
    let mut buf = vec![0u16; expected.encode_utf16().count() + 1];
    let mut len = (buf.len() * 2) as u32;
    let rc = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            key.as_ptr(),
            core::ptr::null(),
            RRF_RT_REG_SZ,
            core::ptr::null_mut(),
            buf.as_mut_ptr().cast(),
            &mut len,
        )
    };
    rc == 0
        && String::from_utf16_lossy(&buf)
            .trim_end_matches('\0')
            .eq_ignore_ascii_case(expected)
}

#[cfg(not(windows))]
fn registry_matches(_key: &str, _expected: &str) -> bool {
    false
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
    fn status_requires_current_host_and_exactly_one_valid_extension_origin() {
        let exe = Path::new(r"C:\アプリ\Pastracker\pastracker-nmhost.exe");
        let json = build_native_host_manifest_json(exe, DUMMY_EXTENSION_ID);
        assert_eq!(
            manifest_extension_id(json.as_bytes(), exe).as_deref(),
            Some(DUMMY_EXTENSION_ID)
        );
        assert!(manifest_extension_id(json.as_bytes(), Path::new("old.exe")).is_none());
        assert!(manifest_extension_id(b"{}", exe).is_none());
        let mut v: serde_json::Value = serde_json::from_str(&json).unwrap();
        for origins in [
            serde_json::json!([DUMMY_EXTENSION_ID]),
            serde_json::json!(["chrome-extension://*/"]),
            serde_json::json!([format!("chrome-extension://{DUMMY_EXTENSION_ID}/"), "*"]),
        ] {
            v["allowed_origins"] = origins;
            assert!(manifest_extension_id(v.to_string().as_bytes(), exe).is_none());
        }
    }

    #[test]
    fn packaged_registration_needs_no_input_and_ignores_stale_development_ids() {
        let store = LocalStore::open_in_memory().unwrap();
        let bundled = Some(DUMMY_EXTENSION_ID);
        assert!(registration_id(&store, None, None).is_err());
        assert_eq!(
            registration_id(&store, None, bundled).unwrap(),
            DUMMY_EXTENSION_ID
        );
        let other = "a".repeat(32);
        store.set_kv(KV_CUSTOM_EXT_ID, &other).unwrap();
        assert_eq!(
            registration_id(&store, Some(" "), bundled).unwrap(),
            DUMMY_EXTENSION_ID
        );
        assert_eq!(
            registration_id(&store, Some(&other), bundled).unwrap(),
            other
        );
        assert!(registration_id(&store, Some("invalid"), bundled).is_err());
        assert_eq!(registration_id(&store, None, None).unwrap(), other);
    }
}
