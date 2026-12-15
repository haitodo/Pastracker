//! Windows per-user logon startup management (`HKCU\...\Run`) coordinated with
//! optional Task Scheduler (`\Pastracker\WindowsAgent`) registration.
//!
//! Default policy: startup launch is enabled by default for new installations
//! and first interactive runs, while preserving explicit user opt-outs and
//! never clobbering another installation's active registration automatically.

use std::path::{Path, PathBuf};

use pastracker_core::LocalStore;
use serde::{Deserialize, Serialize};

use crate::task_scheduler::{
    LogonTaskInfo, query_logon_task, register_logon_task, unregister_logon_task,
};

pub const RUN_REGISTRY_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
pub const STARTUP_APPROVED_RUN_KEY: &str =
    r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";
pub const RUN_VALUE_NAME: &str = "Pastracker";
// Matches NSIS `${MANUPRODUCTKEY}\Startup` (same parent as BrowserIntegration).
pub const STARTUP_PREF_KEY: &str = r"Software\pastracker\Pastracker\Startup";
pub const STARTUP_PREF_ENABLED_VALUE: &str = "Enabled";
pub const KV_STARTUP_INITIALIZED: &str = "startup_auto_launch";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct StartupStatus {
    /// True when this installation will automatically launch at Windows logon
    /// via either `HKCU\...\Run` (not disabled by Task Manager) or Task Scheduler.
    pub enabled: bool,
    pub run_registry_registered: bool,
    pub run_registry_matches_current_exe: bool,
    pub registered_exe_path: Option<String>,
    pub disabled_by_windows: bool,
    pub logon_task_registered: bool,
    pub logon_task_highest_available: bool,
    pub logon_task_matches_current_exe: bool,
    pub current_exe_path: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DefaultStartupAction {
    Enable,
    SyncPreferenceOnly(bool),
    Skip,
}

pub fn build_run_command(exe_path: &Path) -> String {
    format!("\"{}\" --background", exe_path.to_string_lossy())
}

pub fn parse_run_command_exe(command: &str) -> Option<String> {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(rest) = trimmed.strip_prefix('"') {
        let end = rest.find('"')?;
        let exe = rest[..end].trim();
        return (!exe.is_empty()).then(|| exe.to_string());
    }
    let exe = trimmed.split_whitespace().next().unwrap_or_default().trim();
    (!exe.is_empty()).then(|| exe.to_string())
}

pub fn paths_equal_windows(a: &str, b: &str) -> bool {
    let normalize = |s: &str| {
        s.trim()
            .trim_matches('"')
            .trim_start_matches(r"\\?\")
            .replace('/', "\\")
    };
    normalize(a).eq_ignore_ascii_case(&normalize(b))
}

/// Windows stores Startup Manager toggle state under `Explorer\StartupApproved\Run`
/// as a 12-byte binary blob where an odd first byte (e.g. `0x03`, `0x07`) means disabled.
pub fn is_startup_approved_disabled(bytes: &[u8]) -> bool {
    bytes.first().is_some_and(|first| (first & 1) == 1)
}

pub fn compute_startup_status(
    run_cmd: Option<&str>,
    approved_bytes: Option<&[u8]>,
    logon_task: Option<&LogonTaskInfo>,
    current_exe: &Path,
) -> StartupStatus {
    let current_exe_path = current_exe.to_string_lossy().to_string();
    let registered_exe_path = run_cmd.and_then(parse_run_command_exe);
    let run_registry_registered = registered_exe_path.is_some();
    let run_registry_matches_current_exe = registered_exe_path
        .as_deref()
        .is_some_and(|p| paths_equal_windows(p, &current_exe_path));
    let disabled_by_windows =
        run_registry_registered && approved_bytes.is_some_and(is_startup_approved_disabled);

    let logon_task_registered = logon_task.is_some();
    let logon_task_highest_available = logon_task.is_some_and(|t| t.highest_available);
    let logon_task_matches_current_exe =
        logon_task.is_some_and(|t| paths_equal_windows(&t.exe_path, &current_exe_path));

    let enabled =
        (run_registry_matches_current_exe && !disabled_by_windows) || logon_task_matches_current_exe;

    StartupStatus {
        enabled,
        run_registry_registered,
        run_registry_matches_current_exe,
        registered_exe_path,
        disabled_by_windows,
        logon_task_registered,
        logon_task_highest_available,
        logon_task_matches_current_exe,
        current_exe_path,
    }
}

pub fn should_apply_default_startup(
    kv_value: Option<&str>,
    reg_enabled: Option<&str>,
    status: &StartupStatus,
) -> DefaultStartupAction {
    if kv_value.is_some() {
        return DefaultStartupAction::Skip;
    }
    if reg_enabled == Some("0") {
        return DefaultStartupAction::SyncPreferenceOnly(false);
    }
    if reg_enabled == Some("1") && status.enabled {
        return DefaultStartupAction::SyncPreferenceOnly(true);
    }
    if status.logon_task_registered {
        return DefaultStartupAction::SyncPreferenceOnly(true);
    }
    if status.run_registry_registered && !status.run_registry_matches_current_exe {
        return DefaultStartupAction::Skip;
    }
    if status.disabled_by_windows {
        return DefaultStartupAction::SyncPreferenceOnly(false);
    }
    if status.enabled {
        return DefaultStartupAction::SyncPreferenceOnly(true);
    }
    DefaultStartupAction::Enable
}

fn current_exe_path() -> Result<PathBuf, String> {
    std::env::current_exe().map_err(|e| format!("実行ファイルのパスを取得できませんでした: {e}"))
}

pub fn get_startup_status() -> StartupStatus {
    let exe = current_exe_path().unwrap_or_default();
    let run_cmd = read_hkcu_string(RUN_REGISTRY_KEY, Some(RUN_VALUE_NAME));
    let approved = read_hkcu_binary(STARTUP_APPROVED_RUN_KEY, RUN_VALUE_NAME);
    let task = query_logon_task();
    compute_startup_status(run_cmd.as_deref(), approved.as_deref(), task.as_ref(), &exe)
}

/// Applies the default-on startup setting once on first interactive launch,
/// honoring any prior installer opt-out, existing Task Scheduler task, or
/// another installation's active startup entry.
pub fn ensure_default_startup_on_first_run(store: &LocalStore) -> Result<bool, String> {
    let kv_val = store.get_kv(KV_STARTUP_INITIALIZED).ok().flatten();
    let reg_enabled = read_hkcu_string(STARTUP_PREF_KEY, Some(STARTUP_PREF_ENABLED_VALUE));
    let status = get_startup_status();

    match should_apply_default_startup(kv_val.as_deref(), reg_enabled.as_deref(), &status) {
        DefaultStartupAction::Enable => {
            let exe = current_exe_path()?;
            enable_run_startup(&exe)?;
            let _ = store.set_kv(KV_STARTUP_INITIALIZED, "1");
            Ok(true)
        }
        DefaultStartupAction::SyncPreferenceOnly(enabled) => {
            let _ = store.set_kv(KV_STARTUP_INITIALIZED, if enabled { "1" } else { "0" });
            Ok(false)
        }
        DefaultStartupAction::Skip => Ok(false),
    }
}

/// Updates startup registration from Settings UI and keeps Task Scheduler / Run
/// entries mutually consistent so logon does not race two instances.
pub fn set_startup_enabled(store: &LocalStore, enabled: bool) -> Result<StartupStatus, String> {
    let exe = current_exe_path()?;
    if enabled {
        enable_run_startup(&exe)?;
        // If a non-matching or standard Task Scheduler entry exists, clean it up when possible.
        if let Some(task) = query_logon_task()
            && (!task.highest_available
                || !paths_equal_windows(&task.exe_path, &exe.to_string_lossy()))
        {
            let _ = unregister_logon_task();
        }
        let _ = store.set_kv(KV_STARTUP_INITIALIZED, "1");
        Ok(get_startup_status())
    } else {
        delete_run_startup_entries()?;
        write_startup_preference(&exe, false)?;
        let _ = store.set_kv(KV_STARTUP_INITIALIZED, "0");
        if query_logon_task().is_some() {
            unregister_logon_task()?;
        }
        Ok(get_startup_status())
    }
}

/// Called by the NSIS installer (`--set-startup=on` / `--set-startup=off`)
/// without opening the user's SQLite database or launching the resident/UI.
pub fn set_startup_from_installer(enabled: bool) -> Result<(), String> {
    let exe = current_exe_path()?;
    let exe_str = exe.to_string_lossy();
    if enabled {
        // Preserve an existing Task Scheduler logon task pointing at this installation
        // instead of duplicating it with a Medium-IL Run entry.
        if query_logon_task().is_some_and(|t| paths_equal_windows(&t.exe_path, &exe_str)) {
            write_startup_preference(&exe, true)?;
            return Ok(());
        }
        enable_run_startup(&exe)
    } else {
        let existing = read_hkcu_string(RUN_REGISTRY_KEY, Some(RUN_VALUE_NAME));
        if existing
            .as_deref()
            .and_then(parse_run_command_exe)
            .is_some_and(|p| paths_equal_windows(&p, &exe_str))
        {
            delete_run_startup_entries()?;
        }
        write_startup_preference(&exe, false)
    }
}

/// Registers the Windows Task Scheduler logon task and removes any competing
/// `HKCU\...\Run` entry so a Medium-IL Run launch cannot preempt a High-IL task.
pub fn register_logon_task_and_sync(
    store: &LocalStore,
    highest_available: bool,
) -> Result<StartupStatus, String> {
    let exe = current_exe_path()?;
    let exe_str = exe.to_string_lossy();
    register_logon_task(&exe_str, highest_available)?;
    let _ = delete_run_startup_entries();
    let _ = write_startup_preference(&exe, true);
    let _ = store.set_kv(KV_STARTUP_INITIALIZED, "1");
    Ok(get_startup_status())
}

/// Unregisters the Windows Task Scheduler logon task and updates stored startup preference.
pub fn unregister_logon_task_and_sync(store: &LocalStore) -> Result<StartupStatus, String> {
    let exe = current_exe_path()?;
    unregister_logon_task()?;
    let status = get_startup_status();
    if !status.enabled {
        let _ = write_startup_preference(&exe, false);
        let _ = store.set_kv(KV_STARTUP_INITIALIZED, "0");
    }
    Ok(status)
}

fn enable_run_startup(exe: &Path) -> Result<(), String> {
    let cmd = build_run_command(exe);
    write_hkcu_string(RUN_REGISTRY_KEY, Some(RUN_VALUE_NAME), &cmd)?;
    // Clear any stale Windows Startup Manager disabled entry so the toggle takes effect.
    let _ = delete_hkcu_value(STARTUP_APPROVED_RUN_KEY, RUN_VALUE_NAME);
    write_startup_preference(exe, true)
}

fn delete_run_startup_entries() -> Result<(), String> {
    delete_hkcu_value(RUN_REGISTRY_KEY, RUN_VALUE_NAME)?;
    let _ = delete_hkcu_value(STARTUP_APPROVED_RUN_KEY, RUN_VALUE_NAME);
    Ok(())
}

fn write_startup_preference(exe: &Path, enabled: bool) -> Result<(), String> {
    let exe_str = exe.to_string_lossy();
    write_hkcu_string(STARTUP_PREF_KEY, None, &exe_str)?;
    write_hkcu_string(
        STARTUP_PREF_KEY,
        Some(STARTUP_PREF_ENABLED_VALUE),
        if enabled { "1" } else { "0" },
    )
}

#[cfg(windows)]
fn to_wide_null(s: &str) -> Vec<u16> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    OsStr::new(s).encode_wide().chain(Some(0)).collect()
}

#[cfg(windows)]
fn write_hkcu_string(subkey: &str, value_name: Option<&str>, value: &str) -> Result<(), String> {
    use windows_sys::Win32::System::Registry::{
        HKEY, HKEY_CURRENT_USER, KEY_WRITE, REG_OPTION_NON_VOLATILE, REG_SZ, RegCloseKey,
        RegCreateKeyExW, RegSetValueExW,
    };

    let sub_w = to_wide_null(subkey);
    let name_w = value_name.map(to_wide_null);
    let val_w = to_wide_null(value);
    let val_bytes_len = (val_w.len() * 2) as u32;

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
            "スタートアップ用レジストリキーの作成に失敗しました (error {rc})"
        ));
    }
    let set_rc = unsafe {
        RegSetValueExW(
            hkey,
            name_w.as_ref().map_or(core::ptr::null(), |w| w.as_ptr()),
            0,
            REG_SZ,
            val_w.as_ptr().cast(),
            val_bytes_len,
        )
    };
    unsafe {
        RegCloseKey(hkey);
    }
    if set_rc != 0 {
        return Err(format!(
            "スタートアップ用レジストリ値の保存に失敗しました (error {set_rc})"
        ));
    }
    Ok(())
}

