use pastracker_core::presets::detect_browser_family;
use std::collections::HashMap;

#[derive(Debug, Clone)]
pub struct ResolvedApp {
    pub app_key: String,
    pub app_name: Option<String>,
    pub browser_family: Option<String>,
    pub is_browser: bool,
}

/// Normalize a Windows executable full path into a collision-proof, username-free app_key:
///   C:\Users\Alice\AppData\Local\Programs\Microsoft VS Code\Code.exe
///   -> windows:exe:<localappdata>/programs/microsoft vs code/code.exe
/// Also collapses Squirrel versioned directories (\app-1.2.3\ -> \app\).
pub fn normalize_win32_exe_path(raw_path: &str) -> String {
    let mut norm = raw_path.replace('\\', "/").to_ascii_lowercase();

    let env_replacements = [
        ("LOCALAPPDATA", "<localappdata>"),
        ("APPDATA", "<appdata>"),
        ("ProgramFiles(x86)", "<pf86>"),
        ("ProgramFiles", "<pf>"),
        ("SystemRoot", "<windir>"),
    ];
    for (env_var, tag) in env_replacements {
        if let Ok(val) = std::env::var(env_var) {
            let prefix = val.replace('\\', "/").to_ascii_lowercase();
            if !prefix.is_empty() && norm.starts_with(&prefix) {
                norm = format!("{tag}{}", &norm[prefix.len()..]);
                break;
            }
        }
    }

    // Collapse Squirrel version segments: /app-1.2.3/ -> /app/
    let segs: Vec<String> = norm
        .split('/')
        .map(|seg| {
            if let Some(rest) = seg.strip_prefix("app-")
                && !rest.is_empty()
                && rest.chars().all(|c| c.is_ascii_digit() || c == '.')
            {
                return "app".to_string();
            }
            seg.to_string()
        })
        .collect();

    format!("windows:exe:{}", segs.join("/"))
}

pub struct AppResolverCache {
    by_pid_time: HashMap<(u32, u64), (ResolvedApp, u64)>,
    access: u64,
    max_entries: usize,
}

impl AppResolverCache {
    pub fn new(max_entries: usize) -> Self {
        Self {
            by_pid_time: HashMap::with_capacity(64),
            access: 0,
            max_entries,
        }
    }

    fn lookup(&mut self, key: (u32, u64)) -> Option<ResolvedApp> {
        let (app, used) = self.by_pid_time.get_mut(&key)?;
        self.access += 1;
        *used = self.access;
        Some(app.clone())
    }

    fn remember(&mut self, key: (u32, u64), app: ResolvedApp) {
        // A failed GetProcessTimes cannot disambiguate a recycled PID.
        if key.1 == 0 || self.max_entries == 0 {
            return;
        }
        if self.by_pid_time.len() >= self.max_entries
            && let Some((&old, _)) = self.by_pid_time.iter().min_by_key(|(_, (_, used))| *used)
        {
            self.by_pid_time.remove(&old);
        }
        self.access += 1;
        self.by_pid_time.insert(key, (app, self.access));
    }

    #[cfg(windows)]
    pub fn resolve_hwnd(&mut self, hwnd_val: usize) -> ResolvedApp {
        use windows_sys::Win32::Foundation::HWND;
        use windows_sys::Win32::UI::WindowsAndMessaging::GetWindowThreadProcessId;
        let hwnd = hwnd_val as HWND;
        if hwnd.is_null() {
            return protected_app();
        }

        let mut top_pid: u32 = 0;
        unsafe {
            GetWindowThreadProcessId(hwnd, &mut top_pid);
        }
        if top_pid == 0 {
            return protected_app();
        }

        self.resolve_pid(hwnd, top_pid)
    }

