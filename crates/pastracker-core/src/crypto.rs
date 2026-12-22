//! Zero-Knowledge E2EE & Two-Tier Keyed Bloom Filter Engine.
//!
//! Cryptographic construction:
//! - Key derivation: HKDF-SHA256 from a 256-bit master secret (`pst_e2ee_<64hex>`) or passphrase
//!   into domain-separated subkeys (`k_enc`, `k_tag`, `k_nonce`, `k_bf`, `k_pad`, `key_id`).
//! - Entity dictionary tags: 128-bit truncated HMAC-SHA256 (`app_tag`, `domain_tag`, `url_tag`,
//!   `title_tag`) and 64-bit `browser_tag` for zero-knowledge D1 deduplication & Cron health rules.
//! - Authenticated encryption: `AES-256-GCM-SIV` (RFC 8452 Nonce Misuse-Resistant AEAD) with
//!   context-derived 96-bit synthetic nonces and context AAD binding (0-byte stored nonce overhead,
//!   16-byte authentication tag, ciphertext-swapping tamper detection, idempotent retry safety).
//! - Encrypted search:
//!   1. Row-level 256-bit Keyed Bloom Filter (`[u32; 8]`, 32 bytes) with minimum-density noise
//!      padding (`MIN_BF256_BITS = 40`).
//!   2. Daily R2 partition-level 32,768-bit (4 KB) summary Bloom Filter bit indices (`pbits`,
//!      padded once per partition rather than per row) for >99% cold partition pruning without R2 GETs.

use aes_gcm_siv::aead::{Aead, KeyInit, Payload};
use aes_gcm_siv::{Aes256GcmSiv, Nonce};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use serde::de::DeserializeOwned;
use serde::Serialize;
use sha2::{Digest, Sha256};
use uuid::Uuid;

type HmacSha256 = Hmac<Sha256>;

pub const MASTER_KEY_PREFIX: &str = "pst_e2ee_";
pub const MIN_BF256_BITS: u32 = 40;
pub const PARTITION_BF_BYTES: usize = 4096; // 32,768 bits (4 KB)
pub const PARTITION_BF_MASK: u16 = 0x7fff;
pub const MAX_APP_ICON_PNG_BYTES: usize = 16 * 1024;
const APP_ICON_ENVELOPE_MAGIC: &[u8; 4] = b"PSI\x01";
const APP_ICON_BUCKET_STEP: usize = 256;

/// Verify that raw bytes are a bounded, complete PNG image.
pub fn is_valid_png_bytes(bytes: &[u8]) -> bool {
    bytes.len() >= 32
        && bytes.len() <= MAX_APP_ICON_PNG_BYTES
        && bytes.starts_with(b"\x89PNG\r\n\x1a\n")
        && bytes.ends_with(b"IEND\xaeB\x60\x82")
}

#[derive(Clone)]
pub struct E2eeKeyring {
    k_enc: [u8; 32],
    k_tag: [u8; 32],
    k_nonce: [u8; 32],
    k_bf: [u8; 32],
    k_pad: [u8; 32],
    key_id_hex: String,
}

impl core::fmt::Debug for E2eeKeyring {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.debug_struct("E2eeKeyring")
            .field("key_id", &self.key_id_hex)
            .finish_non_exhaustive()
    }
}

impl E2eeKeyring {
    /// Generate a fresh 256-bit cryptographically random master key (`pst_e2ee_<64hex>`).
    /// Condenses 3 OS-CSPRNG UUIDv4 values (366 bits of OS entropy) through SHA-256 for uniform 256-bit entropy.
    pub fn generate_master_key() -> String {
        let mut hasher = Sha256::new();
        hasher.update(Uuid::new_v4().as_bytes());
        hasher.update(Uuid::new_v4().as_bytes());
        hasher.update(Uuid::new_v4().as_bytes());
        let digest = hasher.finalize();
        format!("{MASTER_KEY_PREFIX}{}", hex::encode(digest))
    }