#[cfg(not(windows))]
fn write_hkcu_string(_subkey: &str, _value_name: Option<&str>, _value: &str) -> Result<(), String> {
    Ok(())
}

#[cfg(windows)]
fn delete_hkcu_value(subkey: &str, value_name: &str) -> Result<(), String> {
    use windows_sys::Win32::Foundation::ERROR_FILE_NOT_FOUND;
    use windows_sys::Win32::System::Registry::{
        HKEY, HKEY_CURRENT_USER, KEY_SET_VALUE, RegCloseKey, RegDeleteValueW, RegOpenKeyExW,
    };

    let sub_w = to_wide_null(subkey);
    let name_w = to_wide_null(value_name);
    let mut hkey: HKEY = core::ptr::null_mut();
    let open_rc = unsafe {
        RegOpenKeyExW(
            HKEY_CURRENT_USER,
            sub_w.as_ptr(),
            0,
            KEY_SET_VALUE,
            &mut hkey,
        )
    };
    if open_rc == ERROR_FILE_NOT_FOUND {
        return Ok(());
    }
    if open_rc != 0 {
        return Err(format!(
            "スタートアップ用レジストリキーを開けませんでした (error {open_rc})"
        ));
    }
    let del_rc = unsafe { RegDeleteValueW(hkey, name_w.as_ptr()) };
    unsafe {
        RegCloseKey(hkey);
    }
    if del_rc != 0 && del_rc != ERROR_FILE_NOT_FOUND {
        return Err(format!(
            "スタートアップ登録の削除に失敗しました (error {del_rc})"
        ));
    }
    Ok(())
}