    #[cfg(windows)]
    fn resolve_pid(
        &mut self,
        hwnd: windows_sys::Win32::Foundation::HWND,
        target_pid: u32,
    ) -> ResolvedApp {
        use std::os::windows::io::{FromRawHandle, OwnedHandle};
        use windows_sys::Win32::Foundation::{FILETIME, HANDLE};
        use windows_sys::Win32::Storage::Packaging::Appx::GetApplicationUserModelId;
        use windows_sys::Win32::System::Threading::{
            GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
            QueryFullProcessImageNameW,
        };
        let hproc: HANDLE =
            unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, target_pid) };
        if hproc.is_null() {
            return protected_app();
        }

        let _process = unsafe { OwnedHandle::from_raw_handle(hproc) };
        let creation_key = unsafe {
            let mut create = FILETIME {
                dwLowDateTime: 0,
                dwHighDateTime: 0,
            };
            let mut exit = FILETIME {
                dwLowDateTime: 0,
                dwHighDateTime: 0,
            };
            let mut kernel = FILETIME {
                dwLowDateTime: 0,
                dwHighDateTime: 0,
            };
            let mut user = FILETIME {
                dwLowDateTime: 0,
                dwHighDateTime: 0,
            };
            if GetProcessTimes(hproc, &mut create, &mut exit, &mut kernel, &mut user) != 0 {
                ((create.dwHighDateTime as u64) << 32) | (create.dwLowDateTime as u64)
            } else {
                0
            }
        };

        let key = (target_pid, creation_key);
        if let Some(cached) = self.lookup(key) {
            return cached;
        }

        // Reuse the same handle for the cache miss and only query the path once.
        let mut path_buf = [0u16; 1024];
        let mut path_len = path_buf.len() as u32;
        let path =
            (unsafe { QueryFullProcessImageNameW(hproc, 0, path_buf.as_mut_ptr(), &mut path_len) }
                != 0
                && path_len > 0)
                .then(|| String::from_utf16_lossy(&path_buf[..path_len as usize]));
        let frame_host = !hwnd.is_null()
            && path
                .as_deref()
                .and_then(|p| p.rsplit('\\').next())
                .is_some_and(|name| name.eq_ignore_ascii_case("ApplicationFrameHost.exe"));
        if frame_host && let Some(child) = frame_child_pid(hwnd, target_pid) {
            return self.resolve_pid(std::ptr::null_mut(), child);
        }

        // Try AUMID first for UWP / MSIX packaged apps
        let mut aumid_len: u32 = 256;
        let mut aumid_buf = [0u16; 256];
        let aumid_rc =
            unsafe { GetApplicationUserModelId(hproc, &mut aumid_len, aumid_buf.as_mut_ptr()) };

        let resolved = if aumid_rc == 0 && aumid_len > 1 {
            let aumid = String::from_utf16_lossy(&aumid_buf[..(aumid_len as usize - 1)]);
            let app_key = format!("windows:aumid:{aumid}");
            let bf = detect_browser_family(&app_key).map(|s| s.to_string());
            ResolvedApp {
                app_key,
                app_name: None,
                is_browser: bf.is_some(),
                browser_family: bf,
            }
        } else if let Some(raw_path) = path {
            let app_key = normalize_win32_exe_path(&raw_path);
            let display_name = query_file_description(&raw_path);
            let bf = detect_browser_family(&app_key).map(|s| s.to_string());
            ResolvedApp {
                app_key,
                app_name: display_name,
                is_browser: bf.is_some(),
                browser_family: bf,
            }
        } else {
            protected_app()
        };

        // Different UWP windows can share the same host PID.
        if !frame_host && resolved.app_key != "windows:system:secure_or_protected" {
            self.remember(key, resolved.clone());
        }
        resolved
    }

    #[cfg(not(windows))]
    pub fn resolve_hwnd(&mut self, _hwnd_val: usize) -> ResolvedApp {
        protected_app()
    }
}

pub fn protected_app() -> ResolvedApp {
    ResolvedApp {
        app_key: "windows:system:secure_or_protected".to_string(),
        app_name: Some("System / Protected".to_string()),
        browser_family: None,
        is_browser: false,
    }
}

