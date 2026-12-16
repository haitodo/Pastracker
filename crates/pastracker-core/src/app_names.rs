//! The key identifies an app. Only validated names or a safe, derived label reach the UI.
use std::collections::HashMap;

use crate::presets::{app_preset, browser_family_preset};

const UNKNOWN: &str = "不明なアプリ";

pub fn valid_name<'a>(key: &str, candidate: &'a str) -> Option<&'a str> {
    let name = candidate.trim();
    if name.is_empty()
        || name.eq_ignore_ascii_case(key.trim())
        || name == UNKNOWN
        || name.eq_ignore_ascii_case("unknown")
        || name.chars().any(char::is_control)
        || name.starts_with(['/', '<'])
        || name.contains('\\')
        || name.contains('/') && name.to_ascii_lowercase().ends_with(".exe")
        || name.as_bytes().get(1) == Some(&b':') && name.as_bytes().get(2) == Some(&b'/')
        || ["windows:", "android:", "browser:"].iter().any(|prefix| {
            name.get(..prefix.len())
                .is_some_and(|s| s.eq_ignore_ascii_case(prefix))
        })
        || key
            .strip_prefix("android:")
            .or_else(|| key.strip_prefix("windows:aumid:"))
            .is_some_and(|id| name.eq_ignore_ascii_case(id))
    {
        return None;
    }
    Some(name)
}

fn short_label(key: &str) -> Option<&str> {
    let label = if let Some(path) = key.strip_prefix("windows:exe:") {
        let file = path.rsplit(['/', '\\']).next()?;
        let (stem, ext) = file.rsplit_once('.')?;
        if !ext.eq_ignore_ascii_case("exe") {
            return None;
        }
        stem
    } else if let Some(id) = key.strip_prefix("windows:aumid:") {
        id.split(['_', '!']).next()?.rsplit('.').next()?
    } else {
        key.strip_prefix("android:")?.rsplit('.').next()?
    };
    valid_name(key, label)
        .filter(|s| !s.contains([':', '<', '>', '/', '\\']) && !s.starts_with('.'))
}

/// Older collectors sometimes sent the file stem as an OS name. It must never
/// replace a product name, even when the stem was observed more recently.
pub fn observed_name<'a>(key: &str, name: &'a str) -> Option<&'a str> {
    valid_name(key, name)
        .filter(|s| short_label(key) != Some(*s) && !s.to_ascii_lowercase().ends_with(".exe"))
}

#[derive(Default)]
pub struct AppNameResolver {
    pub(crate) custom: HashMap<String, String>,
    pub(crate) known: HashMap<String, String>,
}

pub(crate) fn matches_app_query(key: &str, name: &str, title: Option<&str>, query: &str) -> bool {
    name.to_lowercase().contains(query)
        || title.is_some_and(|t| t.to_lowercase().contains(query))
        || key.strip_prefix("android:").is_some_and(|p| p.to_lowercase().contains(query))
}

impl AppNameResolver {
    pub fn custom_name(&self, key: &str) -> Option<&str> {
        self.custom.get(key).map(String::as_str)
    }

    pub fn resolve(&self, key: &str, observed: Option<&str>, family: Option<&str>) -> String {
        self.custom_name(key)
            .or_else(|| app_preset(key).map(|p| p.display_name))
            .or_else(|| {
                key.strip_prefix("browser:")
                    .map(|f| browser_family_preset(f).display_name)
            })
            .or_else(|| self.known.get(key).map(String::as_str))
            .or_else(|| observed.and_then(|s| observed_name(key, s)))
            .or_else(|| family.map(|f| browser_family_preset(f).display_name))
            .or_else(|| short_label(key))
            .unwrap_or(UNKNOWN)
            .to_owned()
    }
}
