//! PSTA v1 (Pastracker Archive Binary Container v1) Codec & Zero-Knowledge Searcher.
//!
//! Bit-for-bit compatible with `services/api/src/psta.ts`.
//! Eliminates JSON/Base64/Gzip CPU & size overhead on high-entropy AES-256-GCM-SIV ciphertexts:
//! - ~170 KB/day (~3.3x smaller than gzipped NDJSON)
//! - Sub-millisecond binary Bloom filter scan & client-side decryption

use std::collections::HashMap;

use url::Url;

use crate::analytics::CoalescedAppTitleSession;
use crate::app_names::{AppNameResolver, matches_app_query, observed_name};
use crate::crypto::{bf256_matches, E2eeKeyring};
use crate::db::url_text_matches_query;
use crate::id::sha256_hex;
use crate::models::{AppIngestMetaPlain, WebVisitRecord};

pub const PSTA_MAGIC: [u8; 4] = *b"PSTA";
pub const PSTA_VERSION: u32 = 1;
pub const PSTA_NONE_U32: u32 = 0xffff_ffff;
pub const PSTA_EVENT_STRIDE: usize = 48;

pub const PSTA_KIND_APP_SESSION: u8 = 0;
pub const PSTA_KIND_WEB_SESSION: u8 = 1;
pub const PSTA_KIND_WEB_VISIT: u8 = 2;
pub const PSTA_KIND_DEVICE_STATE: u8 = 3;
pub const PSTA_KIND_COLLECTION_GAP: u8 = 4;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PstaRawRecord {
    pub kind: String,
    pub source_id: String,
    pub os: String,
    pub source_browser_tag: Option<[u8; 8]>,
    pub record_id: String,
    pub start_at: i64,
    pub end_at: i64,
    pub quality: u8,
    pub is_continued: u8,
    pub origin_kind: u8,
    pub origin_visit_id: Option<String>,
    // app_session
    pub app_tag: Option<[u8; 16]>,
    pub app_browser_tag: Option<[u8; 8]>,
    pub enc_app_meta: Option<Vec<u8>>,
    pub name_priority: u8,
    pub title_tag: Option<[u8; 16]>,
    pub enc_window_title: Option<Vec<u8>>,
    pub title_bf: Option<[u32; 8]>,
    // web_session / web_visit
    pub url_tag: Option<[u8; 16]>,
    pub domain_tag: Option<[u8; 16]>,
    pub enc_url: Option<Vec<u8>>,
    pub page_enc_title: Option<Vec<u8>>,
    pub override_enc_title: Option<Vec<u8>>,
    pub page_bf: Option<[u32; 8]>,
    // device_state / collection_gap
    pub text_a: Option<String>,
    pub text_b: Option<String>,
}

#[derive(Debug, Clone)]
pub struct PstaHeader {
    pub version: u32,
    pub min_ts: i64,
    pub max_ts: i64,
    pub record_count: u32,
    pub events_offset: u32,
}

struct ParsedSource {
    source_id: String,
    os: String,
    btag: Option<[u8; 8]>,
}

struct ParsedApp {
    app_tag: [u8; 16],
    btag: Option<[u8; 8]>,
    priority: u8,
    enc_meta: Option<Vec<u8>>,
}

struct ParsedTitle {
    title_tag: [u8; 16],
    app_idx: u32,
    bf: [u32; 8],
    enc_title: Vec<u8>,
}

struct ParsedPage {
    url_tag: [u8; 16],
    domain_tag: [u8; 16],
    bf: [u32; 8],
    enc_url: Vec<u8>,
    enc_title: Option<Vec<u8>>,
}

struct ParsedPsta<'a> {
    bytes: &'a [u8],
    header: PstaHeader,
    sources: Vec<ParsedSource>,
    apps: Vec<ParsedApp>,
    titles: Vec<ParsedTitle>,
    pages: Vec<ParsedPage>,
    pool: Vec<&'a [u8]>,
}

pub fn verify_psta_sha256(bytes: &[u8], expected_sha256_hex: &str) -> Result<(), String> {
    let clean = expected_sha256_hex.trim().to_ascii_lowercase();
    if clean.is_empty() {
        return Ok(());
    }
    let actual = sha256_hex(bytes);
    if actual != clean {
        return Err(format!(
            "PSTA v1 SHA-256 mismatch: expected {clean}, got {actual}"
        ));
    }
    Ok(())
}

fn read_u16_le(bytes: &[u8], off: &mut usize) -> Result<u16, String> {
    if *off + 2 > bytes.len() {
        return Err("unexpected EOF reading u16 in PSTA".to_string());
    }
    let v = u16::from_le_bytes([bytes[*off], bytes[*off + 1]]);
    *off += 2;
    Ok(v)
}

fn read_u32_le(bytes: &[u8], off: &mut usize) -> Result<u32, String> {
    if *off + 4 > bytes.len() {
        return Err("unexpected EOF reading u32 in PSTA".to_string());
    }
    let v = u32::from_le_bytes([
        bytes[*off],
        bytes[*off + 1],
        bytes[*off + 2],
        bytes[*off + 3],
    ]);
    *off += 4;
    Ok(v)
}

fn read_i64_le(bytes: &[u8], off: &mut usize) -> Result<i64, String> {
    if *off + 8 > bytes.len() {
        return Err("unexpected EOF reading i64 in PSTA".to_string());
    }
    let mut arr = [0u8; 8];
    arr.copy_from_slice(&bytes[*off..*off + 8]);
    *off += 8;
    Ok(i64::from_le_bytes(arr))
}

fn read_slice<'a>(bytes: &'a [u8], off: &mut usize, len: usize) -> Result<&'a [u8], String> {
    if *off + len > bytes.len() {
        return Err("unexpected EOF reading slice in PSTA".to_string());
    }
    let s = &bytes[*off..*off + len];
    *off += len;
    Ok(s)
}

fn format_uuid_16(b: &[u8]) -> String {
    let h = hex::encode(b);
    format!(
        "{}-{}-{}-{}-{}",
        &h[0..8],
        &h[8..12],
        &h[12..16],
        &h[16..20],
        &h[20..32]
    )
}

