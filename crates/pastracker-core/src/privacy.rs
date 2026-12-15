//! Built-in zero-config hygiene & secret-stripping sanitizer.
//!
//! With zero-knowledge E2EE enabled across all cloud storage and search, manual per-domain/per-app
//! 3-tier privacy recording levels (`full` / `masked` / `drop`) are eliminated.
//! This engine runs deterministically before local persistence & E2EE encryption to:
//!   1. Hard-exclude non-HTTP(S) schemes, password managers / authenticators, and private browsing titles.
//!   2. Strip tracking params (`utm_*`, `fbclid`, etc.), auth/session tokens, presigned query strings,
//!      and high-entropy secrets so URLs canonicalize cleanly for maximum dictionary deduplication
//!      and raw bearer secrets are never retained even in decrypted local history.

use std::collections::HashMap;

use percent_encoding::percent_decode_str;
use serde::{Deserialize, Serialize};
use url::Url;

pub const DEFAULT_PRIVACY_RULES_JSON: &str =
    include_str!("../../../contracts/privacy-rules-default.json");

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SanitizerDefaults {
    pub omit_browser_os_window_title: bool,
    pub strip_all_fragments: bool,
    pub max_title_length: usize,
    pub max_url_length: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExcludedDomainRule {
    #[serde(rename = "match")]
    pub match_kind: String, // "exact" | "exact_or_subdomain"
    pub domain: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExcludedAppRule {
    pub os: String, // "windows" | "android" | "any"
    #[serde(rename = "match")]
    pub match_kind: String, // "exact" | "exe_basename" | "prefix"
    pub app_pattern: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrackingParamsConfig {
    pub exact: Vec<String>,
    pub prefixes: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SensitiveParamsConfig {
    pub strip_entire_query_on_keys: Vec<String>,
    pub redact_keys_exact: Vec<String>,
    pub redact_keys_suffixes: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EntropyGuardConfig {
    pub hex_token_min_length: usize,
    pub random_token_min_length: usize,
    pub random_token_min_char_classes: usize,
    pub random_token_min_shannon_entropy: f64,
    pub allow_standard_uuid: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PrivacyRuleset {
    pub schema_version: u32,
    pub defaults: SanitizerDefaults,
    pub excluded_domains: Vec<ExcludedDomainRule>,
    pub excluded_apps: Vec<ExcludedAppRule>,
    pub tracking_params: TrackingParamsConfig,
    pub sensitive_params: SensitiveParamsConfig,
    pub sensitive_path_prefixes: Vec<String>,
    pub entropy_guard: EntropyGuardConfig,
}

impl Default for PrivacyRuleset {
    fn default() -> Self {
        serde_json::from_str(DEFAULT_PRIVACY_RULES_JSON)
            .expect("bundled default sanitizer rules JSON must be valid")
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SanitizedWebResult {
    pub dropped: bool,
    pub url: Option<String>,
    pub domain: Option<String>,
    pub title: Option<String>,
    pub actions: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SanitizedAppResult {
    pub dropped: bool,
    pub window_title: Option<String>,
    pub actions: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct PrivacyEngine {
    rules: PrivacyRuleset,
}

impl PrivacyEngine {
    pub fn new(rules: PrivacyRuleset) -> Self {
        Self { rules }
    }

    pub fn default_engine() -> Self {
        Self::new(PrivacyRuleset::default())
    }

    pub fn rules(&self) -> &PrivacyRuleset {
        &self.rules
    }

    pub fn is_domain_excluded(&self, domain: &str) -> bool {
        let host = domain.trim().trim_end_matches('.').to_ascii_lowercase();
        for rule in &self.rules.excluded_domains {
            let pat = rule.domain.trim().trim_end_matches('.').to_ascii_lowercase();
            let matched = match rule.match_kind.as_str() {
                "exact" => host == pat,
                _ => host == pat || host.ends_with(&format!(".{pat}")),
            };
            if matched {
                return true;
            }
        }
        false
    }

    pub fn is_app_excluded(&self, os: &str, app_key: &str) -> bool {
        let os_l = os.to_ascii_lowercase();
        let key_l = app_key.to_ascii_lowercase();
        let basename = extract_exe_basename(&key_l);

        for rule in &self.rules.excluded_apps {
            let rule_os = rule.os.to_ascii_lowercase();
            if rule_os != "any" && rule_os != os_l {
                continue;
            }
            let pat = rule.app_pattern.to_ascii_lowercase();
            let matched = match rule.match_kind.as_str() {
                "exact" => key_l == pat,
                "prefix" => key_l.starts_with(&pat),
                "exe_basename" => basename == pat,
                _ => false,
            };
            if matched {
                return true;
            }
        }
        false
    }

    pub fn sanitize_web(&self, raw_url: &str, raw_title: Option<&str>) -> SanitizedWebResult {
        let mut actions = Vec::new();
        let parsed = match Url::parse(raw_url.trim()) {
            Ok(u) => u,
            Err(_) => {
                actions.push("drop:invalid_url".to_string());
                return SanitizedWebResult {
                    dropped: true,
                    url: None,
                    domain: None,
                    title: None,
                    actions,
                };
            }
        };

        let scheme = parsed.scheme().to_ascii_lowercase();
        if scheme != "http" && scheme != "https" {
            actions.push(format!("drop:scheme:{scheme}"));
            return SanitizedWebResult {
                dropped: true,
                url: None,
                domain: None,
                title: None,
                actions,
            };
        }

        let Some(host_str) = parsed.host_str() else {
            actions.push("drop:missing_host".to_string());
            return SanitizedWebResult {
                dropped: true,
                url: None,
                domain: None,
                title: None,
                actions,
            };
        };

        let host = host_str.trim_end_matches('.').to_ascii_lowercase();
        if self.is_domain_excluded(&host) {
            actions.push(format!("drop:excluded_domain:{host}"));
            return SanitizedWebResult {
                dropped: true,
                url: None,
                domain: None,
                title: None,
                actions,
            };
        }

        if !parsed.username().is_empty() || parsed.password().is_some() {
            actions.push("strip:userinfo".to_string());
        }
        if self.rules.defaults.strip_all_fragments && parsed.fragment().is_some() {
            actions.push("strip:fragment".to_string());
        }

        // Sensitive path prefixes & segment secret redaction
        let raw_path = parsed.path();
        let mut drop_all_query = false;
        let final_path = if let Some(prefix) = self.match_sensitive_path_prefix(raw_path) {
            drop_all_query = true;
            actions.push(format!("redact:sensitive_path:{prefix}"));
            format!("{prefix}/[REDACTED]")
        } else {
            let mut segs: Vec<String> = Vec::new();
            for seg in raw_path.split('/') {
                if seg.is_empty() {
                    segs.push(String::new());
                    continue;
                }
                let decoded = percent_decode_str(seg).decode_utf8_lossy().to_string();
                if self.is_secret_value(&decoded) {
                    actions.push("redact:path_secret".to_string());
                    segs.push("[REDACTED]".to_string());
                } else {
                    segs.push(seg.to_string());
                }
            }
            let joined = segs.join("/");
            if joined.is_empty() {
                "/".to_string()
            } else {
                joined
            }
        };

        // Query parameter filtering
        let mut kept_pairs: Vec<String> = Vec::new();
        if !drop_all_query {
            if let Some(raw_query) = parsed.query() {
                let pairs: Vec<(&str, Option<&str>)> = raw_query
                    .split('&')
                    .filter(|s| !s.is_empty())
                    .map(|part| match part.split_once('=') {
                        Some((k, v)) => (k, Some(v)),
                        None => (part, None),
                    })
                    .collect();

                let should_strip_all = pairs.iter().any(|(rk, _)| {
                    let dk = decode_query_component(rk).to_ascii_lowercase();
                    self.rules
                        .sensitive_params
                        .strip_entire_query_on_keys
                        .iter()
                        .any(|s| s.eq_ignore_ascii_case(&dk))
                });

                if should_strip_all {
                    actions.push("strip:presigned_query".to_string());
                } else {
                    for (rk, rv) in pairs {
                        let dk = decode_query_component(rk).to_ascii_lowercase();
                        if self.is_tracking_param(&dk) {
                            actions.push(format!("strip:tracking:{dk}"));
                            continue;
                        }
                        if self.is_sensitive_param(&dk) {
                            actions.push(format!("strip:sensitive_key:{dk}"));
                            continue;
                        }
                        if let Some(raw_val) = rv {
                            let dv = decode_query_component(raw_val);
                            if self.is_secret_value(&dv) {
                                actions.push(format!("strip:secret_value:{dk}"));
                                continue;
                            }
                            kept_pairs.push(format!("{rk}={raw_val}"));
                        } else {
                            kept_pairs.push(rk.to_string());
                        }
                    }
                }
            }
        }

        let mut out_url = String::new();
        out_url.push_str(&scheme);
        out_url.push_str("://");
        out_url.push_str(&host);
        if let Some(port) = parsed.port() {
            out_url.push(':');
            out_url.push_str(&port.to_string());
        }
        out_url.push_str(&final_path);
        if !kept_pairs.is_empty() {
            out_url.push('?');
            out_url.push_str(&kept_pairs.join("&"));
        }
        let mut domain = host;
        if let std::borrow::Cow::Owned(clean) = crate::web_history::canonical_url(&out_url) {
            if let Some(canon_host) = crate::web_history::url_host(&clean) {
                domain = canon_host.to_string();
            }
            out_url = clean;
        }
        if !self.rules.defaults.strip_all_fragments {
            if let Some(frag) = parsed.fragment() {
                out_url.push('#');
                out_url.push_str(frag);
            }
        }
        let out_url = truncate_chars(&out_url, self.rules.defaults.max_url_length);
        let clean_title = raw_title
            .map(|t| self.sanitize_title(t, &mut actions))
            .filter(|t| !t.is_empty());

        SanitizedWebResult {
            dropped: false,
            url: Some(out_url),
            domain: Some(domain),
            title: clean_title,
            actions,
        }
    }

    pub fn sanitize_app(
        &self,
        os: &str,
        app_key: &str,
        raw_title: Option<&str>,
        is_browser: bool,
    ) -> SanitizedAppResult {
        let mut actions = Vec::new();
        if self.is_app_excluded(os, app_key) {
            actions.push(format!("drop:excluded_app:{app_key}"));
            return SanitizedAppResult {
                dropped: true,
                window_title: None,
                actions,
            };
        }

        if is_browser && self.rules.defaults.omit_browser_os_window_title {
            actions.push("omit:browser_os_title".to_string());
            return SanitizedAppResult {
                dropped: false,
                window_title: None,
                actions,
            };
        }

        if let Some(t) = raw_title {
            let lower = t.to_ascii_lowercase();
            if lower.contains("inprivate")
                || lower.contains("incognito")
                || lower.contains("private browsing")
                || t.contains("シークレット")
            {
                actions.push("omit:private_browsing_title".to_string());
                return SanitizedAppResult {
                    dropped: false,
                    window_title: None,
                    actions,
                };
            }
            let sanitized = self.sanitize_title(t, &mut actions);
            return SanitizedAppResult {
                dropped: false,
                window_title: if sanitized.is_empty() {
                    None
                } else {
                    Some(sanitized)
                },
                actions,
            };
        }

        SanitizedAppResult {
            dropped: false,
            window_title: None,
            actions,
        }
    }

    fn match_sensitive_path_prefix<'a>(&'a self, path: &str) -> Option<&'a str> {
        let lower = path.to_ascii_lowercase();
        for prefix in &self.rules.sensitive_path_prefixes {
            let p = prefix.trim_end_matches('/').to_ascii_lowercase();
            if lower == p || lower.starts_with(&format!("{p}/")) {
                return Some(prefix.trim_end_matches('/'));
            }
        }
        None
    }

    fn is_tracking_param(&self, key_lower: &str) -> bool {
        if self
            .rules
            .tracking_params
            .exact
            .iter()
            .any(|k| k.eq_ignore_ascii_case(key_lower))
        {
            return true;
        }
        self.rules
            .tracking_params
            .prefixes
            .iter()
            .any(|p| key_lower.starts_with(&p.to_ascii_lowercase()))
    }

    fn is_sensitive_param(&self, key_lower: &str) -> bool {
        if self
            .rules
            .sensitive_params
            .redact_keys_exact
            .iter()
            .any(|k| k.eq_ignore_ascii_case(key_lower))
        {
            return true;
        }
        self.rules
            .sensitive_params
            .redact_keys_suffixes
            .iter()
            .any(|s| key_lower.ends_with(&s.to_ascii_lowercase()))
    }

    fn is_secret_value(&self, val: &str) -> bool {
        let v = val.trim();
        if v.is_empty() {
            return false;
        }
        if is_known_token_string(v) {
            return true;
        }
        if looks_like_email(v) {
            return true;
        }
        if self.rules.entropy_guard.allow_standard_uuid && is_standard_uuid(v) {
            return false;
        }
        if v.chars().any(|c| c.is_whitespace() || !c.is_ascii()) {
            return false;
        }
        if v.contains('-')
            && v.chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        {
            return false;
        }
        if v.len() >= self.rules.entropy_guard.hex_token_min_length
            && v.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return true;
        }
        if v.len() >= self.rules.entropy_guard.random_token_min_length {
            let classes = count_ascii_char_classes(v);
            if classes >= self.rules.entropy_guard.random_token_min_char_classes {
                let h = shannon_entropy(v);
                if h >= self.rules.entropy_guard.random_token_min_shannon_entropy {
                    return true;
                }
            }
        }
        false
    }

    fn sanitize_title(&self, raw: &str, actions: &mut Vec<String>) -> String {
        let mut normalized = String::with_capacity(raw.len());
        let mut prev_space = false;
        for ch in raw.chars() {
            if ch.is_control() || ch.is_whitespace() {
                if !prev_space {
                    normalized.push(' ');
                    prev_space = true;
                }
            } else {
                normalized.push(ch);
                prev_space = false;
            }
        }
        let trimmed = normalized.trim();
        let mut out_tokens: Vec<String> = Vec::new();
        for tok in trimmed.split(' ') {
            let replaced = mask_token_in_title_word(tok, actions);
            out_tokens.push(replaced);
        }
        let joined = out_tokens.join(" ");
        truncate_chars(&joined, self.rules.defaults.max_title_length)
    }
}

fn mask_token_in_title_word(word: &str, actions: &mut Vec<String>) -> String {
    let lead_trim: &[char] = &['(', '[', '{', '<', '"', '\''];
    let trail_trim: &[char] = &[')', ']', '}', '>', '"', '\'', ',', ';', '.'];

    let start = word
        .find(|c: char| !lead_trim.contains(&c))
        .unwrap_or(word.len());
    let rest = &word[start..];
    let end_rel = rest
        .rfind(|c: char| !trail_trim.contains(&c))
        .map(|i| i + rest[i..].chars().next().map_or(0, char::len_utf8))
        .unwrap_or(0);

    let prefix = &word[..start];
    let core = &rest[..end_rel];
    let suffix = &rest[end_rel..];

    if core.is_empty() {
        return word.to_string();
    }
    if looks_like_email(core) {
        actions.push("mask:title_email".to_string());
        return format!("{prefix}[EMAIL]{suffix}");
    }
    if is_known_token_string(core) {
        actions.push("mask:title_token".to_string());
        return format!("{prefix}[REDACTED]{suffix}");
    }
    word.to_string()
}

fn extract_exe_basename(key_lower: &str) -> &str {
    let trimmed = key_lower.trim_end_matches(['/', '\\']);
    trimmed
        .rsplit(['/', '\\', ':'])
        .next()
        .unwrap_or(trimmed)
}

fn decode_query_component(s: &str) -> String {
    let replaced = s.replace('+', " ");
    percent_decode_str(&replaced).decode_utf8_lossy().to_string()
}

fn is_known_token_string(s: &str) -> bool {
    const PREFIXES: &[&str] = &[
        "ghp_",
        "github_pat_",
        "sk-",
        "sk-ant-",
        "sk_live_",
        "rk_live_",
        "xoxb-",
        "xoxp-",
        "xoxa-",
        "xoxr-",
        "xoxs-",
        "AIza",
        "AKIA",
        "ASIA",
        "ya29.",
        "glpat-",
        "SG.",
        "pst_ing_",
        "pst_app_",
        "pst_e2ee_",
    ];
    if PREFIXES.iter().any(|p| s.starts_with(p) && s.len() >= p.len() + 8) {
        return true;
    }
    if s.starts_with("eyJ") {
        let parts: Vec<&str> = s.split('.').collect();
        if parts.len() == 3
            && parts.iter().all(|p| {
                p.len() >= 6
                    && p.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
            })
        {
            return true;
        }
    }
    false
}

fn looks_like_email(s: &str) -> bool {
    if s.len() < 5 || s.len() > 254 || s.contains(' ') {
        return false;
    }
    let Some((local, domain)) = s.split_once('@') else {
        return false;
    };
    if local.is_empty() || domain.len() < 3 || domain.contains('@') {
        return false;
    }
    let Some((d_left, tld)) = domain.rsplit_once('.') else {
        return false;
    };
    !d_left.is_empty()
        && tld.len() >= 2
        && tld.bytes().all(|b| b.is_ascii_alphabetic())
        && local
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._%+-".contains(&b))
        && domain
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b".-".contains(&b))
}

fn is_standard_uuid(s: &str) -> bool {
    if s.len() != 36 {
        return false;
    }
    let b = s.as_bytes();
    b[8] == b'-'
        && b[13] == b'-'
        && b[18] == b'-'
        && b[23] == b'-'
        && b.iter()
            .enumerate()
            .all(|(i, &c)| i == 8 || i == 13 || i == 18 || i == 23 || c.is_ascii_hexdigit())
}

fn count_ascii_char_classes(s: &str) -> usize {
    let mut upper = false;
    let mut lower = false;
    let mut digit = false;
    let mut symbol = false;
    for b in s.bytes() {
        if b.is_ascii_uppercase() {
            upper = true;
        } else if b.is_ascii_lowercase() {
            lower = true;
        } else if b.is_ascii_digit() {
            digit = true;
        } else {
            symbol = true;
        }
    }
    usize::from(upper) + usize::from(lower) + usize::from(digit) + usize::from(symbol)
}

fn shannon_entropy(s: &str) -> f64 {
    if s.is_empty() {
        return 0.0;
    }
    let mut counts: HashMap<u8, usize> = HashMap::new();
    for b in s.bytes() {
        *counts.entry(b).or_insert(0) += 1;
    }
    let len = s.len() as f64;
    let mut h = 0.0;
    for &c in counts.values() {
        let p = (c as f64) / len;
        h -= p * p.log2();
    }
    h
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        return s.to_string();
    }
    s.chars().take(max_chars).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Deserialize)]
    struct TestVectors {
        web_cases: Vec<WebCase>,
        app_cases: Vec<AppCase>,
    }

    #[derive(Deserialize)]
    struct WebCase {
        name: String,
        url: String,
        title: Option<String>,
        expected_dropped: bool,
        expected_url: Option<String>,
        expected_domain: Option<String>,
        expected_title: Option<String>,
    }

    #[derive(Deserialize)]
    struct AppCase {
        name: String,
        os: String,
        app_key: String,
        window_title: Option<String>,
        is_browser: bool,
        expected_dropped: bool,
        expected_title: Option<String>,
    }

    #[test]
    fn passes_all_shared_privacy_test_vectors() {
        let vectors_json = include_str!("../../../contracts/privacy-rules-test-vectors.json");
        let vectors: TestVectors = serde_json::from_str(vectors_json).unwrap();
        let engine = PrivacyEngine::default_engine();

        for case in vectors.web_cases {
            let res = engine.sanitize_web(&case.url, case.title.as_deref());
            assert_eq!(
                res.dropped, case.expected_dropped,
                "web dropped failed: {}",
                case.name
            );
            assert_eq!(res.url, case.expected_url, "web url failed: {}", case.name);
            assert_eq!(
                res.domain, case.expected_domain,
                "web domain failed: {}",
                case.name
            );
            assert_eq!(
                res.title, case.expected_title,
                "web title failed: {}",
                case.name
            );
        }

        for case in vectors.app_cases {
            let res = engine.sanitize_app(
                &case.os,
                &case.app_key,
                case.window_title.as_deref(),
                case.is_browser,
            );
            assert_eq!(
                res.dropped, case.expected_dropped,
                "app dropped failed: {}",
                case.name
            );
            assert_eq!(
                res.window_title, case.expected_title,
                "app title failed: {}",
                case.name
            );
        }
    }
}
