//! Equivalence rules for sanitized URLs. The same site allowlist is bundled in the extension.
use std::borrow::Cow;
use std::sync::LazyLock;

#[derive(serde::Deserialize)]
struct Site {
    hosts: Vec<String>,
    ignore: Vec<String>,
}

#[derive(serde::Deserialize)]
struct Rules {
    amazon_product: Site,
    google_search: Site,
}

static RULES: LazyLock<Rules> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../contracts/web-history-rules.json"))
        .expect("valid bundled history rules")
});

fn product_id(path: &str) -> Option<&str> {
    let path = path.strip_suffix('/').unwrap_or(path);
    let (slug, tail) = path.split_once("/dp/")?;
    if !slug.is_empty() && (slug.len() == 1 || slug.strip_prefix('/')?.contains('/')) {
        return None;
    }
    let id = tail.split_once("/ref=").map_or(
        tail,
        |(id, reference)| {
            if reference.contains('/') { "" } else { id }
        },
    );
    (id.len() == 10
        && id
            .bytes()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit()))
    .then_some(id)
}

fn parts(raw: &str) -> Option<(&str, &str, &str, &str)> {
    let (scheme, rest) = raw.split_once("://")?;
    let host = rest.split_once('/')?.0;
    let (path, query) = rest[host.len()..]
        .split_once('?')
        .unwrap_or((&rest[host.len()..], ""));
    Some((scheme, host, path, query))
}

/// Called after privacy filtering, and on old cached URLs for comparison only.
pub(crate) fn canonical_url(raw: &str) -> Cow<'_, str> {
    let Some((scheme, host, path, query)) = parts(raw) else {
        return Cow::Borrowed(raw);
    };
    let (site, product) =
        if path == "/search" && RULES.google_search.hosts.iter().any(|h| h == host) {
            (&RULES.google_search, None)
        } else if RULES.amazon_product.hosts.iter().any(|h| h == host) {
            let Some(id) = product_id(path) else {
                return Cow::Borrowed(raw);
            };
            (&RULES.amazon_product, Some(id))
        } else {
            return Cow::Borrowed(raw);
        };
    let mut result = format!("{scheme}://{host}");
    if let Some(id) = product {
        result.push_str("/dp/");
        result.push_str(id);
    } else {
        result.push_str(path);
    }
    let mut sep = '?';
    for pair in query.split('&').filter(|s| !s.is_empty()) {
        let key = pair.split_once('=').map_or(pair, |(k, _)| k);
        if (product.is_some() && pair == "th=1") || site.ignore.iter().any(|k| k == key) {
            continue;
        }
        result.push(sep);
        result.push_str(pair);
        sep = '&';
    }
    Cow::Owned(result)
}

/// Presentation only. Keep all page URLs for reopening and searching. Never
/// infer ignored query keys from the title, or apply this to stored URL tags.
pub(crate) fn same_listing(a: &str, b: &str) -> bool {
    let base = |s: &str| s.find('?').unwrap_or(s.len());
    if a[..base(a)] != b[..base(b)] {
        return false;
    }
    let Some((_, host, path, _)) = parts(a) else {
        return false;
    };
    let google = path == "/search" && RULES.google_search.hosts.iter().any(|h| h == host);
    let sanwa = host == "direct.sanwa.co.jp" && path.starts_with("/outlet/");
    let content = |pair: &&str| {
        let Some((k, v)) = pair.split_once('=') else {
            return true;
        };
        let page = matches!(k, "page" | "offset")
            || (google && k == "start")
            || (sanwa && matches!(k, "paramSort" | "actRows"));
        !page || v.is_empty() || !v.bytes().all(|c| c.is_ascii_digit())
    };
    fn query(s: &str) -> impl Iterator<Item = &str> {
        s.split_once('?')
            .into_iter()
            .flat_map(|(_, q)| q.split('&'))
    }
    query(a).filter(content).eq(query(b).filter(content))
}