fn try_encode_canonical_uuid_16(id: &str) -> Option<[u8; 16]> {
    if id.len() != 36 {
        return None;
    }
    let bytes = id.as_bytes();
    if bytes[8] != b'-' || bytes[13] != b'-' || bytes[18] != b'-' || bytes[23] != b'-' {
        return None;
    }
    if !bytes
        .iter()
        .all(|&c| c == b'-' || c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
    {
        return None;
    }
    let mut out = [0u8; 16];
    let mut p = 0usize;
    for slot in &mut out {
        if bytes[p] == b'-' {
            p += 1;
        }
        let hi = hex_nibble(bytes[p])?;
        let lo = hex_nibble(bytes[p + 1])?;
        *slot = (hi << 4) | lo;
        p += 2;
    }
    Some(out)
}

fn hex_nibble(c: u8) -> Option<u8> {
    match c {
        b'0'..=b'9' => Some(c - b'0'),
        b'a'..=b'f' => Some(c - b'a' + 10),
        _ => None,
    }
}

fn parse_psta(bytes: &[u8]) -> Result<ParsedPsta<'_>, String> {
    if bytes.len() < 32 || bytes[0..4] != PSTA_MAGIC {
        return Err("Invalid PSTA magic header".to_string());
    }
    let mut off = 4usize;
    let version = read_u32_le(bytes, &mut off)?;
    if version != PSTA_VERSION {
        return Err(format!("Unsupported PSTA version: {version}"));
    }
    let min_ts = read_i64_le(bytes, &mut off)?;
    let max_ts = read_i64_le(bytes, &mut off)?;
    let record_count = read_u32_le(bytes, &mut off)?;
    let events_offset = read_u32_le(bytes, &mut off)?;

    let required_end = (events_offset as usize)
        .checked_add((record_count as usize).saturating_mul(PSTA_EVENT_STRIDE))
        .ok_or_else(|| "PSTA events size overflow".to_string())?;
    if required_end > bytes.len() {
        return Err("Truncated PSTA event section".to_string());
    }

    // Section 1: Sources
    let src_count = read_u16_le(bytes, &mut off)? as usize;
    let mut sources = Vec::with_capacity(src_count);
    for _ in 0..src_count {
        let meta = read_slice(bytes, &mut off, 10)?;
        let os = if meta[0] == 1 { "android" } else { "windows" }.to_string();
        let btag = if meta[1] != 0 {
            let mut arr = [0u8; 8];
            arr.copy_from_slice(&meta[2..10]);
            Some(arr)
        } else {
            None
        };
        let s_len = read_u16_le(bytes, &mut off)? as usize;
        let s_bytes = read_slice(bytes, &mut off, s_len)?;
        let source_id = String::from_utf8_lossy(s_bytes).into_owned();
        sources.push(ParsedSource {
            source_id,
            os,
            btag,
        });
    }

    // Section 2: Apps
    let app_count = read_u32_le(bytes, &mut off)? as usize;
    let mut apps = Vec::with_capacity(app_count);
    for _ in 0..app_count {
        let mut app_tag = [0u8; 16];
        app_tag.copy_from_slice(read_slice(bytes, &mut off, 16)?);
        let meta = read_slice(bytes, &mut off, 10)?;
        let btag = if meta[0] != 0 {
            let mut arr = [0u8; 8];
            arr.copy_from_slice(&meta[1..9]);
            Some(arr)
        } else {
            None
        };
        let priority = meta[9];
        let m_len = read_u16_le(bytes, &mut off)? as usize;
        let enc_meta = if m_len > 0 {
            Some(read_slice(bytes, &mut off, m_len)?.to_vec())
        } else {
            None
        };
        apps.push(ParsedApp {
            app_tag,
            btag,
            priority,
            enc_meta,
        });
    }

    // Section 3: App Titles
    let title_count = read_u32_le(bytes, &mut off)? as usize;
    let mut titles = Vec::with_capacity(title_count);
    for _ in 0..title_count {
        let mut title_tag = [0u8; 16];
        title_tag.copy_from_slice(read_slice(bytes, &mut off, 16)?);
        let app_idx = read_u32_le(bytes, &mut off)?;
        let mut bf = [0u32; 8];
        for slot in &mut bf {
            *slot = read_u32_le(bytes, &mut off)?;
        }
        let t_len = read_u16_le(bytes, &mut off)? as usize;
        let enc_title = read_slice(bytes, &mut off, t_len)?.to_vec();
        titles.push(ParsedTitle {
            title_tag,
            app_idx,
            bf,
            enc_title,
        });
    }

    // Section 4: Web Pages
    let page_count = read_u32_le(bytes, &mut off)? as usize;
    let mut pages = Vec::with_capacity(page_count);
    for _ in 0..page_count {
        let mut url_tag = [0u8; 16];
        url_tag.copy_from_slice(read_slice(bytes, &mut off, 16)?);
        let mut domain_tag = [0u8; 16];
        domain_tag.copy_from_slice(read_slice(bytes, &mut off, 16)?);
        let mut bf = [0u32; 8];
        for slot in &mut bf {
            *slot = read_u32_le(bytes, &mut off)?;
        }
        let u_len = read_u16_le(bytes, &mut off)? as usize;
        let enc_url = read_slice(bytes, &mut off, u_len)?.to_vec();
        let t_len = read_u16_le(bytes, &mut off)? as usize;
        let enc_title = if t_len > 0 {
            Some(read_slice(bytes, &mut off, t_len)?.to_vec())
        } else {
            None
        };
        pages.push(ParsedPage {
            url_tag,
            domain_tag,
            bf,
            enc_url,
            enc_title,
        });
    }

    // Section 5: Aux Pool
    let pool_count = read_u32_le(bytes, &mut off)? as usize;
    let mut pool = Vec::with_capacity(pool_count);
    for _ in 0..pool_count {
        let b_len = read_u16_le(bytes, &mut off)? as usize;
        pool.push(read_slice(bytes, &mut off, b_len)?);
    }

    Ok(ParsedPsta {
        bytes,
        header: PstaHeader {
            version,
            min_ts,
            max_ts,
            record_count,
            events_offset,
        },
        sources,
        apps,
        titles,
        pages,
        pool,
    })
}

fn read_event_record_id(parsed: &ParsedPsta<'_>, ev_off: usize, flags: u8) -> String {
    if (flags & 0x80) == 0 {
        format_uuid_16(&parsed.bytes[ev_off + 4..ev_off + 20])
    } else {
        let idx = u32::from_le_bytes([
            parsed.bytes[ev_off + 4],
            parsed.bytes[ev_off + 5],
            parsed.bytes[ev_off + 6],
            parsed.bytes[ev_off + 7],
        ]) as usize;
        parsed
            .pool
            .get(idx)
            .map(|b| String::from_utf8_lossy(b).into_owned())
            .unwrap_or_default()
    }
}

#[inline]
fn ev_u16(bytes: &[u8], off: usize) -> u16 {
    u16::from_le_bytes([bytes[off], bytes[off + 1]])
}

#[inline]
fn ev_u32(bytes: &[u8], off: usize) -> u32 {
    u32::from_le_bytes([bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]])
}

#[inline]
fn ev_i64(bytes: &[u8], off: usize) -> i64 {
    let mut arr = [0u8; 8];
    arr.copy_from_slice(&bytes[off..off + 8]);
    i64::from_le_bytes(arr)
}

pub fn read_psta_header(bytes: &[u8]) -> Result<PstaHeader, String> {
    Ok(parse_psta(bytes)?.header)
}

