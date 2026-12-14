use windows::{
    ApplicationModel::AppInfo,
    Win32::{
        Foundation::{RPC_E_CHANGED_MODE, SIZE},
        Graphics::Gdi::{DeleteObject, HBITMAP},
        Storage::EnhancedStorage::{PKEY_AppUserModel_ID, PKEY_Link_TargetParsingPath},
        System::Com::{COINIT_APARTMENTTHREADED, CoInitializeEx, CoTaskMemFree, CoUninitialize},
        UI::Shell::{
            BHID_EnumItems, FOLDERID_AppsFolder, IEnumShellItems, IShellItem, IShellItem2,
            IShellItemImageFactory, KF_FLAG_DEFAULT, SHCreateItemFromParsingName,
            SHGetKnownFolderItem, SIGDN_NORMALDISPLAY, SIGDN_PARENTRELATIVEPARSING,
            SIIGBF_BIGGERSIZEOK, SIIGBF_ICONONLY,
        },
    },
    core::{HSTRING, Interface, PWSTR},
};

use super::{InstalledApps, RegisteredApp};
use crate::app_resolver::normalize_win32_exe_path;

struct Apartment(bool);

impl Apartment {
    fn enter() -> Option<Self> {
        let result = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
        // Tauri may already have initialized the worker in MTA mode.
        (result.is_ok() || result == RPC_E_CHANGED_MODE).then_some(Self(result.is_ok()))
    }
}

impl Drop for Apartment {
    fn drop(&mut self) {
        if self.0 {
            unsafe { CoUninitialize() };
        }
    }
}

fn take_string(raw: windows::core::Result<PWSTR>) -> Option<String> {
    let ptr = raw.ok()?;
    if ptr.is_null() {
        return None;
    }
    let value = unsafe { ptr.to_string() }.ok();
    unsafe { CoTaskMemFree(Some(ptr.0.cast())) };
    value.filter(|v| !v.trim().is_empty())
}

pub(super) fn enumerate() -> Option<InstalledApps> {
    let _com = Apartment::enter()?;
    let folder: IShellItem =
        unsafe { SHGetKnownFolderItem(&FOLDERID_AppsFolder, KF_FLAG_DEFAULT, None) }.ok()?;
    let iter: IEnumShellItems = unsafe { folder.BindToHandler(None, &BHID_EnumItems) }.ok()?;
    let mut apps = InstalledApps::default();
    loop {
        let mut items = [None];
        unsafe { iter.Next(&mut items, None) }.ok()?;
        let Some(item) = items[0].take() else { break };
        let Ok(props) = item.cast::<IShellItem2>() else {
            continue;
        };
        let Some(name) = take_string(unsafe { item.GetDisplayName(SIGDN_NORMALDISPLAY) }) else {
            continue;
        };
        let Some(id) = take_string(unsafe { props.GetString(&PKEY_AppUserModel_ID) })
            .or_else(|| take_string(unsafe { item.GetDisplayName(SIGDN_PARENTRELATIVEPARSING) }))
        else {
            continue;
        };
        let target_key = take_string(unsafe { props.GetString(&PKEY_Link_TargetParsingPath) })
            .filter(|s| {
                let bytes = s.as_bytes();
                bytes.len() > 3
                    && bytes[0].is_ascii_alphabetic()
                    && &bytes[1..3] == b":\\"
                    && s.to_ascii_lowercase().ends_with(".exe")
            })
            .map(|path| normalize_win32_exe_path(&path));
        apps.insert(RegisteredApp {
            name,
            id,
            target_key,
        });
    }
    Some(apps)
}

/// AppListEntry="none" hides an app from enumeration, but its per-user
/// package registration can still identify the exact app within the family.
pub(super) fn packaged_app(requested: &str) -> Option<RegisteredApp> {
    let _com = Apartment::enter()?;
    let info = AppInfo::GetFromAppUserModelId(&HSTRING::from(requested)).ok()?;
    let id = info.AppUserModelId().ok()?.to_string();
    if !id.eq_ignore_ascii_case(requested) {
        return None;
    }
    // Prefer the localized Shell label. WinRT may return the default language.
    let path = HSTRING::from(format!("shell:AppsFolder\\{id}"));
    let item: Option<IShellItem> = unsafe { SHCreateItemFromParsingName(&path, None) }.ok();
    let usable = |name: &String| {
        let name = name.trim();
        !name.is_empty()
            && !name.eq_ignore_ascii_case(&id)
            && !name.to_ascii_lowercase().starts_with("ms-resource:")
    };
    let name = item
        .and_then(|item| take_string(unsafe { item.GetDisplayName(SIGDN_NORMALDISPLAY) }))
        .filter(usable)
        .or_else(|| {
            info.DisplayInfo()
                .ok()?
                .DisplayName()
                .ok()
                .map(|s| s.to_string())
                .filter(usable)
        })
        // A valid registration may still provide an icon without a label.
        .unwrap_or_default();
    Some(RegisteredApp {
        name,
        id,
        target_key: None,
    })
}

struct Bitmap(HBITMAP);
impl Drop for Bitmap {
    fn drop(&mut self) {
        let _ = unsafe { DeleteObject(self.0.into()) };
    }
}

impl RegisteredApp {
    /// Request icons only. Only a local Shell or package registration can supply the
    /// parsing name. Never pass a raw UI or synced identifier to the Shell.
    pub fn with_icon_bitmap<T>(
        &self,
        read: impl FnOnce(windows_sys::Win32::Graphics::Gdi::HBITMAP) -> Option<T>,
    ) -> Option<T> {
        let _com = Apartment::enter()?;
        let path = HSTRING::from(format!("shell:AppsFolder\\{}", self.id));
        let factory: IShellItemImageFactory =
            unsafe { SHCreateItemFromParsingName(&path, None) }.ok()?;
        let bitmap = Bitmap(
            unsafe {
                factory.GetImage(
                    SIZE { cx: 64, cy: 64 },
                    SIIGBF_ICONONLY | SIIGBF_BIGGERSIZEOK,
                )
            }
            .ok()?,
        );
        read(bitmap.0.0)
    }
}
