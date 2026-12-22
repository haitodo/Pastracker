//! Equivalence rules for sanitized URLs. The same declarative rule table is bundled in the extension.
use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::LazyLock;

/// Uninterrupted visits to the same canonical URL within 15 minutes (same logical day,
/// no pause, no intervening page) fold into a single visit.
pub(crate) const SAME_URL_GAP_MS: i64 = 15 * 60_000;

/// Consecutive paginated listing pages within 10 minutes fold into an expandable row.
pub(crate) const PAGINATION_GAP_MS: i64 = 10 * 60_000;

#[derive(serde::Deserialize)]
struct SiteRule {
    #[allow(dead_code)]
    id: String,
    hosts: Vec<String>,
    #[serde(default)]
    canonical_host: Option<String>,
    #[serde(default)]
    path_kind: Option<String>,
    #[serde(default)]
    path_exact: Option<String>,
    #[serde(default)]
    path_prefix: Option<String>,
    #[serde(default)]
    ignore: Vec<String>,
    #[serde(default)]
    ignore_prefixes: Vec<String>,
    #[serde(default)]
    ignore_pairs: Vec<String>,
    #[serde(default)]
    priority_params: Vec<String>,
    #[serde(default)]
    sort_query: bool,
}

#[derive(serde::Deserialize)]
struct SitePaginationRule {
    hosts: Vec<String>,
    #[serde(default)]
    path_exact: Option<String>,
    #[serde(default)]
    path_prefix: Option<String>,
    params: Vec<String>,
}

#[derive(serde::Deserialize)]
struct PaginationRules {
    #[serde(default)]
    default_params: Vec<String>,
    #[serde(default)]
    site_params: Vec<SitePaginationRule>,
}

#[derive(serde::Deserialize)]
struct Rules {
    #[serde(default)]
    host_aliases: HashMap<String, String>,
    #[serde(default)]
    rules: Vec<SiteRule>,
    pagination: PaginationRules,
}

static RULES: LazyLock<Rules> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../contracts/web-history-rules.json"))
        .expect("valid bundled history rules")
});

fn strip_amazon_lang_prefix(path: &str) -> &str {
    if let Some(rest) = path.strip_prefix("/-/")
        && let Some((lang, _)) = rest.split_once('/')
        && (2..=7).contains(&lang.len())
        && lang
            .bytes()
            .all(|b| b.is_ascii_alphabetic() || b == b'-' || b == b'_')
    {
        return &path[3 + lang.len()..];
    }
    path
}

fn amazon_product_id(path: &str) -> Option<&str> {
    let path = path.strip_suffix('/').unwrap_or(path);
    let path = strip_amazon_lang_prefix(path);
    let tail = if let Some(t) = path.strip_prefix("/dp/") {
        t
    } else if let Some(t) = path.strip_prefix("/gp/product/") {
        t
    } else if let Some(t) = path.strip_prefix("/gp/aw/d/") {
        t
    } else if let Some((slug, t)) = path.split_once("/dp/") {
        if slug.len() <= 1 || slug.strip_prefix('/')?.contains('/') {
            return None;
        }
        t
    } else {
        return None;
    };
    let id = tail.split_once("/ref=").map_or(tail, |(id, reference)| {
        if reference.contains('/') { "" } else { id }
    });
    (id.len() == 10
        && id
            .bytes()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit()))
    .then_some(id)
}

fn youtube_short_id(path: &str) -> Option<&str> {
    let trimmed = path.strip_prefix('/')?;
    let trimmed = trimmed.strip_suffix('/').unwrap_or(trimmed);
    (trimmed.len() == 11
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'))
    .then_some(trimmed)
}

fn x_status_path(path: &str) -> Option<&str> {
    let trimmed = path.strip_suffix('/').unwrap_or(path);
    let rest = trimmed.strip_prefix('/')?;
    let mut segs = rest.split('/');
    match (
        segs.next(),
        segs.next(),
        segs.next(),
        segs.next(),
        segs.next(),
    ) {
        (Some(user), Some("status"), Some(id), None, None)
            if !user.is_empty()
                && (1..=24).contains(&id.len())
                && id.bytes().all(|b| b.is_ascii_digit()) =>
        {
            Some(trimmed)
        }
        (Some("i"), Some("web"), Some("status"), Some(id), None)
            if (1..=24).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit()) =>
        {
            Some(trimmed)
        }
        _ => None,
    }
}