pub fn decode_psta_v1(bytes: &[u8]) -> Result<Vec<PstaRawRecord>, String> {
    let d = parse_psta(bytes)?;
    let count = d.header.record_count as usize;
    let base = d.header.events_offset as usize;
    let mut out = Vec::with_capacity(count);

    for i in 0..count {
        let off = base + i * PSTA_EVENT_STRIDE;
        let kind_code = d.bytes[off];
        let flags = d.bytes[off + 1];
        let src_idx = ev_u16(d.bytes, off + 2) as usize;
        let Some(src) = d.sources.get(src_idx) else {
            continue;
        };
        let record_id = read_event_record_id(&d, off, flags);
        let start_at = ev_i64(d.bytes, off + 20);
        let end_at = ev_i64(d.bytes, off + 28);
        let primary_idx = ev_u32(d.bytes, off + 36);
        let secondary_idx = ev_u32(d.bytes, off + 40);
        let tertiary_idx = ev_u32(d.bytes, off + 44);

        let quality = flags & 0x03;
        let is_continued = (flags >> 2) & 0x01;
        let origin_kind = (flags >> 3) & 0x03;

        match kind_code {
            PSTA_KIND_APP_SESSION => {
                let Some(app) = d.apps.get(primary_idx as usize) else {
                    continue;
                };
                let title = if secondary_idx != PSTA_NONE_U32 {
                    d.titles.get(secondary_idx as usize)
                } else {
                    None
                };
                out.push(PstaRawRecord {
                    kind: "app_session".to_string(),
                    source_id: src.source_id.clone(),
                    os: src.os.clone(),
                    source_browser_tag: src.btag,
                    record_id,
                    start_at,
                    end_at,
                    quality,
                    is_continued,
                    origin_kind: 0,
                    origin_visit_id: None,
                    app_tag: Some(app.app_tag),
                    app_browser_tag: app.btag,
                    enc_app_meta: app.enc_meta.clone(),
                    name_priority: app.priority,
                    title_tag: title.map(|t| t.title_tag),
                    enc_window_title: title.map(|t| t.enc_title.clone()),
                    title_bf: title.map(|t| t.bf),
                    url_tag: None,
                    domain_tag: None,
                    enc_url: None,
                    page_enc_title: None,
                    override_enc_title: None,
                    page_bf: None,
                    text_a: None,
                    text_b: None,
                });
            }
            PSTA_KIND_WEB_SESSION | PSTA_KIND_WEB_VISIT => {
                let Some(page) = d.pages.get(primary_idx as usize) else {
                    continue;
                };
                let override_title = if secondary_idx != PSTA_NONE_U32 {
                    d.pool.get(secondary_idx as usize).map(|b| b.to_vec())
                } else {
                    None
                };
                let visit_id = if kind_code == PSTA_KIND_WEB_VISIT && tertiary_idx != PSTA_NONE_U32 {
                    d.pool
                        .get(tertiary_idx as usize)
                        .map(|b| String::from_utf8_lossy(b).into_owned())
                } else {
                    None
                };
                out.push(PstaRawRecord {
                    kind: if kind_code == PSTA_KIND_WEB_SESSION {
                        "web_session"
                    } else {
                        "web_visit"
                    }
                    .to_string(),
                    source_id: src.source_id.clone(),
                    os: src.os.clone(),
                    source_browser_tag: src.btag,
                    record_id,
                    start_at,
                    end_at,
                    quality,
                    is_continued,
                    origin_kind,
                    origin_visit_id: visit_id,
                    app_tag: None,
                    app_browser_tag: None,
                    enc_app_meta: None,
                    name_priority: 0,
                    title_tag: None,
                    enc_window_title: None,
                    title_bf: None,
                    url_tag: Some(page.url_tag),
                    domain_tag: Some(page.domain_tag),
                    enc_url: Some(page.enc_url.clone()),
                    page_enc_title: page.enc_title.clone(),
                    override_enc_title: override_title,
                    page_bf: Some(page.bf),
                    text_a: None,
                    text_b: None,
                });
            }
            PSTA_KIND_DEVICE_STATE | PSTA_KIND_COLLECTION_GAP => {
                let text_a = if primary_idx != PSTA_NONE_U32 {
                    d.pool
                        .get(primary_idx as usize)
                        .map(|b| String::from_utf8_lossy(b).into_owned())
                } else {
                    None
                };
                let text_b = if secondary_idx != PSTA_NONE_U32 {
                    d.pool
                        .get(secondary_idx as usize)
                        .map(|b| String::from_utf8_lossy(b).into_owned())
                } else {
                    None
                };
                out.push(PstaRawRecord {
                    kind: if kind_code == PSTA_KIND_DEVICE_STATE {
                        "device_state"
                    } else {
                        "collection_gap"
                    }
                    .to_string(),
                    source_id: src.source_id.clone(),
                    os: src.os.clone(),
                    source_browser_tag: src.btag,
                    record_id,
                    start_at,
                    end_at,
                    quality,
                    is_continued,
                    origin_kind: 0,
                    origin_visit_id: None,
                    app_tag: None,
                    app_browser_tag: None,
                    enc_app_meta: None,
                    name_priority: 0,
                    title_tag: None,
                    enc_window_title: None,
                    title_bf: None,
                    url_tag: None,
                    domain_tag: None,
                    enc_url: None,
                    page_enc_title: None,
                    override_enc_title: None,
                    page_bf: None,
                    text_a,
                    text_b,
                });
            }
            _ => {}
        }
    }

    Ok(out)
}

fn decrypt_scoped_str(keyring: &E2eeKeyring, context: &str, ct: &[u8]) -> Option<String> {
    let padded = keyring.decrypt_scoped(context, ct).ok()?;
    let raw = crate::crypto::unpad_utf8_bucket(&padded).ok()?;
    String::from_utf8(raw.to_vec()).ok()
}

fn extract_domain_from_url(raw_url: &str) -> String {
    Url::parse(raw_url)
        .ok()
        .and_then(|u| {
            u.host_str()
                .map(|h| h.trim_end_matches('.').to_ascii_lowercase())
        })
        .unwrap_or_else(|| "unknown".to_string())
}