    /// Derive domain-separated subkeys from either a `pst_e2ee_<64hex>` / `<64hex>` raw key
    /// or a user-supplied passphrase (at least 8 characters).
    pub fn from_secret(secret: &str) -> Result<Self, String> {
        let trimmed = secret.trim();
        if trimmed.is_empty() {
            return Err("E2EE マスターキーが未設定です。".to_string());
        }

        let raw_candidate = trimmed.strip_prefix(MASTER_KEY_PREFIX).unwrap_or(trimmed);
        let hk = if raw_candidate.len() == 64 && raw_candidate.bytes().all(|b| b.is_ascii_hexdigit())
        {
            let raw_bytes =
                hex::decode(raw_candidate).map_err(|e| format!("invalid hex master key: {e}"))?;
            Hkdf::<Sha256>::new(Some(b"pastracker-e2ee-v1-raw"), &raw_bytes)
        } else {
            if trimmed.chars().count() < 8 {
                return Err("E2EE マスターキーは8文字以上、または pst_e2ee_ 形式で指定してください。".to_string());
            }
            Hkdf::<Sha256>::new(Some(b"pastracker-e2ee-v1-passphrase"), trimmed.as_bytes())
        };

        let mut k_enc = [0u8; 32];
        let mut k_tag = [0u8; 32];
        let mut k_nonce = [0u8; 32];
        let mut k_bf = [0u8; 32];
        let mut k_pad = [0u8; 32];
        let mut key_id = [0u8; 8];

        hk.expand(b"pastracker/v1/aead-gcm-siv", &mut k_enc)
            .map_err(|_| "hkdf expand k_enc failed".to_string())?;
        hk.expand(b"pastracker/v1/entity-tag", &mut k_tag)
            .map_err(|_| "hkdf expand k_tag failed".to_string())?;
        hk.expand(b"pastracker/v1/synthetic-nonce", &mut k_nonce)
            .map_err(|_| "hkdf expand k_nonce failed".to_string())?;
        hk.expand(b"pastracker/v1/bloom-token", &mut k_bf)
            .map_err(|_| "hkdf expand k_bf failed".to_string())?;
        hk.expand(b"pastracker/v1/bloom-pad", &mut k_pad)
            .map_err(|_| "hkdf expand k_pad failed".to_string())?;
        hk.expand(b"pastracker/v1/key-id", &mut key_id)
            .map_err(|_| "hkdf expand key_id failed".to_string())?;

        Ok(Self {
            k_enc,
            k_tag,
            k_nonce,
            k_bf,
            k_pad,
            key_id_hex: hex::encode(key_id),
        })
    }

    /// Public 16-char hex fingerprint so users can verify all devices share the exact same key.
    pub fn key_id_hex(&self) -> &str {
        &self.key_id_hex
    }

    // ---------- Zero-Knowledge Dictionary Tags (128-bit / 32-char hex) ----------

    pub fn app_tag_hex(&self, os: &str, app_key: &str) -> String {
        let norm_os = os.trim().to_ascii_lowercase();
        let norm_key = app_key.trim().to_ascii_lowercase();
        let msg = format!("app:{norm_os}:{norm_key}");
        hex::encode(&hmac_sha256(&self.k_tag, msg.as_bytes())[..16])
    }

    pub fn domain_tag_hex(&self, domain: &str) -> String {
        let norm_dom = normalize_domain_str(domain);
        let msg = format!("domain:{norm_dom}");
        hex::encode(&hmac_sha256(&self.k_tag, msg.as_bytes())[..16])
    }

    pub fn url_tag_hex(&self, url: &str) -> String {
        let msg = format!("url:{url}");
        hex::encode(&hmac_sha256(&self.k_tag, msg.as_bytes())[..16])
    }

    pub fn title_tag_hex(&self, app_tag_hex: &str, window_title: &str) -> String {
        let msg = format!("app_title:{app_tag_hex}:{window_title}");
        hex::encode(&hmac_sha256(&self.k_tag, msg.as_bytes())[..16])
    }

    /// 64-bit / 16-char hex tag for zero-knowledge Cron browser cross-source mismatch detection.
    pub fn browser_tag_hex(&self, browser_family: &str) -> String {
        let norm_bf = browser_family.trim().to_ascii_lowercase();
        let msg = format!("browser:{norm_bf}");
        hex::encode(&hmac_sha256(&self.k_tag, msg.as_bytes())[..8])
    }

    // ---------- Context-Bound AES-256-GCM-SIV (Zero Stored Nonce) ----------

    pub fn encrypt_scoped(&self, context: &str, plaintext: &[u8]) -> Result<Vec<u8>, String> {
        let ctx_bytes = context.as_bytes();
        let nonce_mac = hmac_sha256(&self.k_nonce, ctx_bytes);
        let nonce = Nonce::from_slice(&nonce_mac[..12]);
        let cipher = Aes256GcmSiv::new_from_slice(&self.k_enc)
            .map_err(|_| "invalid AES-256-GCM-SIV key".to_string())?;
        cipher
            .encrypt(
                nonce,
                Payload {
                    msg: plaintext,
                    aad: ctx_bytes,
                },
            )
            .map_err(|_| "AES-256-GCM-SIV encrypt failed".to_string())
    }