fn split_authority(authority: &str) -> (&str, &str) {
    if authority.starts_with('[') {
        if let Some(close) = authority.find(']') {
            return (&authority[..=close], &authority[close + 1..]);
        }
        return (authority, "");
    }
    match authority.split_once(':') {
        Some((h, _)) => (h, &authority[h.len()..]),
        None => (authority, ""),
    }
}

fn parts(raw: &str) -> Option<(&str, &str, &str, &str)> {
    let (scheme, rest) = raw.split_once("://")?;
    let (authority, path_and_query) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => match rest.find('?') {
            Some(idx) => (&rest[..idx], &rest[idx..]),
            None => (rest, "/"),
        },
    };
    let (path, query) = path_and_query
        .split_once('?')
        .unwrap_or((path_and_query, ""));
    let path = if path.is_empty() { "/" } else { path };
    Some((scheme, authority, path, query))
}

pub(crate) fn url_host(raw: &str) -> Option<&str> {
    let (_, authority, _, _) = parts(raw)?;
    let (host, _) = split_authority(authority);
    (!host.is_empty()).then_some(host)
}

struct RuleMatch<'a> {
    rule: &'static SiteRule,
    path: Cow<'a, str>,
    injected_pair: Option<String>,
}

fn match_rule<'a>(host: &str, path: &'a str) -> Option<RuleMatch<'a>> {
    for rule in &RULES.rules {
        if !rule.hosts.iter().any(|h| h == host) {
            continue;
        }
        if let Some(kind) = rule.path_kind.as_deref() {
            match kind {
                "amazon_product" => {
                    let Some(asin) = amazon_product_id(path) else {
                        continue;
                    };
                    return Some(RuleMatch {
                        rule,
                        path: Cow::Owned(format!("/dp/{asin}")),
                        injected_pair: None,
                    });
                }
                "youtube_short" => {
                    let Some(vid) = youtube_short_id(path) else {
                        continue;
                    };
                    return Some(RuleMatch {
                        rule,
                        path: Cow::Borrowed("/watch"),
                        injected_pair: Some(format!("v={vid}")),
                    });
                }
                "x_status" => {
                    let Some(clean) = x_status_path(path) else {
                        continue;
                    };
                    return Some(RuleMatch {
                        rule,
                        path: Cow::Borrowed(clean),
                        injected_pair: None,
                    });
                }
                _ => continue,
            }
        }
        if let Some(exact) = rule.path_exact.as_deref()
            && path != exact
        {
            continue;
        }
        if let Some(prefix) = rule.path_prefix.as_deref()
            && !path.starts_with(prefix)
        {
            continue;
        }
        return Some(RuleMatch {
            rule,
            path: Cow::Borrowed(path),
            injected_pair: None,
        });
    }
    None
}