/// Dictionary-first binary Bloom search + E2EE decryption over a `PSTA v1` archive blob.
/// Decrypts each matching page/title dictionary entry at most ONCE instead of per-visit!
#[allow(clippy::too_many_arguments)]
pub fn search_psta_v1_decrypted(
    bytes: &[u8],
    keyring: &E2eeKeyring,
    from_ms: i64,
    to_ms: i64,
    include_web: bool,
    include_app: bool,
    query: Option<&str>,
    domain: Option<&str>,
    origin_kind_filter: Option<u8>,
    web_limit: usize,
    app_raw_cap: usize,
) -> Result<(Vec<WebVisitRecord>, Vec<CoalescedAppTitleSession>), String> {
    search_psta_with_app_names(
        bytes, keyring, from_ms, to_ms, include_web, include_app, query, domain,
        origin_kind_filter, web_limit, app_raw_cap, &AppNameResolver::default(),
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn search_psta_with_app_names(
    bytes: &[u8],
    keyring: &E2eeKeyring,
    from_ms: i64,
    to_ms: i64,
    include_web: bool,
    include_app: bool,
    query: Option<&str>,
    domain: Option<&str>,
    origin_kind_filter: Option<u8>,
    web_limit: usize,
    app_raw_cap: usize,
    names: &AppNameResolver,
) -> Result<(Vec<WebVisitRecord>, Vec<CoalescedAppTitleSession>), String> {
    let d = parse_psta(bytes)?;
    if d.header.max_ts <= from_ms || d.header.min_ts >= to_ms {
        return Ok((Vec::new(), Vec::new()));
    }

    let (q_bf, _) = keyring.compute_query_bloom(query, domain);
    let has_bf = q_bf.iter().any(|&w| w != 0);
    let q_lower = query
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_lowercase);
    let d_lower = domain
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase());
    let domain_tag_filters: Vec<[u8; 16]> = d_lower
        .as_deref()
        .map(|dom| {
            let mut tags = Vec::with_capacity(2);
            let mut push_tag = |candidate: &str| {
                let hex_tag = keyring.domain_tag_hex(candidate);
                if let Ok(raw) = hex::decode(hex_tag)
                    && raw.len() >= 16
                {
                    let mut arr = [0u8; 16];
                    arr.copy_from_slice(&raw[..16]);
                    if !tags.contains(&arr) {
                        tags.push(arr);
                    }
                }
            };
            push_tag(dom);
            if let Some(bare) = dom.strip_prefix("www.") {
                push_tag(bare);
            } else {
                push_tag(&format!("www.{dom}"));
            }
            tags
        })
        .unwrap_or_default();

    struct DecryptedPageEntry {
        url_tag_hex: String,
        url: String,
        domain: String,
        page_title: Option<String>,
        page_matches_query: bool,
    }

    let mut matching_pages: HashMap<u32, DecryptedPageEntry> = HashMap::new();
    if include_web && web_limit > 0 {
        for (idx, p) in d.pages.iter().enumerate() {
            if !domain_tag_filters.is_empty() && !domain_tag_filters.contains(&p.domain_tag) {
                continue;
            }
            if has_bf && !bf256_matches(&p.bf, &q_bf) {
                continue;
            }
            let url_tag_hex = hex::encode(p.url_tag);
            let Some(url) =
                decrypt_scoped_str(keyring, &format!("v1:page_url:{url_tag_hex}"), &p.enc_url)
            else {
                continue;
            };
            let dom = extract_domain_from_url(&url);
            if let Some(ref dl) = d_lower
                && !crate::web_history::domain_matches_filter(&dom, dl)
            {
                continue;
            }
            let page_title = p.enc_title.as_deref().and_then(|ct| {
                decrypt_scoped_str(keyring, &format!("v1:page_title:{url_tag_hex}"), ct)
            });
            let page_matches_query = match q_lower.as_deref() {
                Some(q) => {
                    let hay_dom = dom.to_lowercase();
                    let hay_title = page_title.as_deref().unwrap_or("").to_lowercase();
                    url_text_matches_query(&url, q) || hay_dom.contains(q) || hay_title.contains(q)
                }
                None => true,
            };
            matching_pages.insert(
                idx as u32,
                DecryptedPageEntry {
                    url_tag_hex,
                    url,
                    domain: dom,
                    page_title,
                    page_matches_query,
                },
            );
        }
    }

    struct DecryptedTitleEntry {
        app_idx: u32,
        window_title: String,
    }

    let mut decrypted_apps: HashMap<u32, Option<AppIngestMetaPlain>> = HashMap::new();
    let mut matching_titles: HashMap<u32, DecryptedTitleEntry> = HashMap::new();
    if include_app && app_raw_cap > 0 && origin_kind_filter != Some(1) {
        for (idx, t) in d.titles.iter().enumerate() {
            if has_bf && !bf256_matches(&t.bf, &q_bf) {
                continue;
            }
            let ttag_hex = hex::encode(t.title_tag);
            let Some(window_title) = decrypt_scoped_str(
                keyring,
                &format!("v1:app_title:{ttag_hex}"),
                &t.enc_title,
            ) else {
                continue;
            };
            matching_titles.insert(
                idx as u32,
                DecryptedTitleEntry {
                    app_idx: t.app_idx,
                    window_title,
                },
            );
        }
    }

    let mut web_hits = Vec::new();
    let mut app_hits = Vec::new();
    let need_web = include_web && !matching_pages.is_empty() && web_limit > 0;
    let has_android = origin_kind_filter != Some(0) && d.sources.iter().any(|s| s.os == "android");
    let need_app = include_app && app_raw_cap > 0 && (has_android || !matching_titles.is_empty());
    let count = d.header.record_count as usize;
    let base = d.header.events_offset as usize;

    for i in (0..count).rev() {
        let web_done = !need_web || web_hits.len() >= web_limit;
        let app_done = !need_app || app_hits.len() >= app_raw_cap;
        if web_done && app_done {
            break;
        }

        let off = base + i * PSTA_EVENT_STRIDE;
        let kind_code = d.bytes[off];

        if kind_code == PSTA_KIND_WEB_VISIT && !web_done {
            let page_idx = ev_u32(d.bytes, off + 36);
            let Some(page) = matching_pages.get(&page_idx) else {
                continue;
            };
            let vt = ev_i64(d.bytes, off + 20);
            if vt < from_ms || vt >= to_ms {
                continue;
            }
            let flags = d.bytes[off + 1];
            let visit_idx = ev_u32(d.bytes, off + 44);
            let origin_visit_id = d
                .pool
                .get(visit_idx as usize)
                .and_then(|id| std::str::from_utf8(id).ok());
            let origin_kind = if origin_visit_id == Some("android_share") {
                1
            } else {
                (flags >> 3) & 0x03
            };
            if let Some(ok_filter) = origin_kind_filter
                && origin_kind != ok_filter
            {
                continue;
            }
            let Some(src) = d.sources.get(ev_u16(d.bytes, off + 2) as usize) else {
                continue;
            };
            let secondary_idx = ev_u32(d.bytes, off + 40);
            let eff_title = if secondary_idx != PSTA_NONE_U32 {
                d.pool
                    .get(secondary_idx as usize)
                    .and_then(|ct| {
                        decrypt_scoped_str(
                            keyring,
                            &format!("v1:page_title:{}", page.url_tag_hex),
                            ct,
                        )
                    })
                    .or_else(|| page.page_title.clone())
            } else {
                page.page_title.clone()
            };

            if !page.page_matches_query
                && let Some(ref q) = q_lower
            {
                let hay = eff_title.as_deref().unwrap_or("").to_lowercase();
                if !hay.contains(q) {
                    continue;
                }
            }

            web_hits.push(WebVisitRecord {
                record_id: read_event_record_id(&d, off, flags),
                source_id: src.source_id.clone(),
                url: page.url.clone(),
                domain: page.domain.clone(),
                title: eff_title,
                visited_at: vt,
                origin_kind,
                origin_visit_id: origin_visit_id.map(str::to_owned),
            });
        } else if kind_code == PSTA_KIND_APP_SESSION && !app_done {
            let s_at = ev_i64(d.bytes, off + 20);
            let e_at = ev_i64(d.bytes, off + 28);
            if e_at <= from_ms || s_at >= to_ms {
                continue;
            }
            let Some(src) = d.sources.get(ev_u16(d.bytes, off + 2) as usize) else {
                continue;
            };
            let android = src.os == "android";
            if origin_kind_filter.is_some_and(|k| k != u8::from(android)) {
                continue;
            }
            let app_idx = ev_u32(d.bytes, off + 36);
            let title_idx = ev_u32(d.bytes, off + 40);
            let window_title = match matching_titles.get(&title_idx) {
                Some(t) if t.app_idx == app_idx => Some(t.window_title.clone()),
                None if android && title_idx == PSTA_NONE_U32 => None,
                _ => continue,
            };
            let Some(app) = d.apps.get(app_idx as usize) else {
                continue;
            };
            // Untitled Android usage references the app dictionary directly.
            let meta = decrypted_apps.entry(app_idx).or_insert_with(|| {
                let scope = format!("v1:app_ingest:{}", hex::encode(app.app_tag));
                let json = decrypt_scoped_str(keyring, &scope, app.enc_meta.as_deref()?)?;
                let meta: AppIngestMetaPlain = serde_json::from_str(&json).ok()?;
                // Check each Android package once, before unrelated sessions consume the cap.
                if android && let Some(q) = &q_lower {
                    let name = names.resolve(&meta.app_key, Some(&meta.name), meta.browser_family.as_deref());
                    if !matches_app_query(&meta.app_key, &name, None, q) {
                        return None;
                    }
                }
                Some(meta)
            });
            let (app_key, observed_app_name, browser_family) = match meta {
                Some(m) => (
                    m.app_key.clone(),
                    observed_name(&m.app_key, &m.name).map(str::to_owned),
                    m.browser_family.clone(),
                ),
                None if window_title.is_some() => (format!("app_tag:{}", hex::encode(app.app_tag)), None, None),
                None => continue,
            };
            let flags = d.bytes[off + 1];
            let dur = (e_at - s_at).max(0);
            app_hits.push(CoalescedAppTitleSession {
                record_id: read_event_record_id(&d, off, flags),
                source_id: src.source_id.clone(),
                os: src.os.clone(),
                app_key,
                observed_app_name,
                browser_family,
                window_title,
                start_at: s_at,
                end_at: e_at,
                active_ms: dur,
            });
        }
    }

    Ok((web_hits, app_hits))
}