#[cfg(not(windows))]
fn delete_hkcu_value(_subkey: &str, _value_name: &str) -> Result<(), String> {
    Ok(())
}

#[cfg(windows)]
fn read_hkcu_string(subkey: &str, value_name: Option<&str>) -> Option<String> {
    use windows_sys::Win32::System::Registry::{HKEY_CURRENT_USER, RRF_RT_REG_SZ, RegGetValueW};

    let sub_w = to_wide_null(subkey);
    let name_w = value_name.map(to_wide_null);
    let name_ptr = name_w.as_ref().map_or(core::ptr::null(), |w| w.as_ptr());

    let mut bytes_len: u32 = 0;
    let probe_rc = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            sub_w.as_ptr(),
            name_ptr,
            RRF_RT_REG_SZ,
            core::ptr::null_mut(),
            core::ptr::null_mut(),
            &mut bytes_len,
        )
    };
    if probe_rc != 0 || bytes_len == 0 {
        return None;
    }

    let mut buf = vec![0u16; (bytes_len as usize).div_ceil(2)];
    let mut actual_len = (buf.len() * 2) as u32;
    let rc = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            sub_w.as_ptr(),
            name_ptr,
            RRF_RT_REG_SZ,
            core::ptr::null_mut(),
            buf.as_mut_ptr().cast(),
            &mut actual_len,
        )
    };
    if rc != 0 {
        return None;
    }
    let u16_len = (actual_len as usize) / 2;
    buf.truncate(u16_len);
    while buf.last() == Some(&0) {
        buf.pop();
    }
    Some(String::from_utf16_lossy(&buf))
}

