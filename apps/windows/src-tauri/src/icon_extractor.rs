use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use pastracker_core::LocalStore;
use pastracker_win_collector::installed_apps::{self, InstalledApps, RegisteredApp};
use sha2::{Digest, Sha256};

const ICON_TTL: Duration = Duration::from_secs(24 * 60 * 60);

#[derive(PartialEq)]
enum IconRequest {
    UseCache,
    Refresh,
}

/// Local registration, executable, and synced remote icons cached by actual image source.
/// A previous executable-only cache entry must never mask a better source.
pub struct IconCache {
    cache_dir: PathBuf,
    db_path: Option<PathBuf>,
    mem: Mutex<HashMap<String, (Instant, String)>>,
}

impl IconCache {
    pub fn new(data_dir: &Path, db_path: Option<PathBuf>) -> Self {
        let cache_dir = data_dir.join("icon-cache");
        let _ = fs::create_dir_all(&cache_dir);
        Self {
            cache_dir,
            db_path,
            mem: Mutex::new(HashMap::with_capacity(64)),
        }
    }

    pub fn resolve_batch(&self, keys: &[String]) -> HashMap<String, String> {
        let bounded: Vec<&String> = keys.iter().take(120).collect();
        let has_windows_keys = bounded.iter().any(|k| k.starts_with("windows:"));
        let apps = has_windows_keys.then(installed_apps::load);
        let mut out = HashMap::new();
        let mut synced_candidates = Vec::new();

        for key in bounded {
            if out.contains_key(key) {
                continue;
            }
            if let Some(ref installed) = apps
                && let Some(url) = self.resolve_one(key, installed, IconRequest::UseCache)
            {
                out.insert(key.clone(), url);
                continue;
            }
            if key.starts_with("android:") {
                synced_candidates.push(key.clone());
            }
        }

        if !synced_candidates.is_empty() {
            self.resolve_synced_batch(&synced_candidates, &mut out);
        }
        out
    }

    pub fn refresh(&self, key: &str) -> Option<String> {
        if key.starts_with("android:") {
            let mut out = HashMap::new();
            self.resolve_synced_batch(&[key.to_owned()], &mut out);
            return out.remove(key);
        }
        // Reuse the current registration. Only the image needs to be fetched again.
        let apps = installed_apps::cached().unwrap_or_else(installed_apps::load);
        self.resolve_one(key, &apps, IconRequest::Refresh)
    }

    fn resolve_synced_batch(&self, keys: &[String], out: &mut HashMap<String, String>) {
        let Some(ref db_path) = self.db_path else {
            return;
        };
        let Ok(store) = LocalStore::open(db_path) else {
            return;
        };
        let Ok(rows) = store.load_app_icons(keys) else {
            return;
        };
        for (key, (icon_hash, png_bytes)) in rows {
            let cache_key = short_key_hash(&format!("synced:v1:{key}:{icon_hash}"));
            if let Ok(guard) = self.mem.lock()
                && let Some((added, url)) = guard.get(&cache_key)
                && added.elapsed() < ICON_TTL
            {
                out.insert(key, url.clone());
                continue;
            }
            let url = encode_png_data_url(&png_bytes);
            if let Ok(mut guard) = self.mem.lock() {
                if guard.len() >= 512
                    && !guard.contains_key(&cache_key)
                    && let Some(victim) = guard.keys().next().cloned()
                {
                    guard.remove(&victim);
                }
                guard.insert(cache_key, (Instant::now(), url.clone()));
            }
            out.insert(key, url);
        }
    }

    fn resolve_one(&self, key: &str, apps: &InstalledApps, request: IconRequest) -> Option<String> {
        let registration = apps.lookup(key);
        let source = match &registration {
            Some(app) => format!("shell:v4:{}:{:?}", app.shell_id(), app.target_key),
            None if key.starts_with("windows:exe:") => format!("exe:v3:{key}"),
            None => return None,
        };
        let hash = short_key_hash(&source);
        if request == IconRequest::UseCache
            && let Ok(guard) = self.mem.lock()
            && let Some((added, url)) = guard.get(&hash)
            && added.elapsed() < ICON_TTL
        {
            return Some(url.clone());
        }
        let cache_file = self.cache_dir.join(format!("{hash}.png"));
        let bytes = if request == IconRequest::UseCache
            && let Some(png) = read_cached_png(&cache_file)
        {
            png
        } else {
            let png = match &registration {
                Some(app) => extract_registered_icon(app).or_else(|| {
                    let target = expand_normalized_exe_path(app.target_key.as_deref()?)?;
                    extract_exe_icon_png(&target)
                }),
                None => extract_exe_icon_png(&expand_normalized_exe_path(key)?),
            }?;
            if request == IconRequest::Refresh {
                replace_cached_png(&cache_file, &png).ok()?;
            } else {
                let _ = fs::write(&cache_file, &png);
            }
            png
        };
        let url = encode_png_data_url(&bytes);
        if let Ok(mut guard) = self.mem.lock() {
            if guard.len() >= 512
                && !guard.contains_key(&hash)
                && let Some(victim) = guard.keys().next().cloned()
            {
                guard.remove(&victim);
            }
            guard.insert(hash, (Instant::now(), url.clone()));
        }
        Some(url)
    }
}