/// Decode and decrypt all events in a `PSTA v1` blob overlapping `[from_ms, to_ms)` into
/// `(dedupe_key, plaintext_json_line)` pairs for zero-CPU client-side full export.
pub fn decode_psta_v1_to_plain_ndjson_lines(
    bytes: &[u8],
    keyring: &E2eeKeyring,
    from_ms: i64,
    to_ms: i64,
) -> Result<Vec<(String, String)>, String> {
    let records = decode_psta_v1(bytes)?;
    let mut out = Vec::with_capacity(records.len());

    // Memoize dictionary decryptions across the entire daily blob
    let mut app_cache: HashMap<[u8; 16], AppIngestMetaPlain> = HashMap::new();
    let mut title_cache: HashMap<[u8; 16], String> = HashMap::new();
    let mut page_url_cache: HashMap<[u8; 16], (String, String)> = HashMap::new();

    for r in records {
        let overlaps = if r.kind == "web_visit" {
            r.start_at >= from_ms && r.start_at < to_ms
        } else {
            r.end_at > from_ms && r.start_at < to_ms
        };
        if !overlaps {
            continue;
        }
        let dedupe_key = format!("{}|{}|{}", r.kind, r.source_id, r.record_id);

        match r.kind.as_str() {
            "app_session" => {
                let Some(atag) = r.app_tag else { continue };
                let meta = if let Some(m) = app_cache.get(&atag) {
                    m.clone()
                } else {
                    let Some(ref enc_meta) = r.enc_app_meta else {
                        continue;
                    };
                    let atag_hex = hex::encode(atag);
                    let json = decrypt_scoped_str(
                        keyring,
                        &format!("v1:app_ingest:{atag_hex}"),
                        enc_meta,
                    )
                    .ok_or_else(|| "failed to decrypt app_ingest meta in PSTA".to_string())?;
                    let parsed: AppIngestMetaPlain = serde_json::from_str(&json)
                        .map_err(|e| format!("parse app_ingest meta in PSTA: {e}"))?;
                    app_cache.insert(atag, parsed.clone());
                    parsed
                };
                let window_title = match (r.title_tag, r.enc_window_title.as_deref()) {
                    (Some(ttag), Some(ct)) => {
                        if let Some(cached) = title_cache.get(&ttag) {
                            Some(cached.clone())
                        } else if let Some(dec) = decrypt_scoped_str(
                            keyring,
                            &format!("v1:app_title:{}", hex::encode(ttag)),
                            ct,
                        ) {
                            title_cache.insert(ttag, dec.clone());
                            Some(dec)
                        } else {
                            None
                        }
                    }
                    _ => None,
                };
                let app_name = observed_name(&meta.app_key, &meta.name).map(str::to_owned);
                let line = serde_json::json!({
                    "kind": "app_session",
                    "record_id": r.record_id,
                    "source_id": r.source_id,
                    "os": if meta.os.is_empty() { r.os } else { meta.os },
                    "app_key": meta.app_key,
                    "app_name": app_name,
                    "browser_family": meta.browser_family,
                    "window_title": window_title,
                    "start_at": r.start_at,
                    "end_at": r.end_at,
                    "quality": r.quality,
                    "is_continued": r.is_continued,
                });
                out.push((dedupe_key, line.to_string()));
            }
            "web_session" | "web_visit" => {
                let (Some(utag), Some(ref enc_url)) = (r.url_tag, r.enc_url) else {
                    continue;
                };
                let utag_hex = hex::encode(utag);
                let (url, domain) = if let Some(cached) = page_url_cache.get(&utag) {
                    cached.clone()
                } else {
                    let u = decrypt_scoped_str(
                        keyring,
                        &format!("v1:page_url:{utag_hex}"),
                        enc_url,
                    )
                    .ok_or_else(|| "failed to decrypt page_url in PSTA".to_string())?;
                    let dom = extract_domain_from_url(&u);
                    page_url_cache.insert(utag, (u.clone(), dom.clone()));
                    (u, dom)
                };
                let eff_ct = r
                    .override_enc_title
                    .as_deref()
                    .or(r.page_enc_title.as_deref());
                let title = eff_ct.and_then(|ct| {
                    decrypt_scoped_str(keyring, &format!("v1:page_title:{utag_hex}"), ct)
                });
                let line = if r.kind == "web_session" {
                    serde_json::json!({
                        "kind": "web_session",
                        "record_id": r.record_id,
                        "source_id": r.source_id,
                        "os": r.os,
                        "browser_family": serde_json::Value::Null,
                        "url": url,
                        "domain": domain,
                        "title": title,
                        "start_at": r.start_at,
                        "end_at": r.end_at,
                        "quality": r.quality,
                        "is_continued": r.is_continued,
                    })
                } else {
                    serde_json::json!({
                        "kind": "web_visit",
                        "record_id": r.record_id,
                        "source_id": r.source_id,
                        "os": r.os,
                        "url": url,
                        "domain": domain,
                        "title": title,
                        "visited_at": r.start_at,
                        "origin_kind": r.origin_kind,
                        "origin_visit_id": r.origin_visit_id,
                    })
                };
                out.push((dedupe_key, line.to_string()));
            }
            "device_state" => {
                let line = serde_json::json!({
                    "kind": "device_state",
                    "record_id": r.record_id,
                    "source_id": r.source_id,
                    "os": r.os,
                    "state_kind": r.text_a.unwrap_or_else(|| "power".to_string()),
                    "state": r.text_b.unwrap_or_else(|| "sleep".to_string()),
                    "start_at": r.start_at,
                    "end_at": r.end_at,
                    "quality": r.quality,
                    "is_continued": r.is_continued,
                });
                out.push((dedupe_key, line.to_string()));
            }
            "collection_gap" => {
                let line = serde_json::json!({
                    "kind": "collection_gap",
                    "record_id": r.record_id,
                    "source_id": r.source_id,
                    "os": r.os,
                    "stream_kind": r.text_a.unwrap_or_else(|| "all".to_string()),
                    "reason": r.text_b.unwrap_or_else(|| "unknown".to_string()),
                    "start_at": r.start_at,
                    "end_at": r.end_at,
                    "quality": r.quality,
                    "is_continued": r.is_continued,
                });
                out.push((dedupe_key, line.to_string()));
            }
            _ => {}
        }
    }

    Ok(out)
}