#[cfg(not(windows))]
fn read_hkcu_string(_subkey: &str, _value_name: Option<&str>) -> Option<String> {
    None
}

#[cfg(windows)]
fn read_hkcu_binary(subkey: &str, value_name: &str) -> Option<Vec<u8>> {
    use windows_sys::Win32::System::Registry::{
        HKEY_CURRENT_USER, RRF_RT_REG_BINARY, RegGetValueW,
    };

    let sub_w = to_wide_null(subkey);
    let name_w = to_wide_null(value_name);

    let mut bytes_len: u32 = 0;
    let probe_rc = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            sub_w.as_ptr(),
            name_w.as_ptr(),
            RRF_RT_REG_BINARY,
            core::ptr::null_mut(),
            core::ptr::null_mut(),
            &mut bytes_len,
        )
    };
    if probe_rc != 0 || bytes_len == 0 {
        return None;
    }

    let mut buf = vec![0u8; bytes_len as usize];
    let mut actual_len = bytes_len;
    let rc = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            sub_w.as_ptr(),
            name_w.as_ptr(),
            RRF_RT_REG_BINARY,
            core::ptr::null_mut(),
            buf.as_mut_ptr().cast(),
            &mut actual_len,
        )
    };
    if rc != 0 {
        return None;
    }
    buf.truncate(actual_len as usize);
    Some(buf)
}