// Stage manual replacements next to the existing PNG so a failed write leaves it intact.
fn replace_cached_png(path: &Path, png: &[u8]) -> std::io::Result<()> {
    let temp = path.with_extension(pastracker_core::id::new_uuid_v4());
    let result = fs::write(&temp, png).and_then(|_| fs::rename(&temp, path));
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}

fn read_cached_png(path: &Path) -> Option<Vec<u8>> {
    let meta = path.metadata().ok()?;
    if meta.modified().ok()?.elapsed().ok()? >= ICON_TTL || meta.len() > 1024 * 1024 {
        return None;
    }
    let bytes = fs::read(path).ok()?;
    (bytes.starts_with(b"\x89PNG\r\n\x1a\n") && bytes.ends_with(b"IEND\xaeB\x60\x82"))
        .then_some(bytes)
}

#[cfg(windows)]
fn extract_registered_icon(app: &RegisteredApp) -> Option<Vec<u8>> {
    app.with_icon_bitmap(|bitmap| bitmap_to_png(bitmap, std::ptr::null_mut()))
}

#[cfg(not(windows))]
fn extract_registered_icon(_: &RegisteredApp) -> Option<Vec<u8>> {
    None
}

fn short_key_hash(key: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(key.as_bytes());
    let digest = hasher.finalize();
    hex::encode(&digest[..10])
}

fn encode_png_data_url(png_bytes: &[u8]) -> String {
    let mut out = String::with_capacity(22 + (png_bytes.len() * 4) / 3 + 4);
    out.push_str("data:image/png;base64,");
    BASE64_STANDARD.encode_string(png_bytes, &mut out);
    out
}

/// Expand a Pastracker normalized `windows:exe:...` key back to an existing local `.exe` file.
pub fn expand_normalized_exe_path(app_key: &str) -> Option<PathBuf> {
    let raw = app_key.strip_prefix("windows:exe:")?.trim();
    if !raw.ends_with(".exe") || raw.contains("..") || raw.contains(['\\', '\0']) {
        return None;
    }

    let replacements = [
        ("<localappdata>", "LOCALAPPDATA"),
        ("<appdata>", "APPDATA"),
        ("<pf86>", "ProgramFiles(x86)"),
        ("<pf>", "ProgramFiles"),
        ("<windir>", "SystemRoot"),
    ];

    let mut expanded = raw.to_string();
    for (tag, env_var) in replacements {
        if let Some(rest) = expanded.strip_prefix(tag).filter(|s| s.starts_with('/')) {
            let base = std::env::var(env_var).ok()?;
            expanded = format!("{base}{rest}");
            break;
        }
    }

    // Never resolve UNC paths, device names, relative paths or alternate streams
    // supplied by a synced key. Normalized Win32 paths start at a drive root.
    let bytes = expanded.as_bytes();
    if bytes.len() < 4
        || !bytes[0].is_ascii_alphabetic()
        || bytes[1] != b':'
        || !matches!(bytes[2], b'/' | b'\\')
        || expanded[2..].contains(':')
    {
        return None;
    }
    let candidate = PathBuf::from(expanded.replace('/', "\\"));
    if candidate.is_file() {
        return Some(candidate);
    }

    // Handle Squirrel apps where `/app-1.2.3/` was collapsed to `/app/` during normalization
    resolve_squirrel_collapsed_path(&candidate)
}