#[cfg(windows)]
fn frame_child_pid(hwnd: windows_sys::Win32::Foundation::HWND, top_pid: u32) -> Option<u32> {
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::UI::WindowsAndMessaging::{EnumChildWindows, GetWindowThreadProcessId};
    struct ChildSearch {
        parent_pid: u32,
        found_pid: u32,
    }
    unsafe extern "system" fn enum_cb(child: HWND, lparam: isize) -> i32 {
        let st = unsafe { &mut *(lparam as *mut ChildSearch) };
        let mut cpid: u32 = 0;
        unsafe {
            GetWindowThreadProcessId(child, &mut cpid);
        }
        if cpid != 0 && cpid != st.parent_pid {
            st.found_pid = cpid;
            return 0; // stop enumeration
        }
        1
    }
    let mut search = ChildSearch {
        parent_pid: top_pid,
        found_pid: 0,
    };
    unsafe {
        EnumChildWindows(
            hwnd,
            Some(enum_cb),
            (&mut search as *mut ChildSearch) as isize,
        );
    }

    (search.found_pid != 0).then_some(search.found_pid)
}

#[cfg(windows)]
pub fn query_file_description(path: &str) -> Option<String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW,
    };

    let wide: Vec<u16> = OsStr::new(path).encode_wide().chain(Some(0)).collect();
    let mut dummy: u32 = 0;
    let size = unsafe { GetFileVersionInfoSizeW(wide.as_ptr(), &mut dummy) };
    if size == 0 {
        return None;
    }
    let mut data = vec![0u8; size as usize];
    if unsafe { GetFileVersionInfoW(wide.as_ptr(), 0, size, data.as_mut_ptr() as *mut _) } == 0 {
        return None;
    }

    let trans_q: Vec<u16> = OsStr::new("\\VarFileInfo\\Translation")
        .encode_wide()
        .chain(Some(0))
        .collect();
    let mut ptr: *mut core::ffi::c_void = core::ptr::null_mut();
    let mut len: u32 = 0;
    let (lang, cp) = if unsafe {
        VerQueryValueW(
            data.as_ptr() as *const _,
            trans_q.as_ptr(),
            &mut ptr,
            &mut len,
        )
    } != 0
        && len >= 4
        && !ptr.is_null()
    {
        let pair = unsafe { core::slice::from_raw_parts(ptr as *const u16, 2) };
        (pair[0], pair[1])
    } else {
        (0x0409u16, 0x04b0u16)
    };

    for field in ["FileDescription", "ProductName"] {
        let sub = format!("\\StringFileInfo\\{lang:04x}{cp:04x}\\{field}");
        let sub_w: Vec<u16> = OsStr::new(&sub).encode_wide().chain(Some(0)).collect();
        let mut vptr: *mut core::ffi::c_void = core::ptr::null_mut();
        let mut vlen: u32 = 0;
        if unsafe {
            VerQueryValueW(
                data.as_ptr() as *const _,
                sub_w.as_ptr(),
                &mut vptr,
                &mut vlen,
            )
        } != 0
            && vlen > 1
            && !vptr.is_null()
        {
            let slice = unsafe { core::slice::from_raw_parts(vptr as *const u16, vlen as usize) };
            let trimmed = String::from_utf16_lossy(slice)
                .trim_matches('\0')
                .trim()
                .to_string();
            if !trimmed.is_empty() {
                return Some(trimmed);
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_hot_processes_and_checks_pid_reuse() {
        let mut cache = AppResolverCache::new(2);
        cache.remember((42, 1), protected_app());
        cache.remember((43, 2), protected_app());
        assert!(cache.lookup((42, 1)).is_some());
        cache.remember((44, 3), protected_app());
        assert!(cache.lookup((42, 1)).is_some());
        assert!(cache.lookup((43, 2)).is_none());
        assert!(cache.lookup((42, 4)).is_none());
        cache.remember((42, 0), protected_app());
        assert!(cache.lookup((42, 0)).is_none());
    }

    #[test]
    fn collapses_squirrel_version_folders() {
        let k = normalize_win32_exe_path(r"C:\Custom\Slack\app-4.38.125\Slack.exe");
        assert_eq!(k, "windows:exe:c:/custom/slack/app/slack.exe");
    }
}