/// Called after privacy filtering, and on old cached URLs for comparison only.
pub(crate) fn canonical_url(raw: &str) -> Cow<'_, str> {
    let Some((scheme, authority, path, query)) = parts(raw) else {
        return Cow::Borrowed(raw);
    };
    let (host, port_suffix) = split_authority(authority);
    let matched = match_rule(host, path);
    let aliased_host = if port_suffix.is_empty() {
        RULES.host_aliases.get(host).map(String::as_str)
    } else {
        None
    };

    if matched.is_none() && aliased_host.is_none() {
        return Cow::Borrowed(raw);
    }

    let final_host = matched
        .as_ref()
        .and_then(|m| m.rule.canonical_host.as_deref())
        .or(aliased_host)
        .unwrap_or(host);

    let final_path = matched.as_ref().map_or(path, |m| m.path.as_ref());

    let mut pairs: Vec<Cow<'_, str>> = Vec::new();
    if let Some(ref matched) = matched {
        let rule = matched.rule;
        if let Some(inj) = &matched.injected_pair {
            let inj_key = inj.split_once('=').map_or(inj.as_str(), |(k, _)| k);
            let already_has = query
                .split('&')
                .filter(|s| !s.is_empty())
                .any(|p| p.split_once('=').map_or(p, |(k, _)| k).eq_ignore_ascii_case(inj_key));
            if !already_has {
                pairs.push(Cow::Borrowed(inj));
            }
        }
        for pair in query.split('&').filter(|s| !s.is_empty()) {
            let key = pair.split_once('=').map_or(pair, |(k, _)| k);
            let key_lower = key.to_ascii_lowercase();
            if rule
                .ignore_pairs
                .iter()
                .any(|p| p.eq_ignore_ascii_case(pair))
                || rule.ignore.iter().any(|k| k.eq_ignore_ascii_case(&key_lower))
                || rule
                    .ignore_prefixes
                    .iter()
                    .any(|p| key_lower.starts_with(p.as_str()))
            {
                continue;
            }
            pairs.push(Cow::Borrowed(pair));
        }
        if rule.sort_query && pairs.len() > 1 {
            pairs.sort_by(|a, b| {
                let ka = a.split_once('=').map_or(a.as_ref(), |(k, _)| k).to_ascii_lowercase();
                let kb = b.split_once('=').map_or(b.as_ref(), |(k, _)| k).to_ascii_lowercase();
                let pa = rule
                    .priority_params
                    .iter()
                    .position(|p| p.eq_ignore_ascii_case(&ka))
                    .unwrap_or(usize::MAX);
                let pb = rule
                    .priority_params
                    .iter()
                    .position(|p| p.eq_ignore_ascii_case(&kb))
                    .unwrap_or(usize::MAX);
                pa.cmp(&pb).then_with(|| ka.cmp(&kb))
            });
        }
    } else {
        for pair in query.split('&').filter(|s| !s.is_empty()) {
            pairs.push(Cow::Borrowed(pair));
        }
    }

    let mut result = format!("{scheme}://{final_host}{port_suffix}{final_path}");
    for (idx, pair) in pairs.iter().enumerate() {
        result.push(if idx == 0 { '?' } else { '&' });
        result.push_str(pair);
    }
    if result == raw {
        Cow::Borrowed(raw)
    } else {
        Cow::Owned(result)
    }
}

fn strip_path_page_suffix(path: &str) -> (&str, bool) {
    let trimmed = if path.len() > 1 {
        path.strip_suffix('/').unwrap_or(path)
    } else {
        path
    };
    if let Some((prefix, num)) = trimmed.rsplit_once("/page/")
        && (1..=9).contains(&num.len())
        && num.bytes().all(|b| b.is_ascii_digit())
    {
        let base = if prefix.is_empty() { "/" } else { prefix };
        return (base, true);
    }
    (trimmed, false)
}

fn is_pagination_param(host: &str, path: &str, pair: &str) -> bool {
    let Some((k, v)) = pair.split_once('=') else {
        return false;
    };
    if !(1..=9).contains(&v.len()) || !v.bytes().all(|c| c.is_ascii_digit()) {
        return false;
    }
    let key_lower = k.to_ascii_lowercase();
    if RULES
        .pagination
        .default_params
        .iter()
        .any(|p| p.eq_ignore_ascii_case(&key_lower))
    {
        return true;
    }
    RULES.pagination.site_params.iter().any(|rule| {
        rule.hosts.iter().any(|h| h == host)
            && rule.path_exact.as_deref().is_none_or(|exact| path == exact)
            && rule
                .path_prefix
                .as_deref()
                .is_none_or(|prefix| path.starts_with(prefix))
            && rule
                .params
                .iter()
                .any(|p| p.eq_ignore_ascii_case(&key_lower))
    })
}