    pub fn decrypt_scoped(&self, context: &str, ciphertext: &[u8]) -> Result<Vec<u8>, String> {
        if ciphertext.len() < 16 {
            return Err("ciphertext shorter than 16-byte authentication tag".to_string());
        }
        let ctx_bytes = context.as_bytes();
        let nonce_mac = hmac_sha256(&self.k_nonce, ctx_bytes);
        let nonce = Nonce::from_slice(&nonce_mac[..12]);
        let cipher = Aes256GcmSiv::new_from_slice(&self.k_enc)
            .map_err(|_| "invalid AES-256-GCM-SIV key".to_string())?;
        cipher
            .decrypt(
                nonce,
                Payload {
                    msg: ciphertext,
                    aad: ctx_bytes,
                },
            )
            .map_err(|_| "E2EE 復号失敗（マスターキーが異なるかデータが改ざんされています）".to_string())
    }

    pub fn encrypt_b64(&self, context: &str, plaintext: &[u8]) -> Result<String, String> {
        let ct = self.encrypt_scoped(context, plaintext)?;
        Ok(URL_SAFE_NO_PAD.encode(ct))
    }

    pub fn decrypt_b64(&self, context: &str, ciphertext_b64: &str) -> Result<Vec<u8>, String> {
        let ct = URL_SAFE_NO_PAD
            .decode(ciphertext_b64.trim())
            .map_err(|e| format!("invalid base64url ciphertext: {e}"))?;
        self.decrypt_scoped(context, &ct)
    }

    pub fn encrypt_str_b64(&self, context: &str, text: &str) -> Result<String, String> {
        let padded = pad_utf8_bucket(text.as_bytes());
        self.encrypt_b64(context, &padded)
    }

    pub fn decrypt_str_b64(&self, context: &str, ciphertext_b64: &str) -> Result<String, String> {
        let bytes = self.decrypt_b64(context, ciphertext_b64)?;
        let raw = unpad_utf8_bucket(&bytes)?;
        String::from_utf8(raw.to_vec()).map_err(|e| format!("invalid utf8 after decrypt: {e}"))
    }

    pub fn encrypt_json_b64<T: Serialize>(&self, context: &str, val: &T) -> Result<String, String> {
        let json = serde_json::to_string(val).map_err(|e| format!("serialize meta: {e}"))?;
        self.encrypt_str_b64(context, &json)
    }

    pub fn decrypt_json_b64<T: DeserializeOwned>(
        &self,
        context: &str,
        ciphertext_b64: &str,
    ) -> Result<T, String> {
        let json = self.decrypt_str_b64(context, ciphertext_b64)?;
        serde_json::from_str(&json).map_err(|e| format!("deserialize decrypted meta: {e}"))
    }

    /// Encrypt a bounded PNG app icon together with its canonical `app_key` using
    /// 256-byte bucket padding and context-bound AES-256-GCM-SIV.
    pub fn encrypt_app_icon_b64(
        &self,
        app_tag: &str,
        icon_updated_at: i64,
        app_key: &str,
        png_bytes: &[u8],
    ) -> Result<String, String> {
        let trimmed_key = app_key.trim();
        if trimmed_key.is_empty() || trimmed_key.len() > 512 {
            return Err("invalid app_key length for icon".to_string());
        }
        if !is_valid_png_bytes(png_bytes) {
            return Err("invalid or oversized PNG app icon".to_string());
        }
        let key_bytes = trimmed_key.as_bytes();
        let raw_len = 4 + 2 + 4 + key_bytes.len() + png_bytes.len();
        let padded_len = raw_len.div_ceil(APP_ICON_BUCKET_STEP) * APP_ICON_BUCKET_STEP;
        let mut plain = vec![0u8; padded_len];
        plain[0..4].copy_from_slice(APP_ICON_ENVELOPE_MAGIC);
        plain[4..6].copy_from_slice(&(key_bytes.len() as u16).to_be_bytes());
        plain[6..10].copy_from_slice(&(png_bytes.len() as u32).to_be_bytes());
        plain[10..10 + key_bytes.len()].copy_from_slice(key_bytes);
        plain[10 + key_bytes.len()..raw_len].copy_from_slice(png_bytes);
        let ctx = format!("v1:app_icon:{app_tag}:{icon_updated_at}");
        self.encrypt_b64(&ctx, &plain)
    }

