//! A tray attached to the collector HWND. No separate tray thread or UI runtime.
use std::fs::File;
use std::io;
use std::path::Path;
use std::ptr::{null, null_mut};
use std::sync::mpsc::Sender;
use std::time::Duration;

use windows_sys::Win32::Foundation::{HWND, POINT};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::Shell::*;
use windows_sys::Win32::UI::WindowsAndMessaging::*;
use windows_sys::w;

use crate::win_events::CollectorCommand;

pub const CLASS: *const u16 = w!("PastrackerWinCollectorClass");
pub const OPEN: u32 = WM_APP + 1;
pub const CALLBACK: u32 = WM_APP + 2;
pub const SETTINGS_CHANGED: u32 = WM_APP + 3;

/// Hold this file for the entire lifetime of the worker, including the final flush.
/// Acquire it *before* opening SQLite or attempting crash recovery.
pub fn claim(db: &Path, title: &[u16], background: bool) -> io::Result<Option<File>> {
    let file = File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(db.with_extension("resident.lock"))?;
    match file.try_lock() {
        Ok(()) => return Ok(Some(file)),
        Err(std::fs::TryLockError::Error(e)) => return Err(e),
        Err(std::fs::TryLockError::WouldBlock) if background => return Ok(None),
        Err(std::fs::TryLockError::WouldBlock) => {}
    }
    // Only concurrent launches need to wait for the first instance's HWND.
    for _ in 0..80 {
        unsafe {
            let hwnd = FindWindowW(CLASS, title.as_ptr());
            if !hwnd.is_null() {
                let mut pid = 0;
                GetWindowThreadProcessId(hwnd, &mut pid);
                AllowSetForegroundWindow(pid);
                if PostMessageW(hwnd, OPEN, 0, 0) != 0 {
                    return Ok(None);
                }
                return Err(io::Error::last_os_error());
            }
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    Err(io::Error::new(
        io::ErrorKind::TimedOut,
        "Pastracker is starting or shutting down",
    ))
}

pub fn icon(hwnd: HWND, add: bool) {
    unsafe {
        let mut data: NOTIFYICONDATAW = std::mem::zeroed();
        data.cbSize = std::mem::size_of_val(&data) as u32;
        data.hWnd = hwnd;
        data.uID = 1;
        if add {
            data.uFlags = NIF_ICON | NIF_MESSAGE | NIF_TIP;
            data.uCallbackMessage = CALLBACK;
            data.hIcon = LoadIconW(GetModuleHandleW(null()), IDI_APPLICATION);
            if data.hIcon.is_null() {
                data.hIcon = LoadIconW(null_mut(), IDI_APPLICATION);
            }
            let mut tip = [0; 128];
            for (dest, c) in tip
                .iter_mut()
                .zip("Pastracker — 省リソース行動ログ記録".encode_utf16())
            {
                *dest = c;
            }
            data.szTip = tip;
            Shell_NotifyIconW(NIM_ADD, &data);
        } else {
            Shell_NotifyIconW(NIM_DELETE, &data);
        }
    }
}

pub fn click(hwnd: HWND, event: u32, tx: &Sender<CollectorCommand>) {
    unsafe {
        if event == WM_LBUTTONUP || event == NIN_SELECT {
            PostMessageW(hwnd, OPEN, 0, 0);
            return;
        }
        if event != WM_RBUTTONUP && event != WM_CONTEXTMENU {
            return;
        }
        let menu = CreatePopupMenu();
        if menu.is_null() {
            return;
        }
        AppendMenuW(menu, MF_STRING, 1, w!("Pastracker を開く"));
        AppendMenuW(menu, MF_SEPARATOR, 0, null());
        AppendMenuW(menu, MF_STRING, 15, w!("15分間 一時停止"));
        AppendMenuW(menu, MF_STRING, 60, w!("1時間 一時停止（自動再開）"));
        AppendMenuW(menu, MF_STRING, 180, w!("3時間 一時停止"));
        AppendMenuW(menu, MF_STRING, 2, w!("記録を再開"));
        AppendMenuW(menu, MF_SEPARATOR, 0, null());
        AppendMenuW(menu, MF_STRING, 3, w!("Pastracker を終了"));
        let mut point = POINT { x: 0, y: 0 };
        GetCursorPos(&mut point);
        SetForegroundWindow(hwnd);
        let selection = TrackPopupMenu(
            menu,
            TPM_RETURNCMD | TPM_RIGHTBUTTON,
            point.x,
            point.y,
            0,
            hwnd,
            null(),
        );
        DestroyMenu(menu);
        PostMessageW(hwnd, WM_NULL, 0, 0);
        match selection {
            1 => {
                PostMessageW(hwnd, OPEN, 0, 0);
            }
            2 => {
                let _ = tx.send(CollectorCommand::Resume);
            }
            3 => PostQuitMessage(0),
            minutes @ (15 | 60 | 180) => {
                let _ = tx.send(CollectorCommand::Pause(i64::from(minutes) * 60_000));
            }
            _ => {}
        }
    }
}