#[cfg(not(windows))]
fn read_hkcu_binary(_subkey: &str, _value_name: &str) -> Option<Vec<u8>> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_and_parses_quoted_and_unquoted_run_commands() {
        let exe = Path::new(r"C:\Users\Test User\AppData\Local\Programs\Pastracker\Pastracker.exe");
        let cmd = build_run_command(exe);
        assert_eq!(
            cmd,
            r#""C:\Users\Test User\AppData\Local\Programs\Pastracker\Pastracker.exe" --background"#
        );
        assert_eq!(
            parse_run_command_exe(&cmd).as_deref(),
            Some(r"C:\Users\Test User\AppData\Local\Programs\Pastracker\Pastracker.exe")
        );
        assert_eq!(
            parse_run_command_exe(r"C:\Pastracker\Pastracker.exe --background").as_deref(),
            Some(r"C:\Pastracker\Pastracker.exe")
        );
        assert_eq!(parse_run_command_exe("   "), None);
    }

    #[test]
    fn computes_status_for_run_registry_startup_approved_and_task_scheduler() {
        let exe = Path::new(r"C:\Users\Alice\AppData\Local\Programs\Pastracker\Pastracker.exe");
        let cmd = build_run_command(exe);

        // Active Run entry (matching path, enabled in StartupApproved)
        let active = compute_startup_status(Some(&cmd), Some(&[0x02, 0, 0, 0]), None, exe);
        assert!(active.enabled);
        assert!(active.run_registry_registered);
        assert!(active.run_registry_matches_current_exe);
        assert!(!active.disabled_by_windows);

        // Disabled by Windows Task Manager (odd leading byte in StartupApproved)
        let win_disabled = compute_startup_status(Some(&cmd), Some(&[0x03, 0, 0, 0]), None, exe);
        assert!(!win_disabled.enabled);
        assert!(win_disabled.run_registry_registered);
        assert!(win_disabled.disabled_by_windows);

        // Registered to a different executable path
        let other = compute_startup_status(
            Some(r#""D:\dev\Pastracker\target\debug\pastracker.exe" --background"#),
            None,
            None,
            exe,
        );
        assert!(!other.enabled);
        assert!(other.run_registry_registered);
        assert!(!other.run_registry_matches_current_exe);

        // Active via Task Scheduler HighestAvailable
        let task = LogonTaskInfo {
            exe_path: exe.to_string_lossy().to_uppercase(),
            highest_available: true,
        };
        let via_task = compute_startup_status(None, None, Some(&task), exe);
        assert!(via_task.enabled);
        assert!(via_task.logon_task_registered);
        assert!(via_task.logon_task_highest_available);
        assert!(via_task.logon_task_matches_current_exe);
    }

    #[test]
    fn default_startup_policy_enables_on_clean_first_run_and_respects_opt_out_and_other_installs() {
        let exe = Path::new(r"C:\Users\Alice\AppData\Local\Programs\Pastracker\Pastracker.exe");
        let empty = compute_startup_status(None, None, None, exe);

        // Clean first run -> default ON
        assert_eq!(
            should_apply_default_startup(None, None, &empty),
            DefaultStartupAction::Enable
        );

        // Already initialized in DB -> never re-enable
        assert_eq!(
            should_apply_default_startup(Some("0"), None, &empty),
            DefaultStartupAction::Skip
        );

        // Installer explicitly opted out -> sync DB preference without enabling
        assert_eq!(
            should_apply_default_startup(None, Some("0"), &empty),
            DefaultStartupAction::SyncPreferenceOnly(false)
        );

        // Installer already enabled -> sync DB preference
        let cmd = build_run_command(exe);
        let active = compute_startup_status(Some(&cmd), None, None, exe);
        assert_eq!(
            should_apply_default_startup(None, Some("1"), &active),
            DefaultStartupAction::SyncPreferenceOnly(true)
        );

        // Another install owns Run -> do not clobber
        let other = compute_startup_status(
            Some(r#""C:\Other\Pastracker.exe" --background"#),
            None,
            None,
            exe,
        );
        assert_eq!(
            should_apply_default_startup(None, None, &other),
            DefaultStartupAction::Skip
        );

        // Windows Task Manager disabled it -> respect user choice
        let win_disabled = compute_startup_status(Some(&cmd), Some(&[0x03]), None, exe);
        assert_eq!(
            should_apply_default_startup(None, None, &win_disabled),
            DefaultStartupAction::SyncPreferenceOnly(false)
        );

        // Existing Task Scheduler task -> keep it and sync preference
        let task = LogonTaskInfo {
            exe_path: exe.to_string_lossy().to_string(),
            highest_available: true,
        };
        let via_task = compute_startup_status(None, None, Some(&task), exe);
        assert_eq!(
            should_apply_default_startup(None, None, &via_task),
            DefaultStartupAction::SyncPreferenceOnly(true)
        );
    }
}