    /// Decrypt and authenticate a synced PNG app icon, verifying that its embedded
    /// `app_key` matches `app_tag` and that the payload is a valid bounded PNG.
    pub fn decrypt_app_icon_b64(
        &self,
        app_tag: &str,
        icon_updated_at: i64,
        ciphertext_b64: &str,
    ) -> Result<(String, Vec<u8>), String> {
        let ctx = format!("v1:app_icon:{app_tag}:{icon_updated_at}");
        let plain = self.decrypt_b64(&ctx, ciphertext_b64)?;
        if plain.len() < 10
            || plain.len() % APP_ICON_BUCKET_STEP != 0
            || &plain[0..4] != APP_ICON_ENVELOPE_MAGIC
        {
            return Err("invalid encrypted app icon envelope".to_string());
        }
        let key_len = u16::from_be_bytes([plain[4], plain[5]]) as usize;
        let png_len = u32::from_be_bytes([plain[6], plain[7], plain[8], plain[9]]) as usize;
        if key_len == 0 || key_len > 512 || png_len > MAX_APP_ICON_PNG_BYTES {
            return Err("invalid app icon header bounds".to_string());
        }
        let raw_end = 10usize
            .checked_add(key_len)
            .and_then(|n| n.checked_add(png_len))
            .ok_or_else(|| "app icon envelope overflow".to_string())?;
        if raw_end > plain.len() {
            return Err("truncated app icon envelope".to_string());
        }
        if plain[raw_end..].iter().any(|&b| b != 0) {
            return Err("non-zero app icon envelope padding".to_string());
        }
        let app_key = String::from_utf8(plain[10..10 + key_len].to_vec())
            .map_err(|e| format!("invalid utf8 app_key in icon: {e}"))?;
        let eff_os = if app_key.starts_with("android:") {
            "android"
        } else {
            "windows"
        };
        if self.app_tag_hex(eff_os, &app_key) != app_tag {
            return Err("app icon app_tag mismatch".to_string());
        }
        let png_bytes = plain[10 + key_len..raw_end].to_vec();
        if !is_valid_png_bytes(&png_bytes) {
            return Err("decrypted app icon is not a valid PNG".to_string());
        }
        Ok((app_key, png_bytes))
    }

    // ---------- Two-Tier Keyed Bloom Filter ----------

    /// Compute padded 256-bit row Bloom Filter (`[u32; 8]`) and Base64url-encoded `u16` LE
    /// partition bit indices (`0..32768`) for an indexed page or window title.
    /// Note: partition Bloom Filters are padded once per daily partition on the Worker rather
    /// than padding 48 fake bits per row (which previously saturated partition BFs).
    pub fn compute_index_bloom(
        &self,
        texts: &[&str],
        pad_context: &str,
    ) -> ([u32; 8], String) {
        let tokens = extract_search_tokens(texts);
        let mut bf = [0u32; 8];
        let mut pbits: Vec<u16> = Vec::with_capacity(tokens.len() * 3);

        for tok in &tokens {
            let mac = hmac_sha256(&self.k_bf, tok.as_bytes());
            for &byte_idx in &[0usize, 1, 2] {
                let bit = mac[byte_idx] as usize;
                bf[bit >> 5] |= 1u32 << (bit & 31);
            }
            let p0 = u16::from_le_bytes([mac[3], mac[4]]) & PARTITION_BF_MASK;
            let p1 = u16::from_le_bytes([mac[5], mac[6]]) & PARTITION_BF_MASK;
            let p2 = u16::from_le_bytes([mac[7], mac[8]]) & PARTITION_BF_MASK;
            pbits.push(p0);
            pbits.push(p1);
            pbits.push(p2);
        }

        // Minimum-density noise padding for 256-bit row Bloom Filter
        let mut ctr = 0u32;
        while popcount_bf256(&bf) < MIN_BF256_BITS && ctr < 16 {
            let msg = format!("bf256:{pad_context}:{ctr}");
            let pad_mac = hmac_sha256(&self.k_pad, msg.as_bytes());
            for &b in &pad_mac {
                let bit = b as usize;
                bf[bit >> 5] |= 1u32 << (bit & 31);
                if popcount_bf256(&bf) >= MIN_BF256_BITS {
                    break;
                }
            }
            ctr += 1;
        }

        pbits.sort_unstable();
        pbits.dedup();

        let mut raw_le = Vec::with_capacity(pbits.len() * 2);
        for idx in pbits {
            raw_le.extend_from_slice(&idx.to_le_bytes());
        }
        (bf, URL_SAFE_NO_PAD.encode(raw_le))
    }