/// Reference `PSTA v1` encoder in Rust (mirrors `encodePstaV1` in `services/api/src/psta.ts`).
pub fn encode_psta_v1(records_input: &[PstaRawRecord]) -> Vec<u8> {
    let mut sorted = records_input.to_vec();
    sorted.sort_by_key(|r| r.start_at);

    struct SrcEntry {
        bytes: Vec<u8>,
        os_code: u8,
        btag: Option<[u8; 8]>,
    }
    struct AppEntry {
        app_tag: [u8; 16],
        btag: Option<[u8; 8]>,
        priority: u8,
        enc_meta: Option<Vec<u8>>,
    }
    struct TitleEntry {
        title_tag: [u8; 16],
        app_idx: u32,
        bf: [u32; 8],
        enc_title: Vec<u8>,
    }
    struct PageEntry {
        url_tag: [u8; 16],
        domain_tag: [u8; 16],
        bf: [u32; 8],
        enc_url: Vec<u8>,
        enc_title: Option<Vec<u8>>,
    }
    struct Ev {
        kind_code: u8,
        flags: u8,
        src_idx: u16,
        uuid16: Option<[u8; 16]>,
        id_pool_idx: u32,
        start_at: i64,
        end_at: i64,
        primary_idx: u32,
        secondary_idx: u32,
        tertiary_idx: u32,
    }

    let mut sources: Vec<SrcEntry> = Vec::new();
    let mut src_map: HashMap<String, u16> = HashMap::new();
    let mut apps: Vec<AppEntry> = Vec::new();
    let mut app_map: HashMap<[u8; 16], u32> = HashMap::new();
    let mut titles: Vec<TitleEntry> = Vec::new();
    let mut title_map: HashMap<[u8; 16], u32> = HashMap::new();
    let mut pages: Vec<PageEntry> = Vec::new();
    let mut page_map: HashMap<[u8; 16], u32> = HashMap::new();
    let mut pool: Vec<Vec<u8>> = Vec::new();
    let mut pool_map: HashMap<(u8, Vec<u8>), u32> = HashMap::new();

    fn intern_pool(
        pool: &mut Vec<Vec<u8>>,
        pool_map: &mut HashMap<(u8, Vec<u8>), u32>,
        tag: u8,
        raw: Option<&[u8]>,
    ) -> u32 {
        let Some(b) = raw.filter(|v| !v.is_empty()) else {
            return PSTA_NONE_U32;
        };
        let key = (tag, b.to_vec());
        if let Some(&idx) = pool_map.get(&key) {
            return idx;
        }
        let idx = pool.len() as u32;
        pool.push(b.to_vec());
        pool_map.insert(key, idx);
        idx
    }

    let mut min_ts = i64::MAX;
    let mut max_ts = 0i64;
    let mut events: Vec<Ev> = Vec::with_capacity(sorted.len());

    for r in &sorted {
        let ev_start = r.start_at;
        let ev_end = if r.kind == "web_visit" {
            ev_start + 1
        } else {
            r.end_at.max(ev_start + 1)
        };
        min_ts = min_ts.min(ev_start);
        max_ts = max_ts.max(ev_end);

        let src_idx = if let Some(&idx) = src_map.get(&r.source_id) {
            if sources[idx as usize].btag.is_none() && r.source_browser_tag.is_some() {
                sources[idx as usize].btag = r.source_browser_tag;
            }
            idx
        } else {
            let idx = sources.len() as u16;
            sources.push(SrcEntry {
                bytes: r.source_id.as_bytes().to_vec(),
                os_code: u8::from(r.os == "android"),
                btag: r.source_browser_tag,
            });
            src_map.insert(r.source_id.clone(), idx);
            idx
        };

        let uuid16 = try_encode_canonical_uuid_16(&r.record_id);
        let id_pool_idx = if uuid16.is_some() {
            0
        } else {
            intern_pool(&mut pool, &mut pool_map, b's', Some(r.record_id.as_bytes()))
        };
        let flags = (r.quality & 0x03)
            | ((r.is_continued & 0x01) << 2)
            | ((r.origin_kind & 0x03) << 3)
            | if uuid16.is_some() { 0 } else { 0x80 };

        match r.kind.as_str() {
            "app_session" => {
                let Some(atag) = r.app_tag else { continue };
                let app_idx = if let Some(&idx) = app_map.get(&atag) {
                    let cur = &mut apps[idx as usize];
                    if cur.btag.is_none() && r.app_browser_tag.is_some() {
                        cur.btag = r.app_browser_tag;
                    }
                    if r.enc_app_meta.is_some()
                        && (cur.enc_meta.is_none() || r.name_priority >= cur.priority)
                    {
                        cur.enc_meta = r.enc_app_meta.clone();
                        cur.priority = cur.priority.max(r.name_priority);
                    }
                    idx
                } else {
                    let idx = apps.len() as u32;
                    apps.push(AppEntry {
                        app_tag: atag,
                        btag: r.app_browser_tag,
                        priority: r.name_priority,
                        enc_meta: r.enc_app_meta.clone(),
                    });
                    app_map.insert(atag, idx);
                    idx
                };

                let title_idx = match (r.title_tag, r.enc_window_title.as_ref()) {
                    (Some(ttag), Some(enc_t)) => {
                        let next_bf = r.title_bf.unwrap_or([0u32; 8]);
                        if let Some(&idx) = title_map.get(&ttag) {
                            for k in 0..8 {
                                titles[idx as usize].bf[k] |= next_bf[k];
                            }
                            idx
                        } else {
                            let idx = titles.len() as u32;
                            titles.push(TitleEntry {
                                title_tag: ttag,
                                app_idx,
                                bf: next_bf,
                                enc_title: enc_t.clone(),
                            });
                            title_map.insert(ttag, idx);
                            idx
                        }
                    }
                    _ => PSTA_NONE_U32,
                };

                events.push(Ev {
                    kind_code: PSTA_KIND_APP_SESSION,
                    flags,
                    src_idx,
                    uuid16,
                    id_pool_idx,
                    start_at: r.start_at,
                    end_at: r.end_at,
                    primary_idx: app_idx,
                    secondary_idx: title_idx,
                    tertiary_idx: PSTA_NONE_U32,
                });
            }
            "web_session" | "web_visit" => {
                let (Some(utag), Some(dtag), Some(enc_url)) =
                    (r.url_tag, r.domain_tag, r.enc_url.as_ref())
                else {
                    continue;
                };
                let next_bf = r.page_bf.unwrap_or([0u32; 8]);
                let cand_title = r
                    .page_enc_title
                    .as_ref()
                    .or(r.override_enc_title.as_ref())
                    .cloned();
                let page_idx = if let Some(&idx) = page_map.get(&utag) {
                    let cur = &mut pages[idx as usize];
                    for k in 0..8 {
                        cur.bf[k] |= next_bf[k];
                    }
                    if cur.enc_title.is_none() && cand_title.is_some() {
                        cur.enc_title = cand_title;
                    }
                    idx
                } else {
                    let idx = pages.len() as u32;
                    pages.push(PageEntry {
                        url_tag: utag,
                        domain_tag: dtag,
                        bf: next_bf,
                        enc_url: enc_url.clone(),
                        enc_title: cand_title,
                    });
                    page_map.insert(utag, idx);
                    idx
                };

                let eff_rec_title = r
                    .override_enc_title
                    .as_deref()
                    .or(r.page_enc_title.as_deref());
                let page_title_ref = pages[page_idx as usize].enc_title.as_deref();
                let override_idx = if eff_rec_title.is_some() && eff_rec_title != page_title_ref {
                    intern_pool(&mut pool, &mut pool_map, b'b', eff_rec_title)
                } else {
                    PSTA_NONE_U32
                };
                let visit_id_idx = if r.kind == "web_visit" {
                    intern_pool(
                        &mut pool,
                        &mut pool_map,
                        b's',
                        r.origin_visit_id.as_deref().map(str::as_bytes),
                    )
                } else {
                    PSTA_NONE_U32
                };

                events.push(Ev {
                    kind_code: if r.kind == "web_session" {
                        PSTA_KIND_WEB_SESSION
                    } else {
                        PSTA_KIND_WEB_VISIT
                    },
                    flags,
                    src_idx,
                    uuid16,
                    id_pool_idx,
                    start_at: r.start_at,
                    end_at: if r.kind == "web_visit" {
                        r.start_at
                    } else {
                        r.end_at
                    },
                    primary_idx: page_idx,
                    secondary_idx: override_idx,
                    tertiary_idx: visit_id_idx,
                });
            }
            "device_state" => {
                let p = intern_pool(
                    &mut pool,
                    &mut pool_map,
                    b's',
                    Some(r.text_a.as_deref().unwrap_or("power").as_bytes()),
                );
                let s = intern_pool(
                    &mut pool,
                    &mut pool_map,
                    b's',
                    Some(r.text_b.as_deref().unwrap_or("sleep").as_bytes()),
                );
                events.push(Ev {
                    kind_code: PSTA_KIND_DEVICE_STATE,
                    flags,
                    src_idx,
                    uuid16,
                    id_pool_idx,
                    start_at: r.start_at,
                    end_at: r.end_at,
                    primary_idx: p,
                    secondary_idx: s,
                    tertiary_idx: PSTA_NONE_U32,
                });
            }
            "collection_gap" => {
                let p = intern_pool(
                    &mut pool,
                    &mut pool_map,
                    b's',
                    Some(r.text_a.as_deref().unwrap_or("all").as_bytes()),
                );
                let s = intern_pool(
                    &mut pool,
                    &mut pool_map,
                    b's',
                    Some(r.text_b.as_deref().unwrap_or("unknown").as_bytes()),
                );
                events.push(Ev {
                    kind_code: PSTA_KIND_COLLECTION_GAP,
                    flags,
                    src_idx,
                    uuid16,
                    id_pool_idx,
                    start_at: r.start_at,
                    end_at: r.end_at,
                    primary_idx: p,
                    secondary_idx: s,
                    tertiary_idx: PSTA_NONE_U32,
                });
            }
            _ => {}
        }
    }

    if events.is_empty() {
        min_ts = 0;
        max_ts = 0;
    }

    let mut out = Vec::with_capacity(256 + events.len() * PSTA_EVENT_STRIDE);
    out.extend_from_slice(&PSTA_MAGIC);
    out.extend_from_slice(&PSTA_VERSION.to_le_bytes());
    out.extend_from_slice(&min_ts.to_le_bytes());
    out.extend_from_slice(&max_ts.to_le_bytes());
    out.extend_from_slice(&(events.len() as u32).to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes()); // placeholder for events_offset at [28..32]

    // Section 1: Sources
    out.extend_from_slice(&(sources.len() as u16).to_le_bytes());
    for s in &sources {
        out.push(s.os_code);
        out.push(u8::from(s.btag.is_some()));
        out.extend_from_slice(&s.btag.unwrap_or([0u8; 8]));
        out.extend_from_slice(&(s.bytes.len() as u16).to_le_bytes());
        out.extend_from_slice(&s.bytes);
    }

    // Section 2: Apps
    out.extend_from_slice(&(apps.len() as u32).to_le_bytes());
    for a in &apps {
        out.extend_from_slice(&a.app_tag);
        out.push(u8::from(a.btag.is_some()));
        out.extend_from_slice(&a.btag.unwrap_or([0u8; 8]));
        out.push(a.priority);
        let meta = a.enc_meta.as_deref().unwrap_or(&[]);
        out.extend_from_slice(&(meta.len() as u16).to_le_bytes());
        out.extend_from_slice(meta);
    }

    // Section 3: Titles
    out.extend_from_slice(&(titles.len() as u32).to_le_bytes());
    for t in &titles {
        out.extend_from_slice(&t.title_tag);
        out.extend_from_slice(&t.app_idx.to_le_bytes());
        for w in &t.bf {
            out.extend_from_slice(&w.to_le_bytes());
        }
        out.extend_from_slice(&(t.enc_title.len() as u16).to_le_bytes());
        out.extend_from_slice(&t.enc_title);
    }

    // Section 4: Pages
    out.extend_from_slice(&(pages.len() as u32).to_le_bytes());
    for p in &pages {
        out.extend_from_slice(&p.url_tag);
        out.extend_from_slice(&p.domain_tag);
        for w in &p.bf {
            out.extend_from_slice(&w.to_le_bytes());
        }
        out.extend_from_slice(&(p.enc_url.len() as u16).to_le_bytes());
        out.extend_from_slice(&p.enc_url);
        let t = p.enc_title.as_deref().unwrap_or(&[]);
        out.extend_from_slice(&(t.len() as u16).to_le_bytes());
        out.extend_from_slice(t);
    }

    // Section 5: Pool
    out.extend_from_slice(&(pool.len() as u32).to_le_bytes());
    for b in &pool {
        out.extend_from_slice(&(b.len() as u16).to_le_bytes());
        out.extend_from_slice(b);
    }

    let events_offset = out.len() as u32;
    out[28..32].copy_from_slice(&events_offset.to_le_bytes());

    // Section 6: Fixed-stride 48-byte events
    for ev in &events {
        out.push(ev.kind_code);
        out.push(ev.flags);
        out.extend_from_slice(&ev.src_idx.to_le_bytes());
        if let Some(u) = ev.uuid16 {
            out.extend_from_slice(&u);
        } else {
            out.extend_from_slice(&ev.id_pool_idx.to_le_bytes());
            out.extend_from_slice(&[0u8; 12]);
        }
        out.extend_from_slice(&ev.start_at.to_le_bytes());
        out.extend_from_slice(&ev.end_at.to_le_bytes());
        out.extend_from_slice(&ev.primary_idx.to_le_bytes());
        out.extend_from_slice(&ev.secondary_idx.to_le_bytes());
        out.extend_from_slice(&ev.tertiary_idx.to_le_bytes());
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use base64::Engine;

    #[test]
    fn psta_v1_roundtrips_and_searches_japanese_and_ascii_e2ee_records() {
        let ring = E2eeKeyring::from_secret(
            "pst_e2ee_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        )
        .unwrap();

        let url = "https://github.com/rust-lang/rust?q=%E7%A2%BA%E5%AE%9A%E7%94%B3%E5%91%8A";
        let dom = "github.com";
        let page_title = "山田太郎のPastracker設計ドキュメント";
        let utag_hex = ring.url_tag_hex(url);
        let dtag_hex = ring.domain_tag_hex(dom);
        let (page_bf, _) = ring.compute_index_bloom(&[url, dom, page_title], &utag_hex);
        let enc_url = URL_SAFE_NO_PAD
            .decode(ring.encrypt_str_b64(&format!("v1:page_url:{utag_hex}"), url).unwrap())
            .unwrap();
        let enc_ptitle = URL_SAFE_NO_PAD
            .decode(
                ring.encrypt_str_b64(&format!("v1:page_title:{utag_hex}"), page_title)
                    .unwrap(),
            )
            .unwrap();

        let mut utag = [0u8; 16];
        utag.copy_from_slice(&hex::decode(&utag_hex).unwrap());
        let mut dtag = [0u8; 16];
        dtag.copy_from_slice(&hex::decode(&dtag_hex).unwrap());

        let app_key = "windows:exe:<pf>/code/code.exe";
        let app_tag_hex = ring.app_tag_hex("windows", app_key);
        let mut atag = [0u8; 16];
        atag.copy_from_slice(&hex::decode(&app_tag_hex).unwrap());
        let enc_app_meta = URL_SAFE_NO_PAD
            .decode(
                ring.encrypt_json_b64(
                    &format!("v1:app_ingest:{app_tag_hex}"),
                    &AppIngestMetaPlain {
                        os: "windows".to_string(),
                        app_key: app_key.to_string(),
                        name: "Visual Studio Code".to_string(),
                        browser_family: None,
                    },
                )
                .unwrap(),
            )
            .unwrap();
        let wt = "cf_analytics.rs - Pastracker - Visual Studio Code";
        let ttag_hex = ring.title_tag_hex(&app_tag_hex, wt);
        let mut ttag = [0u8; 16];
        ttag.copy_from_slice(&hex::decode(&ttag_hex).unwrap());
        let (title_bf, _) = ring.compute_index_bloom(&["Visual Studio Code", wt], &ttag_hex);
        let enc_wt = URL_SAFE_NO_PAD
            .decode(ring.encrypt_str_b64(&format!("v1:app_title:{ttag_hex}"), wt).unwrap())
            .unwrap();

        let recs = vec![
            PstaRawRecord {
                kind: "app_session".to_string(),
                source_id: "src-win-1".to_string(),
                os: "windows".to_string(),
                source_browser_tag: None,
                record_id: "01234567-89ab-4cde-8f01-23456789abcd".to_string(),
                start_at: 1_700_000_000_000,
                end_at: 1_700_000_060_000,
                quality: 0,
                is_continued: 0,
                origin_kind: 0,
                origin_visit_id: None,
                app_tag: Some(atag),
                app_browser_tag: None,
                enc_app_meta: Some(enc_app_meta),
                name_priority: 1,
                title_tag: Some(ttag),
                enc_window_title: Some(enc_wt),
                title_bf: Some(title_bf),
                url_tag: None,
                domain_tag: None,
                enc_url: None,
                page_enc_title: None,
                override_enc_title: None,
                page_bf: None,
                text_a: None,
                text_b: None,
            },
            PstaRawRecord {
                kind: "web_visit".to_string(),
                source_id: "src-ext-1".to_string(),
                os: "windows".to_string(),
                source_browser_tag: None,
                record_id: "custom-non-uuid-visit-1".to_string(),
                start_at: 1_700_000_010_000,
                end_at: 1_700_000_010_000,
                quality: 0,
                is_continued: 0,
                origin_kind: 0,
                origin_visit_id: Some("42".to_string()),
                app_tag: None,
                app_browser_tag: None,
                enc_app_meta: None,
                name_priority: 0,
                title_tag: None,
                enc_window_title: None,
                title_bf: None,
                url_tag: Some(utag),
                domain_tag: Some(dtag),
                enc_url: Some(enc_url),
                page_enc_title: Some(enc_ptitle),
                override_enc_title: None,
                page_bf: Some(page_bf),
                text_a: None,
                text_b: None,
            },
        ];

        let blob = encode_psta_v1(&recs);
        assert_eq!(&blob[0..4], b"PSTA");

        // Zero plaintext leakage invariant on binary PSTA container
        let lossy = String::from_utf8_lossy(&blob);
        assert!(!lossy.contains("github.com"));
        assert!(!lossy.contains("山田太郎"));
        assert!(!lossy.contains("Visual Studio Code"));

        let decoded = decode_psta_v1(&blob).unwrap();
        assert_eq!(decoded.len(), 2);
        assert_eq!(decoded[0].record_id, "01234567-89ab-4cde-8f01-23456789abcd");
        assert_eq!(decoded[1].record_id, "custom-non-uuid-visit-1");

        let (web_hits, app_hits) = search_psta_v1_decrypted(
            &blob,
            &ring,
            1_700_000_000_000,
            1_700_000_100_000,
            true,
            true,
            Some("確定申告"),
            None,
            None,
            50,
            200,
        )
        .unwrap();
        assert_eq!(web_hits.len(), 1);
        assert_eq!(web_hits[0].domain, "github.com");
        assert_eq!(web_hits[0].origin_visit_id.as_deref(), Some("42"));
        assert_eq!(app_hits.len(), 0);

        let (web_hits2, app_hits2) = search_psta_v1_decrypted(
            &blob,
            &ring,
            1_700_000_000_000,
            1_700_000_100_000,
            true,
            true,
            Some("cf_analytics"),
            None,
            None,
            50,
            200,
        )
        .unwrap();
        assert_eq!(web_hits2.len(), 0);
        assert_eq!(app_hits2.len(), 1);
        assert_eq!(app_hits2[0].app_key, app_key);

        let lines = decode_psta_v1_to_plain_ndjson_lines(
            &blob,
            &ring,
            1_700_000_000_000,
            1_700_000_100_000,
        )
        .unwrap();
        assert_eq!(lines.len(), 2);
    }
}