fn resolve_squirrel_collapsed_path(path: &Path) -> Option<PathBuf> {
    let exe_name = path.file_name()?;
    let parent = path.parent()?;
    if !parent
        .file_name()
        .and_then(|s| s.to_str())
        .is_some_and(|n| n.eq_ignore_ascii_case("app"))
    {
        return None;
    }
    let grand = parent.parent()?;
    let entries = fs::read_dir(grand).ok()?;
    let mut best: Option<PathBuf> = None;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if name_str.to_ascii_lowercase().starts_with("app-") {
            let trial = entry.path().join(exe_name);
            if trial.is_file() {
                // Lexicographically higher version folder usually wins
                if best.as_ref().is_none_or(|b| trial > *b) {
                    best = Some(trial);
                }
            }
        }
    }
    best
}

#[cfg(windows)]
fn extract_exe_icon_png(path: &Path) -> Option<Vec<u8>> {
    use std::ffi::OsStr;
    use std::mem::size_of;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::null_mut;

    use windows_sys::Win32::Graphics::Gdi::DeleteObject;
    use windows_sys::Win32::UI::Shell::{
        ExtractIconExW, SHFILEINFOW, SHGFI_ICON, SHGFI_LARGEICON, SHGetFileInfoW,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{DestroyIcon, GetIconInfo, HICON, ICONINFO};

    let wide: Vec<u16> = OsStr::new(path).encode_wide().chain(Some(0)).collect();

    let mut hicon: HICON = null_mut();
    unsafe {
        let mut sfi: SHFILEINFOW = std::mem::zeroed();
        let ok = SHGetFileInfoW(
            wide.as_ptr(),
            0,
            &mut sfi,
            size_of::<SHFILEINFOW>() as u32,
            SHGFI_ICON | SHGFI_LARGEICON,
        );
        if ok != 0 && !sfi.hIcon.is_null() {
            hicon = sfi.hIcon;
        } else {
            let mut large: HICON = null_mut();
            let count = ExtractIconExW(wide.as_ptr(), 0, &mut large, null_mut(), 1);
            if count > 0 && !large.is_null() {
                hicon = large;
            }
        }
    }

    if hicon.is_null() {
        return None;
    }

    let mut info: ICONINFO = unsafe { std::mem::zeroed() };
    let ok = unsafe { GetIconInfo(hicon, &mut info) };
    unsafe {
        DestroyIcon(hicon);
    }
    if ok == 0 {
        return None;
    }
    let result = bitmap_to_png(info.hbmColor, info.hbmMask);
    unsafe {
        if !info.hbmColor.is_null() {
            DeleteObject(info.hbmColor);
        }
        if !info.hbmMask.is_null() {
            DeleteObject(info.hbmMask);
        }
    }
    result
}

#[cfg(windows)]
fn bitmap_to_png(
    color: windows_sys::Win32::Graphics::Gdi::HBITMAP,
    mask_bitmap: windows_sys::Win32::Graphics::Gdi::HBITMAP,
) -> Option<Vec<u8>> {
    use std::mem::size_of;
    use std::ptr::null_mut;
    use windows_sys::Win32::Graphics::Gdi::{
        BI_RGB, BITMAP, BITMAPINFO, BITMAPINFOHEADER, CreateCompatibleDC, DIB_RGB_COLORS, DeleteDC,
        GetDIBits, GetObjectW,
    };
    if color.is_null() {
        return None;
    }
    let mut bmp: BITMAP = unsafe { std::mem::zeroed() };
    if unsafe {
        GetObjectW(
            color as _,
            size_of::<BITMAP>() as i32,
            (&mut bmp as *mut BITMAP) as _,
        )
    } == 0
    {
        return None;
    }

    let width = bmp.bmWidth;
    let height = bmp.bmHeight.abs();
    if !(1..=256).contains(&width) || !(1..=256).contains(&height) {
        return None;
    }

    let hdc = unsafe { CreateCompatibleDC(null_mut()) };
    if hdc.is_null() {
        return None;
    }

    let pixel_count = (width as usize) * (height as usize);
    let mut bgra = vec![0u8; pixel_count * 4];
    let mut bmi = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width,
            biHeight: -height, // top-down DIB
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB,
            biSizeImage: 0,
            biXPelsPerMeter: 0,
            biYPelsPerMeter: 0,
            biClrUsed: 0,
            biClrImportant: 0,
        },
        bmiColors: [unsafe { std::mem::zeroed() }],
    };

    let scanlines = unsafe {
        GetDIBits(
            hdc,
            color,
            0,
            height as u32,
            bgra.as_mut_ptr() as _,
            &mut bmi,
            DIB_RGB_COLORS,
        )
    };
    if scanlines != height as i32 {
        unsafe {
            DeleteDC(hdc);
        }
        return None;
    }

    // Legacy icons without an alpha channel leave every alpha byte == 0;
    // derive alpha from the icon's monochrome mask bitmap in that case.
    let has_alpha = bgra.chunks_exact(4).any(|px| px[3] != 0);
    if !has_alpha && !mask_bitmap.is_null() {
        let mut mask = vec![0u8; pixel_count * 4];
        let mut mask_bmi = bmi;
        let mask_lines = unsafe {
            GetDIBits(
                hdc,
                mask_bitmap,
                0,
                height as u32,
                mask.as_mut_ptr() as _,
                &mut mask_bmi,
                DIB_RGB_COLORS,
            )
        };
        if mask_lines != 0 {
            for (px, mpx) in bgra.chunks_exact_mut(4).zip(mask.chunks_exact(4)) {
                px[3] = if mpx[0] == 0 && mpx[1] == 0 && mpx[2] == 0 {
                    255
                } else {
                    0
                };
            }
        } else {
            for px in bgra.chunks_exact_mut(4) {
                px[3] = 255;
            }
        }
    }

    unsafe {
        DeleteDC(hdc);
    }

    if !bgra.chunks_exact(4).any(|px| px[3] != 0) {
        return None;
    }
    // Convert BGRA -> RGBA
    for px in bgra.chunks_exact_mut(4) {
        px.swap(0, 2);
        // Shell image factories return premultiplied BGRA. PNG stores straight alpha.
        let a = u32::from(px[3]);
        if mask_bitmap.is_null() && a > 0 && a < 255 {
            for c in &mut px[..3] {
                *c = ((u32::from(*c) * 255 + a / 2) / a).min(255) as u8;
            }
        }
    }

    ensure_icon_contrast(&mut bgra);
    // Encode PNG in memory
    let mut png_buf = Vec::with_capacity(2048);
    {
        let mut encoder = png::Encoder::new(&mut png_buf, width as u32, height as u32);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header().ok()?;
        writer.write_image_data(&bgra).ok()?;
    }

    Some(png_buf)
}