    /// Compute unpadded query bitmask (`[u32; 8]`) and partition bit positions (`Vec<u16>`)
    /// from user search query & optional domain filter. Guaranteed 0% false negatives.
    pub fn compute_query_bloom(&self, query: Option<&str>, domain: Option<&str>) -> ([u32; 8], Vec<u16>) {
        let mut inputs: Vec<&str> = Vec::new();
        if let Some(q) = query.map(str::trim).filter(|s| !s.is_empty()) {
            inputs.push(q);
        }
        if let Some(d) = domain.map(str::trim).filter(|s| !s.is_empty()) {
            inputs.push(d);
        }
        if inputs.is_empty() {
            return ([0u32; 8], Vec::new());
        }

        let tokens = extract_search_tokens(&inputs);
        let mut bf = [0u32; 8];
        let mut pbits: Vec<u16> = Vec::with_capacity(tokens.len() * 3);

        for tok in &tokens {
            let mac = hmac_sha256(&self.k_bf, tok.as_bytes());
            for &byte_idx in &[0usize, 1, 2] {
                let bit = mac[byte_idx] as usize;
                bf[bit >> 5] |= 1u32 << (bit & 31);
            }
            pbits.push(u16::from_le_bytes([mac[3], mac[4]]) & PARTITION_BF_MASK);
            pbits.push(u16::from_le_bytes([mac[5], mac[6]]) & PARTITION_BF_MASK);
            pbits.push(u16::from_le_bytes([mac[7], mac[8]]) & PARTITION_BF_MASK);
        }
        pbits.sort_unstable();
        pbits.dedup();
        (bf, pbits)
    }
}

pub fn normalize_domain_str(domain: &str) -> String {
    domain.trim().trim_end_matches('.').to_ascii_lowercase()
}

/// Stepped length-hiding bucket schedule (32B steps up to 128B, 64B steps above 128B).
/// Hides exact character/byte counts in cloud DBs while keeping short-string overhead minimal.
pub fn padded_bucket_size(raw_len: usize) -> usize {
    let min_len = raw_len + 1;
    let step = if min_len <= 128 { 32 } else { 64 };
    min_len.div_ceil(step) * step
}

/// Deterministic ISO/IEC 7816-4 bucket padding (`raw || 0x80 || 0x00*`).
pub fn pad_utf8_bucket(raw: &[u8]) -> Vec<u8> {
    let total = padded_bucket_size(raw.len());
    let mut buf = vec![0u8; total];
    buf[..raw.len()].copy_from_slice(raw);
    buf[raw.len()] = 0x80;
    buf
}

pub fn unpad_utf8_bucket(bytes: &[u8]) -> Result<&[u8], String> {
    if bytes.len() < 32 || !bytes.len().is_multiple_of(32) {
        return Err("invalid padded utf8 envelope length".to_string());
    }
    let mut end = bytes.len();
    while end > 0 && bytes[end - 1] == 0 {
        end -= 1;
    }
    if end == 0 || bytes[end - 1] != 0x80 {
        return Err("invalid padded utf8 envelope delimiter".to_string());
    }
    Ok(&bytes[..end - 1])
}

pub fn popcount_bf256(bf: &[u32; 8]) -> u32 {
    bf.iter().map(|w| w.count_ones()).sum()
}

pub fn bf256_matches(row_bf: &[u32; 8], query_bf: &[u32; 8]) -> bool {
    for i in 0..8 {
        if (row_bf[i] & query_bf[i]) != query_bf[i] {
            return false;
        }
    }
    true
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    let mut mac = <HmacSha256 as Mac>::new_from_slice(key).expect("HMAC accepts any key length");
    mac.update(data);
    let bytes = mac.finalize().into_bytes();
    let mut out = [0u8; 32];
    out.copy_from_slice(&bytes);
    out
}

fn fold_char(ch: char) -> char {
    if ch.is_ascii_uppercase() {
        return ch.to_ascii_lowercase();
    }
    let u = ch as u32;
    // Fullwidth A-Z -> a-z
    if (0xFF21..=0xFF3A).contains(&u) {
        return char::from_u32(u - 0xFF21 + ('a' as u32)).unwrap_or(ch);
    }
    // Fullwidth a-z -> a-z
    if (0xFF41..=0xFF5A).contains(&u) {
        return char::from_u32(u - 0xFF41 + ('a' as u32)).unwrap_or(ch);
    }
    // Fullwidth 0-9 -> 0-9
    if (0xFF10..=0xFF19).contains(&u) {
        return char::from_u32(u - 0xFF10 + ('0' as u32)).unwrap_or(ch);
    }
    ch
}

fn is_cjk_kanji(ch: char) -> bool {
    let u = ch as u32;
    (0x4E00..=0x9FFF).contains(&u)
        || (0x3400..=0x4DBF).contains(&u)
        || (0xF900..=0xFAFF).contains(&u)
        || (0x20000..=0x2A6DF).contains(&u)
}