/// Presentation only. Keep all page URLs for reopening and searching. Never
/// infer ignored query keys from the title, or apply this to stored URL tags.
pub(crate) fn same_listing(a: &str, b: &str) -> bool {
    let (Some((sa, aa, pa, qa)), Some((sb, ab, pb, qb))) = (parts(a), parts(b)) else {
        return false;
    };
    if sa != sb || aa != ab {
        return false;
    }
    let (host, _) = split_authority(aa);
    let (base_a, path_paged_a) = strip_path_page_suffix(pa);
    let (base_b, path_paged_b) = strip_path_page_suffix(pb);
    if base_a != base_b {
        return false;
    }
    let mut has_page_signal = path_paged_a || path_paged_b;
    fn filter_query<'a>(
        host: &str,
        path: &str,
        q: &'a str,
        has_page_signal: &mut bool,
    ) -> Vec<&'a str> {
        let mut kept: Vec<&'a str> = Vec::new();
        for pair in q.split('&').filter(|s| !s.is_empty()) {
            if is_pagination_param(host, path, pair) {
                *has_page_signal = true;
            } else {
                kept.push(pair);
            }
        }
        kept.sort_unstable();
        kept
    }
    let ka = filter_query(host, base_a, qa, &mut has_page_signal);
    let kb = filter_query(host, base_b, qb, &mut has_page_signal);
    has_page_signal && ka == kb
}

fn is_ascii_digits(s: &str, max_len: usize) -> bool {
    (1..=max_len).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit())
}

fn is_page_indicator(raw: &str, allow_short_p: bool) -> bool {
    let s = raw.trim();
    if s.is_empty() {
        return false;
    }
    // Japanese patterns
    if let Some(num) = s
        .strip_suffix("ページ目")
        .or_else(|| s.strip_suffix("ページ"))
    {
        let num = num.trim();
        if is_ascii_digits(num, 6) {
            return true;
        }
        if let Some((cur, total)) = num.split_once('/')
            && is_ascii_digits(cur.trim(), 6)
            && is_ascii_digits(total.trim(), 6)
        {
            return true;
        }
    }
    if let Some(num) = s.strip_prefix("ページ")
        && is_ascii_digits(num.trim(), 6)
    {
        return true;
    }
    if let Some(rest) = s.strip_prefix('第').and_then(|r| r.strip_suffix("ページ"))
        && is_ascii_digits(rest.trim(), 6)
    {
        return true;
    }

    let lower = s.to_ascii_lowercase();
    if let Some(rest) = lower.strip_prefix("page") {
        let rest = rest.trim_start_matches([' ', ':', '.']);
        if is_ascii_digits(rest, 6) {
            return true;
        }
        if let Some((cur, total)) = rest.split_once(" of ")
            && is_ascii_digits(cur.trim(), 6)
            && is_ascii_digits(total.trim(), 6)
        {
            return true;
        }
        if let Some((cur, total)) = rest.split_once('/')
            && is_ascii_digits(cur.trim(), 6)
            && is_ascii_digits(total.trim(), 6)
        {
            return true;
        }
    }
    if allow_short_p {
        if let Some(rest) = lower.strip_prefix("p.")
            && is_ascii_digits(rest.trim(), 6)
        {
            return true;
        }
        if let Some((cur, total)) = lower.split_once('/')
            && is_ascii_digits(cur.trim(), 4)
            && is_ascii_digits(total.trim(), 4)
        {
            return true;
        }
        if let Some((cur, total)) = lower.split_once(" of ")
            && is_ascii_digits(cur.trim(), 4)
            && is_ascii_digits(total.trim(), 4)
        {
            return true;
        }
    }
    false
}

fn strip_bracketed_page_indicators(input: &str) -> String {
    const PAIRS: &[(char, char)] = &[('(', ')'), ('（', '）'), ('[', ']'), ('【', '】')];
    let chars: Vec<char> = input.chars().collect();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if let Some(&(_, close)) = PAIRS.iter().find(|&&(open, _)| open == ch)
            && let Some(rel_end) = chars[i + 1..].iter().position(|&c| c == close)
        {
            let end = i + 1 + rel_end;
            let inner: String = chars[i + 1..end].iter().collect();
            if is_page_indicator(&inner, true) {
                out.push(' ');
                i = end + 1;
                continue;
            }
        }
        out.push(ch);
        i += 1;
    }
    out
}