/// Some Shell icons consist entirely of white or black strokes on transparent
/// pixels. Give only such glyphs a contrasting backing in both UI themes.
#[cfg(any(windows, test))]
fn ensure_icon_contrast(rgba: &mut [u8]) {
    let mut low = 255;
    let mut high = 0;
    let mut transparent = false;
    let mut grayscale = true;
    for px in rgba.chunks_exact(4) {
        if px[3] < 32 {
            transparent = true;
            continue;
        }
        let min = px[0].min(px[1]).min(px[2]);
        let max = px[0].max(px[1]).max(px[2]);
        low = low.min(min);
        high = high.max(max);
        // Allow small rounding differences after converting premultiplied alpha.
        grayscale &= max - min <= 4;
    }
    if !transparent || high < low {
        return;
    }
    // Resampling a monochrome glyph can leave a gray fringe around white strokes.
    let backdrop: [u8; 3] = if low >= 208 || (grayscale && low >= 144 && high >= 240) {
        [31, 35, 42]
    } else if high <= 48 {
        [242, 244, 248]
    } else {
        return;
    };
    for px in rgba.chunks_exact_mut(4) {
        let alpha = u32::from(px[3]);
        for (c, bg) in px[..3].iter_mut().zip(backdrop) {
            *c = ((u32::from(*c) * alpha + u32::from(bg) * (255 - alpha) + 127) / 255) as u8;
        }
        px[3] = 255;
    }
}