fn is_non_ascii_separator(ch: char) -> bool {
    matches!(
        ch,
        '、' | '。'
            | '・'
            | '「'
            | '」'
            | '『'
            | '』'
            | '（'
            | '）'
            | '【'
            | '】'
            | '［'
            | '］'
            | '〈'
            | '〉'
            | '《'
            | '》'
            | '〜'
            | '～'
            | '：'
            | '；'
            | '！'
            | '？'
            | '　'
            | '―'
            | 'ー'
    )
}

/// Extract deterministic search tokens from URLs/titles/queries:
/// - Percent-decodes URL segments so Japanese URL search params (`?q=%E7%A2%BA%E5%AE%9A`) are indexed
/// - Strips `[REDACTED]` / `[EMAIL]` placeholders
/// - ASCII alphanumeric runs of length >= 3 -> all 3-grams (`"a:<3gram>"`)
/// - Non-ASCII CJK/kana runs -> Kanji 1-grams (`"k:<kanji>"`) + adjacent 2-grams (`"c:<c0><c1>"`)
///
/// Subset invariant: for any substring `Q` of `T`, `extract_search_tokens([Q])` is a strict subset
/// of `extract_search_tokens([T])`, guaranteeing 0% false negatives for substring search.
pub fn extract_search_tokens(texts: &[&str]) -> Vec<String> {
    let mut tokens: Vec<String> = Vec::new();

    for &raw in texts {
        if raw.is_empty() {
            continue;
        }
        let decoded = percent_encoding::percent_decode_str(raw)
            .decode_utf8_lossy()
            .replace("[REDACTED]", " ")
            .replace("[EMAIL]", " ");

        let mut ascii_run = String::new();
        let mut cjk_run: Vec<char> = Vec::new();

        let flush_ascii = |run: &mut String, out: &mut Vec<String>| {
            if run.len() >= 3 {
                let bytes = run.as_bytes();
                for i in 0..=(bytes.len() - 3) {
                    if let Ok(sub) = core::str::from_utf8(&bytes[i..i + 3]) {
                        out.push(format!("a:{sub}"));
                    }
                }
            }
            run.clear();
        };

        let flush_cjk = |run: &mut Vec<char>, out: &mut Vec<String>| {
            for &c in run.iter() {
                if is_cjk_kanji(c) {
                    out.push(format!("k:{c}"));
                }
            }
            if run.len() >= 2 {
                for win in run.windows(2) {
                    out.push(format!("c:{}{}", win[0], win[1]));
                }
            }
            run.clear();
        };

        for raw_ch in decoded.chars() {
            // Note: keep Katakana prolonged sound mark 'ー' inside CJK words (e.g. "サーバー")
            let ch = fold_char(raw_ch);
            if ch.is_ascii_lowercase() || ch.is_ascii_digit() {
                flush_cjk(&mut cjk_run, &mut tokens);
                ascii_run.push(ch);
            } else if !ch.is_ascii()
                && !ch.is_whitespace()
                && (!is_non_ascii_separator(ch) || ch == 'ー')
            {
                flush_ascii(&mut ascii_run, &mut tokens);
                cjk_run.push(ch);
            } else {
                flush_ascii(&mut ascii_run, &mut tokens);
                flush_cjk(&mut cjk_run, &mut tokens);
            }
        }
        flush_ascii(&mut ascii_run, &mut tokens);
        flush_cjk(&mut cjk_run, &mut tokens);
    }

    tokens.sort_unstable();
    tokens.dedup();
    tokens
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn master_key_generation_and_derivation_are_deterministic() {
        let k = E2eeKeyring::generate_master_key();
        assert!(k.starts_with(MASTER_KEY_PREFIX));
        assert_eq!(k.len(), MASTER_KEY_PREFIX.len() + 64);

        let r1 = E2eeKeyring::from_secret(&k).unwrap();
        let r2 = E2eeKeyring::from_secret(&k).unwrap();
        assert_eq!(r1.key_id_hex(), r2.key_id_hex());
        assert_eq!(r1.domain_tag_hex("GitHub.com."), r2.domain_tag_hex("github.com"));
    }

    #[test]
    fn context_bound_aes_gcm_siv_roundtrips_hides_length_and_rejects_swapped_context() {
        let ring = E2eeKeyring::from_secret(
            "pst_e2ee_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        )
        .unwrap();
        let plain = "山田太郎さんの面談記録 - 社内コンフィデンシャル";
        let ct = ring.encrypt_str_b64("v1:page_title:abc", plain).unwrap();

        // Stepped bucket length + 16-byte tag overhead (no stored nonce, exact character count hidden)
        let raw_ct = URL_SAFE_NO_PAD.decode(&ct).unwrap();
        assert_eq!(raw_ct.len(), padded_bucket_size(plain.len()) + 16);

        // Different-length strings within the same bucket emit identical ciphertext byte lengths
        let short_a = ring.encrypt_str_b64("v1:page_title:a", "山").unwrap();
        let short_b = ring
            .encrypt_str_b64("v1:page_title:b", "山田太郎_2026メモ")
            .unwrap();
        assert_eq!(
            URL_SAFE_NO_PAD.decode(&short_a).unwrap().len(),
            URL_SAFE_NO_PAD.decode(&short_b).unwrap().len()
        );
        assert_eq!(URL_SAFE_NO_PAD.decode(&short_a).unwrap().len(), 32 + 16);

        // Empty string roundtrips cleanly
        let empty_ct = ring.encrypt_str_b64("v1:page_title:empty", "").unwrap();
        assert_eq!(
            ring.decrypt_str_b64("v1:page_title:empty", &empty_ct).unwrap(),
            ""
        );

        // Deterministic for identical context + plaintext (idempotent retries & title dedup)
        let ct_retry = ring.encrypt_str_b64("v1:page_title:abc", plain).unwrap();
        assert_eq!(ct, ct_retry);

        // Distinct ciphertext for different context even with identical plaintext
        let ct_other_ctx = ring.encrypt_str_b64("v1:page_title:def", plain).unwrap();
        assert_ne!(ct, ct_other_ctx);

        // Valid decrypt
        let dec = ring.decrypt_str_b64("v1:page_title:abc", &ct).unwrap();
        assert_eq!(dec, plain);

        // Swapping ciphertext to another row/context fails authentication
        assert!(ring.decrypt_str_b64("v1:page_title:def", &ct).is_err());

        // Wrong master key fails authentication
        let wrong_ring = E2eeKeyring::from_secret(
            "pst_e2ee_fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210",
        )
        .unwrap();
        assert!(wrong_ring.decrypt_str_b64("v1:page_title:abc", &ct).is_err());
    }

    #[test]
    fn two_tier_bloom_filter_matches_japanese_and_ascii_substrings_with_low_fp() {
        let ring = E2eeKeyring::from_secret("my-strong-sync-passphrase-2026").unwrap();
        let url = "https://docs.google.com/document/d/12345/edit?q=%E7%A2%BA%E5%AE%9A%E7%94%B3%E5%91%8A";
        let title = "山田太郎_2026年度Pastracker設計レビュー - Google ドキュメント";
        let url_tag = ring.url_tag_hex(url);

        let (row_bf, pbits_b64) = ring.compute_index_bloom(&[url, title], &url_tag);
        assert!(popcount_bf256(&row_bf) >= MIN_BF256_BITS);

        let pbits_raw = URL_SAFE_NO_PAD.decode(&pbits_b64).unwrap();
        let mut partition_bf = vec![0u8; PARTITION_BF_BYTES];
        let (pairs, remainder) = pbits_raw.as_chunks::<2>();
        assert!(remainder.is_empty());
        for &pair in pairs {
            let bit = u16::from_le_bytes(pair) as usize;
            partition_bf[bit >> 3] |= 1u8 << (bit & 7);
        }

        // Must match: Japanese substrings, single Kanji, percent-encoded URL query, ASCII middle substring, Katakana with 'ー'
        for q in &[
            "山田太郎",
            "田太",
            "山",
            "確定申告",
            "tracker",
            "ドキュメント",
            "docs.google.com",
        ] {
            let (q_bf, q_pbits) = ring.compute_query_bloom(Some(q), None);
            assert!(bf256_matches(&row_bf, &q_bf), "row BF missed query: {q}");
            let part_hit = q_pbits
                .iter()
                .all(|&b| (partition_bf[(b as usize) >> 3] & (1u8 << (b & 7))) != 0);
            assert!(part_hit, "partition BF missed query: {q}");
        }

        // Unrelated queries should almost certainly be rejected
        let mut false_positives = 0;
        for unrelated in &[
            "確定拠出年金",
            "鈴木一郎",
            "kubernetes",
            "postgresql",
            "医療費控除",
            "cloudflare",
            "androidstudio",
            "visualstudiocode",
        ] {
            let (q_bf, _) = ring.compute_query_bloom(Some(unrelated), None);
            if bf256_matches(&row_bf, &q_bf) {
                false_positives += 1;
            }
        }
        assert!(
            false_positives <= 1,
            "unexpectedly high false positives: {false_positives}"
        );
    }

    #[test]
    fn cross_language_golden_vectors_are_stable() {
        let ring = E2eeKeyring::from_secret(
            "pst_e2ee_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        )
        .unwrap();
        assert_eq!(ring.key_id_hex(), "368b4e1190b83a87");
        assert_eq!(
            ring.domain_tag_hex("GitHub.com."),
            "8ca1c47416a933156b08c4079fdeeb91"
        );
        let url_tag = ring.url_tag_hex("https://github.com/rust-lang/rust");
        assert_eq!(url_tag, "4f175939057320275ec2609b84d4c2b4");
        assert_eq!(
            ring.app_tag_hex("windows", "windows:exe:<pf>/microsoft/edge/application/msedge.exe"),
            "dcf9dcc95a217671128729416ff59dac"
        );
        assert_eq!(ring.browser_tag_hex("Edge"), "82e764971929ead9");
        let ct = ring
            .encrypt_str_b64("v1:page_title:abc", "山田太郎さんの面談記録 - 社内")
            .unwrap();
        assert_eq!(
            ct,
            "JSAQG7cReDaSd58F9_6fBxr9M0hxSlaRL7rGLaLOwQy8CNSA2gD5seaPip-3TkdKN3feR3OVtlqrKrOtdlmdgv7N6pax-_SEF5k2CjTL-aM"
        );
        // Unpadded ciphertexts are strictly rejected
        let raw_unpadded = ring
            .encrypt_b64("v1:page_title:abc", "山田太郎さんの面談記録 - 社内".as_bytes())
            .unwrap();
        assert!(ring.decrypt_str_b64("v1:page_title:abc", &raw_unpadded).is_err());
        let (bf, pbits_b64) = ring.compute_index_bloom(
            &[
                "https://github.com/rust-lang/rust?q=%E7%A2%BA%E5%AE%9A",
                "github.com",
                "山田太郎サーバー設計",
            ],
            &url_tag,
        );
        assert_eq!(
            bf,
            [2295350085, 10529029, 14516231, 155793794, 1762411286, 2147495441, 48366672, 25965800]
        );
        assert_eq!(
            pbits_b64,
            "cAPFA1sFGAc-B30MEg5gEX0UBhXKFjUbxBxjHbkdIB5WHtwe8R98IGchQCSTJCMl3yXkJ28p-CqLLwUw2TDkMoE0wzTINcA3ATnkOV06kDtbPPU8yz0XPtg-rz-WQOBAzUGHRu9G80gbT6VPc1IxU0lTz1PPVG9XQFzAXJpg52LBZNpkJGZXZzlqS2qia-NrEWyvbNBsE22abYtu2W7dbuBzInQzd3Z4sHjIeH96TnzGfaR-"
        );
    }

    #[test]
    fn encrypted_app_icon_roundtrips_pads_and_rejects_tampering() {
        let ring = E2eeKeyring::from_secret(
            "pst_e2ee_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        )
        .unwrap();
        let app_key = "android:jp.ne.paypay.android.app";
        let app_tag = ring.app_tag_hex("android", app_key);
        let updated_at = 1_765_400_000_000i64;
        // Minimal structurally valid PNG envelope for unit testing
        let mut png = Vec::new();
        png.extend_from_slice(b"\x89PNG\r\n\x1a\n");
        png.extend_from_slice(&[0u8; 40]);
        png.extend_from_slice(b"IEND\xaeB\x60\x82");

        let enc = ring
            .encrypt_app_icon_b64(&app_tag, updated_at, app_key, &png)
            .unwrap();
        let raw_ct = URL_SAFE_NO_PAD.decode(&enc).unwrap();
        assert_eq!(raw_ct.len(), APP_ICON_BUCKET_STEP + 16);

        let (dec_key, dec_png) = ring
            .decrypt_app_icon_b64(&app_tag, updated_at, &enc)
            .unwrap();
        assert_eq!(dec_key, app_key);
        assert_eq!(dec_png, png);

        // Wrong timestamp or swapped tag must fail authentication
        assert!(ring.decrypt_app_icon_b64(&app_tag, updated_at + 1, &enc).is_err());
        let other_tag = ring.app_tag_hex("android", "android:com.example.other");
        assert!(ring.decrypt_app_icon_b64(&other_tag, updated_at, &enc).is_err());

        // Non-PNG or oversized bytes must be rejected
        assert!(ring.encrypt_app_icon_b64(&app_tag, updated_at, app_key, b"not-a-png").is_err());
        let mut oversized = vec![0u8; MAX_APP_ICON_PNG_BYTES + 64];
        oversized[..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
        let tail = oversized.len() - 8;
        oversized[tail..].copy_from_slice(b"IEND\xaeB\x60\x82");
        assert!(ring.encrypt_app_icon_b64(&app_tag, updated_at, app_key, &oversized).is_err());
    }
}