fn strip_trailing_page_suffix(segment: &str) -> &str {
    let trimmed = segment.trim();
    if let Some((head, tail)) = trimmed.rsplit_once(' ') {
        if is_page_indicator(tail, true) {
            return head.trim();
        }
        if let Some((head2, mid)) = head.rsplit_once(' ') {
            let last_two = &trimmed[head2.len() + 1..];
            if is_page_indicator(last_two, false) {
                return head2.trim();
            }
            if mid.eq_ignore_ascii_case("page") && is_ascii_digits(tail, 6) {
                return head2.trim();
            }
        }
    }
    trimmed
}

pub(crate) fn normalize_listing_title(raw: &str) -> String {
    let unbracketed = strip_bracketed_page_indicators(raw);
    let mut segments: Vec<String> = Vec::new();
    let mut current = String::new();
    let chars: Vec<char> = unbracketed.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if i + 2 < chars.len()
            && chars[i] == ' '
            && matches!(chars[i + 1], '-' | '—' | '–' | '|' | '·' | '/')
            && chars[i + 2] == ' '
        {
            let seg = current.trim();
            if !seg.is_empty() && !is_page_indicator(seg, true) {
                let cleaned = strip_trailing_page_suffix(seg);
                if !cleaned.is_empty() && !is_page_indicator(cleaned, true) {
                    segments.push(cleaned.to_string());
                }
            }
            current.clear();
            i += 3;
            continue;
        }
        current.push(chars[i]);
        i += 1;
    }
    let tail = current.trim();
    if !tail.is_empty() && !is_page_indicator(tail, true) {
        let cleaned = strip_trailing_page_suffix(tail);
        if !cleaned.is_empty() && !is_page_indicator(cleaned, true) {
            segments.push(cleaned.to_string());
        }
    }
    let joined = segments.join(" | ");
    let mut normalized = String::with_capacity(joined.len());
    let mut prev_space = false;
    for ch in joined.chars() {
        if ch.is_whitespace() {
            if !prev_space {
                normalized.push(' ');
                prev_space = true;
            }
        } else {
            for lc in ch.to_lowercase() {
                normalized.push(lc);
            }
            prev_space = false;
        }
    }
    normalized.trim().to_string()
}

/// Compare two listing titles while ignoring page-number indicators such as
/// "(2ページ目)" or "· Page 2". Returns false when either title is empty.
pub(crate) fn compatible_listing_titles(a: Option<&str>, b: Option<&str>) -> bool {
    let (Some(ta), Some(tb)) = (a, b) else {
        return false;
    };
    let na = normalize_listing_title(ta);
    if na.is_empty() {
        return false;
    }
    na == normalize_listing_title(tb)
}

/// Detect dynamic unread-count prefixes like "(1) ホーム / X", "(99+) Slack", "[3] Mail"
/// without confusing 4-digit years like "(2026) Report".
pub(crate) fn has_unread_count_prefix(title: &str) -> bool {
    let trimmed = title.trim_start();
    let rest = if let Some(r) = trimmed.strip_prefix('(') {
        r.split_once(") ")
    } else if let Some(r) = trimmed.strip_prefix('[') {
        r.split_once("] ")
    } else {
        None
    };
    let Some((badge, tail)) = rest else {
        return false;
    };
    if tail.trim().is_empty() {
        return false;
    }
    let digits = badge.strip_suffix('+').unwrap_or(badge);
    (1..=3).contains(&digits.len()) && digits.bytes().all(|b| b.is_ascii_digit())
}

/// Match a domain filter while allowing `www.` equivalence (e.g., filtering by
/// `www.amazon.co.jp` also finds legacy `amazon.co.jp` rows, and vice versa).
pub(crate) fn domain_matches_filter(record_domain: &str, filter_lower: &str) -> bool {
    let rd = record_domain.to_ascii_lowercase();
    if rd == filter_lower || rd.ends_with(&format!(".{filter_lower}")) {
        return true;
    }
    let f_base = filter_lower.strip_prefix("www.").unwrap_or(filter_lower);
    let r_base = rd.strip_prefix("www.").unwrap_or(&rd);
    r_base == f_base || r_base.ends_with(&format!(".{f_base}"))
}