#[cfg(not(windows))]
fn extract_exe_icon_png(_path: &Path) -> Option<Vec<u8>> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn transparent_monochrome_icons_stay_visible_and_color_icons_are_preserved() {
        for color in [0, 255] {
            let mut image = [color, color, color, 255, 0, 0, 0, 0];
            ensure_icon_contrast(&mut image);
            assert_eq!(image[0], color);
            assert!(image[4].abs_diff(color) > 160);
            assert_eq!(image[7], 255);
        }
        let mut colored = [1, 70, 250, 255, 0, 0, 0, 0];
        let original = colored;
        ensure_icon_contrast(&mut colored);
        assert_eq!(colored, original);
        let mut white = [248, 251, 251, 139, 154, 154, 154, 225, 0, 0, 0, 0];
        ensure_icon_contrast(&mut white);
        assert_eq!(&white[8..], &[31, 35, 42, 255]);
        let mut pastel = [154, 190, 255, 225, 0, 0, 0, 0];
        let original = pastel;
        ensure_icon_contrast(&mut pastel);
        assert_eq!(pastel, original);
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "requires a local installation and explicit test keys"]
    fn probe_local_registrations() {
        use pastracker_core::{IngestRecord, LocalStore};
        use pastracker_win_collector::app_resolver::query_file_description;
        let apps = installed_apps::load();
        let dir = PathBuf::from(std::env::var_os("PASTRACKER_TEST_ICON_DIR").unwrap());
        let cache = IconCache::new(&dir, None);
        let store = LocalStore::open_in_memory().unwrap();
        for (i, key) in std::env::var("PASTRACKER_TEST_ICON_KEYS")
            .unwrap()
            .split('|')
            .enumerate()
        {
            let app = apps.lookup(key).expect("registration");
            let old_name =
                expand_normalized_exe_path(key).and_then(|p| query_file_description(p.to_str()?));
            store
                .enqueue_and_cache(
                    "pc",
                    "windows",
                    None,
                    &IngestRecord::AppSession {
                        record_id: format!("record-{i}"),
                        app_key: key.into(),
                        app_name: old_name.clone(),
                        browser_family: None,
                        window_title: None,
                        start_at: i as i64 * 100,
                        end_at: i as i64 * 100 + 90,
                        quality: 0,
                        is_continued: 0,
                    },
                )
                .unwrap();
            store
                .repair_windows_registrations("pc", 10_000, |k| apps.lookup(k).map(|r| r.name))
                .unwrap();
            let resolved = store
                .load_app_names()
                .unwrap()
                .resolve(key, old_name.as_deref(), None);
            assert_eq!(resolved, app.name);
            let shell_image = extract_registered_icon(&app).expect("missing Shell image");
            // Warm the cache first, including any old PNG in the test directory.
            assert!(cache.resolve_batch(&[key.to_owned()]).contains_key(key));
            let refreshed = cache.refresh(key).expect("manual refresh");
            assert_eq!(refreshed, encode_png_data_url(&shell_image));
            let mut batch = cache.resolve_batch(&[key.to_owned()]);
            let url = batch.remove(key).expect("missing icon");
            let png = BASE64_STANDARD
                .decode(url.strip_prefix("data:image/png;base64,").unwrap())
                .unwrap();
            assert!(png.starts_with(b"\x89PNG\r\n\x1a\n"));
            assert_eq!(
                png, shell_image,
                "the cached image must match the registration"
            );
            println!("{i} resolved {resolved}, {} bytes", png.len());
            fs::write(dir.join(format!("probe-{i}.png")), png).unwrap();
        }
    }

    #[cfg(windows)]
    #[test]
    fn refresh_replaces_only_the_selected_icon_and_keeps_last_good_on_failure() {
        use std::os::windows::fs::OpenOptionsExt;

        let dir = std::env::temp_dir().join(pastracker_core::id::new_uuid_v4());
        let cache = IconCache::new(&dir, None);
        let apps = InstalledApps::default();
        let key = "windows:exe:<windir>/explorer.exe";
        let missing = "windows:exe:<windir>/pastracker-missing-icon-test.exe";
        let old = include_bytes!("../icons/icon.png");
        let read = |k: &str| cache.resolve_one(k, &apps, IconRequest::UseCache).unwrap();
        let refresh = |k: &str| cache.resolve_one(k, &apps, IconRequest::Refresh);
        let file = |k: &str| {
            let hash = short_key_hash(&format!("exe:v3:{k}"));
            cache.cache_dir.join(format!("{hash}.png"))
        };
        for k in [key, missing] {
            fs::write(file(k), old).unwrap();
            assert_eq!(read(k), encode_png_data_url(old));
        }

        let locked = fs::File::options()
            .read(true)
            .share_mode(0)
            .open(file(key))
            .unwrap();
        assert!(refresh(key).is_none());
        drop(locked);
        assert_eq!(fs::read(file(key)).unwrap(), old);
        assert_eq!(read(key), encode_png_data_url(old));

        let fresh = refresh(key).unwrap();
        assert_ne!(fresh, encode_png_data_url(old));
        assert_eq!(fresh, encode_png_data_url(&fs::read(file(key)).unwrap()));
        assert_eq!(read(key), fresh);
        assert!(refresh(missing).is_none());
        assert_eq!(fs::read(file(missing)).unwrap(), old);
        assert_eq!(read(missing), encode_png_data_url(old));
        assert_eq!(fs::read_dir(&cache.cache_dir).unwrap().count(), 2);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn invalid_aumids_never_reach_shell_or_enter_the_cache() {
        let cache = IconCache {
            cache_dir: PathBuf::new(),
            db_path: None,
            mem: Mutex::default(),
        };
        let empty = InstalledApps::default();
        for key in [
            "windows:aumid:..\\other.exe",
            "windows:aumid:unknown",
            "windows:aumid:\\\\server\\file",
            "android:foo",
        ] {
            for request in [IconRequest::UseCache, IconRequest::Refresh] {
                assert!(cache.resolve_one(key, &empty, request).is_none());
            }
        }
        assert!(cache.mem.lock().unwrap().is_empty());
    }

    #[test]
    fn expands_windir_and_extracts_valid_png_on_windows() {
        let key = "windows:exe:<windir>/explorer.exe";
        let resolved = expand_normalized_exe_path(key);
        #[cfg(windows)]
        {
            let path = resolved.expect("explorer.exe should resolve via <windir>");
            let png = extract_exe_icon_png(&path).expect("explorer.exe should yield PNG icon");
            assert!(png.len() > 64);
            assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");
        }
        #[cfg(not(windows))]
        let _ = resolved;
    }

    #[test]
    fn rejects_path_traversal_keys() {
        assert!(expand_normalized_exe_path("windows:exe:<windir>/../explorer.exe").is_none());
        assert!(expand_normalized_exe_path("android:com.slack").is_none());
        assert!(expand_normalized_exe_path("windows:exe://server/share/a.exe").is_none());
        assert!(expand_normalized_exe_path("windows:exe:<pf86>/file.dll").is_none());
    }

    #[test]
    fn synced_android_icons_resolve_from_db_and_reflect_updates() {
        let dir = std::env::temp_dir().join(pastracker_core::id::new_uuid_v4());
        fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("pastracker.db");
        let store = LocalStore::open(&db_path).unwrap();
        let cache = IconCache::new(&dir, Some(db_path.clone()));
        let key = "android:jp.ne.paypay.android.app";

        assert!(cache.resolve_batch(&[key.to_string()]).is_empty());

        let make_png = |fill: u8| -> Vec<u8> {
            let mut buf = Vec::new();
            buf.extend_from_slice(b"\x89PNG\r\n\x1a\n");
            buf.extend_from_slice(&[fill; 48]);
            buf.extend_from_slice(b"IEND\xaeB\x60\x82");
            buf
        };
        let png_v1 = make_png(0x11);
        let png_v2 = make_png(0x99);
        let mut map = HashMap::new();
        map.insert(key.to_string(), png_v1.clone());
        store.remember_android_icons(&map, 1_765_500_000_000).unwrap();

        let batch1 = cache.resolve_batch(&[key.to_string()]);
        assert_eq!(
            batch1.get(key).map(String::as_str),
            Some(encode_png_data_url(&png_v1).as_str())
        );

        map.insert(key.to_string(), png_v2.clone());
        store.remember_android_icons(&map, 1_765_500_100_000).unwrap();
        let batch2 = cache.resolve_batch(&[key.to_string()]);
        assert_eq!(
            batch2.get(key).map(String::as_str),
            Some(encode_png_data_url(&png_v2).as_str())
        );

        drop(store);
        let _ = fs::remove_dir_all(dir);
    }

    #[cfg(windows)]
    #[test]
    fn windows_description_repair_uses_local_files_and_keeps_canonical_labels() {
        use pastracker_core::LocalStore;
        use pastracker_win_collector::app_resolver::query_file_description;
        let store = LocalStore::open_in_memory().unwrap();
        for (key, expected) in [
            (
                "windows:exe:<windir>/system32/mstsc.exe",
                "リモート デスクトップ接続",
            ),
            (
                "windows:exe:<pf86>/microsoft/edge/application/msedge.exe",
                "Microsoft Edge",
            ),
        ] {
            // Windows editions without RDP / Edge must still get the preset.
            if let Some(path) = expand_normalized_exe_path(key) {
                let name = query_file_description(path.to_str().unwrap()).unwrap();
                store
                    .remember_local_app_name(key, "windows", &name, 100)
                    .unwrap();
            }
            assert_eq!(
                store.load_app_names().unwrap().resolve(key, None, None),
                expected
            );
        }
    }
}
