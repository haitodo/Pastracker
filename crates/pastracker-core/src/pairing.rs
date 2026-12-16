//! Zero-Knowledge Multi-Pattern Device Pairing Crypto, URI Codec, and QR Generator/Decoder.
//!
//! Two complementary Zero-Knowledge pairing modes ensure the Cloudflare Worker / D1 NEVER sees
//! plaintext `e2ee_master_key`, Cloudflare Analytics tokens, or Mode B provisioned device tokens:
//!
//! - **Mode A (Invite)**: Registered device generates a random 256-bit `k_pair` (never sent to the
//!   server), encrypts `PairingSecretBundle` with `HKDF-SHA256 + AES-256-GCM-SIV`, uploads ONLY
//!   the ciphertext to `/v1/admin/pairing/invites`, and presents `pastracker://pair?...&k=<k_pair>`
//!   as a QR code + 1-line copyable pairing code.
//!
//! - **Mode B (Reverse-QR Approval for camera-less desktop PCs)**: New device offline-generates an
//!   ephemeral X25519 keypair `(sk_new, pk_new)`, `session_id`, and `poll_secret`, displays
//!   `pastracker://approve?...&p=<pk_new>&h=<SHA256(poll_secret)[0..16]>` plus a 6-digit visual
//!   confirmation code (SAS). Neither `sk_new` nor `poll_secret` leaves the new device's RAM.
//!   Registered smartphone scans the PC monitor, confirms the 6-digit SAS, provisions per-device
//!   tokens, encrypts the entire bundle under `X25519(sk_reg, pk_new)` + `AES-256-GCM-SIV`, and
//!   posts ONLY the ciphertext + `pk_reg` to `/v1/admin/pairing/approvals`.

use aes_gcm_siv::aead::{Aead, KeyInit, Payload};
use aes_gcm_siv::{Aes256GcmSiv, Nonce};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use hkdf::Hkdf;
use qrcode::render::svg;
use qrcode::{Color, EcLevel, QrCode};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use url::Url;
use uuid::Uuid;
use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::Zeroize;

use crate::crypto::{pad_utf8_bucket, unpad_utf8_bucket, E2eeKeyring};
use crate::sync::normalize_cloud_base_url;

pub const PAIRING_PROTOCOL_VERSION: u8 = 1;
const INVITE_HKDF_SALT: &[u8] = b"pastracker-pair-invite-v1";
const INVITE_AAD: &[u8] = b"v1:pair_invite:bundle";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PairingCfMonitorBundle {
    pub account_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub d1_database_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub r2_bucket_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worker_script_name: Option<String>,
    #[serde(default)]
    pub billable_enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PairingSecretBundle {
    pub v: u8,
    pub e2ee_master_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ingest_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_sync_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub day_cutoff_hour: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cf_monitor: Option<PairingCfMonitorBundle>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct QrMatrix {
    pub width: usize,
    pub modules: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ParsedInviteUri {
    pub base_url: String,
    pub session_id: String,
    pub claim_secret: String,
    pub pair_key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ParsedApprovalUri {
    pub session_id: String,
    pub peer_public_key: String,
    pub poll_hash: String,
    pub source_id: String,
    pub os: String,
    pub device_name: String,
    pub confirmation_code: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ParsedPairingUri {
    Invite(ParsedInviteUri),
    Approval(ParsedApprovalUri),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PendingApprovalSession {
    pub session_id: String,
    pub poll_secret: String,
    pub poll_hash: String,
    pub secret_key_b64: String,
    pub public_key_b64: String,
    pub confirmation_code: String,
    pub qr_uri: String,
    pub qr_svg: String,
    pub qr_matrix: QrMatrix,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EncryptedApprovalPayload {
    pub peer_public_key: String,
    pub enc_bundle: String,
}

/// Draw uniform CSPRNG bytes by hashing OS-CSPRNG UUIDv4 entropy blocks via SHA-256.
fn random_bytes_32() -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(Uuid::new_v4().as_bytes());
    h.update(Uuid::new_v4().as_bytes());
    h.update(Uuid::new_v4().as_bytes());
    let digest = h.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

fn random_b64url(len: usize) -> String {
    assert!(len <= 32);
    let mut bytes = random_bytes_32();
    let encoded = URL_SAFE_NO_PAD.encode(&bytes[..len]);
    bytes.zeroize();
    encoded
}

fn decode_exact_32(b64: &str, label: &str) -> Result<[u8; 32], String> {
    let bytes = URL_SAFE_NO_PAD
        .decode(b64.trim())
        .map_err(|_| format!("{label} の形式が不正です。"))?;
    if bytes.len() != 32 {
        return Err(format!("{label} の長さが不正です。"));
    }
    let mut arr = [0u8; 32];
    arr.copy_from_slice(&bytes);
    Ok(arr)
}

fn is_valid_token_chars(s: &str, min_len: usize, max_len: usize) -> bool {
    let len = s.len();
    len >= min_len
        && len <= max_len
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Deterministic 6-digit visual Short Authentication String (SAS) formatted as `123-456`.
pub fn compute_confirmation_code(session_id: &str, pk_new_b64: &str) -> String {
    let mut h = Sha256::new();
    h.update(b"pastracker-sas-v1:");
    h.update(session_id.trim().as_bytes());
    h.update(b":");
    h.update(pk_new_b64.trim().as_bytes());
    let digest = h.finalize();
    let num = u32::from_be_bytes([digest[0], digest[1], digest[2], digest[3]]) % 1_000_000;
    format!("{:03}-{:03}", num / 1000, num % 1000)
}

pub fn compute_poll_hash(poll_secret: &str) -> String {
    let digest = Sha256::digest(poll_secret.trim().as_bytes());
    URL_SAFE_NO_PAD.encode(&digest[..16])
}

// =========================================================================
// Mode A: Registered Device -> New Device (Invite QR / 1-line Pairing Code)
// =========================================================================

pub fn generate_invite_key() -> String {
    random_b64url(32)
}

pub fn encrypt_invite_bundle(
    pair_key_b64: &str,
    bundle: &PairingSecretBundle,
) -> Result<String, String> {
    let _ = E2eeKeyring::from_secret(&bundle.e2ee_master_key)?;
    let mut raw_key = decode_exact_32(pair_key_b64, "ペアリング鍵")?;
    let hk = Hkdf::<Sha256>::new(Some(INVITE_HKDF_SALT), &raw_key);
    raw_key.zeroize();

    let mut k_enc = [0u8; 32];
    let mut nonce_bytes = [0u8; 12];
    hk.expand(b"pastracker/pair/invite/v1/aead", &mut k_enc)
        .map_err(|_| "hkdf expand aead failed".to_string())?;
    hk.expand(b"pastracker/pair/invite/v1/nonce", &mut nonce_bytes)
        .map_err(|_| "hkdf expand nonce failed".to_string())?;

    let json = serde_json::to_string(bundle).map_err(|e| format!("バンドルシリアライズ失敗: {e}"))?;
    let padded = pad_utf8_bucket(json.as_bytes());
    let cipher = Aes256GcmSiv::new_from_slice(&k_enc)
        .map_err(|_| "invalid invite AEAD key".to_string())?;
    let ct = cipher
        .encrypt(
            Nonce::from_slice(&nonce_bytes),
            Payload {
                msg: &padded,
                aad: INVITE_AAD,
            },
        )
        .map_err(|_| "ペアリングバンドルの暗号化に失敗しました。".to_string())?;
    k_enc.zeroize();
    nonce_bytes.zeroize();

    Ok(URL_SAFE_NO_PAD.encode(ct))
}

pub fn decrypt_invite_bundle(
    pair_key_b64: &str,
    enc_bundle_b64: &str,
) -> Result<PairingSecretBundle, String> {
    let mut raw_key = decode_exact_32(pair_key_b64, "ペアリング鍵")?;
    let ct = URL_SAFE_NO_PAD
        .decode(enc_bundle_b64.trim())
        .map_err(|_| "暗号化バンドルの形式が不正です。".to_string())?;
    if ct.len() < 17 {
        raw_key.zeroize();
        return Err("暗号化バンドルが破損しています。".to_string());
    }

    let hk = Hkdf::<Sha256>::new(Some(INVITE_HKDF_SALT), &raw_key);
    raw_key.zeroize();

    let mut k_enc = [0u8; 32];
    let mut nonce_bytes = [0u8; 12];
    hk.expand(b"pastracker/pair/invite/v1/aead", &mut k_enc)
        .map_err(|_| "hkdf expand aead failed".to_string())?;
    hk.expand(b"pastracker/pair/invite/v1/nonce", &mut nonce_bytes)
        .map_err(|_| "hkdf expand nonce failed".to_string())?;

    let cipher = Aes256GcmSiv::new_from_slice(&k_enc)
        .map_err(|_| "invalid invite AEAD key".to_string())?;
    let plain = cipher
        .decrypt(
            Nonce::from_slice(&nonce_bytes),
            Payload {
                msg: &ct,
                aad: INVITE_AAD,
            },
        )
        .map_err(|_| "ペアリングデータの復号に失敗しました（鍵が一致しないか改ざんされています）。".to_string())?;
    k_enc.zeroize();
    nonce_bytes.zeroize();

    let raw = unpad_utf8_bucket(&plain)?;
    let bundle: PairingSecretBundle =
        serde_json::from_slice(raw).map_err(|e| format!("ペアリングデータの解析に失敗しました: {e}"))?;
    let _ = E2eeKeyring::from_secret(&bundle.e2ee_master_key)?;
    Ok(bundle)
}

pub fn build_invite_uri(
    base_url: &str,
    session_id: &str,
    claim_secret: &str,
    pair_key_b64: &str,
) -> Result<String, String> {
    let norm = normalize_cloud_base_url(base_url)
        .ok_or_else(|| "有効なクラウド API URL（https://...）を設定してください。".to_string())?;
    let sid = session_id.trim();
    let sec = claim_secret.trim();
    let key = pair_key_b64.trim();
    if !is_valid_token_chars(sid, 12, 48) || !is_valid_token_chars(sec, 24, 64) {
        return Err("ペアリングセッション情報が不正です。".to_string());
    }
    let _ = decode_exact_32(key, "ペアリング鍵")?;

    let mut u = Url::parse("pastracker://pair").map_err(|e| e.to_string())?;
    u.query_pairs_mut()
        .append_pair("v", &PAIRING_PROTOCOL_VERSION.to_string())
        .append_pair("u", &norm)
        .append_pair("s", sid)
        .append_pair("c", sec)
        .append_pair("k", key);
    Ok(u.into())
}

// =========================================================================
// Mode B: New Device Offline QR -> Registered Smartphone Scans & Approves
// =========================================================================

pub fn create_approval_request(
    source_id: &str,
    os: &str,
    device_name: &str,
) -> Result<PendingApprovalSession, String> {
    let sid = source_id.trim();
    if sid.len() < 6 || sid.len() > 128 {
        return Err("Source ID が不正です。".to_string());
    }
    let norm_os = match os.trim().to_ascii_lowercase().as_str() {
        "windows" => "windows",
        "android" => "android",
        _ => return Err("OS は windows または android である必要があります。".to_string()),
    };
    let clean_name = device_name
        .trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(48)
        .collect::<String>();
    let clean_name = if clean_name.is_empty() {
        if norm_os == "windows" {
            "Windows PC".to_string()
        } else {
            "Android".to_string()
        }
    } else {
        clean_name
    };

    let session_id = random_b64url(12); // 16 chars
    let poll_secret = random_b64url(24); // 32 chars
    let poll_hash = compute_poll_hash(&poll_secret); // 22 chars

    let mut sk_raw = random_bytes_32();
    let secret = StaticSecret::from(sk_raw);
    let public = PublicKey::from(&secret);
    let secret_key_b64 = URL_SAFE_NO_PAD.encode(secret.to_bytes());
    let public_key_b64 = URL_SAFE_NO_PAD.encode(public.as_bytes());
    sk_raw.zeroize();

    let confirmation_code = compute_confirmation_code(&session_id, &public_key_b64);

    let mut u = Url::parse("pastracker://approve").map_err(|e| e.to_string())?;
    u.query_pairs_mut()
        .append_pair("v", &PAIRING_PROTOCOL_VERSION.to_string())
        .append_pair("s", &session_id)
        .append_pair("p", &public_key_b64)
        .append_pair("h", &poll_hash)
        .append_pair("sid", sid)
        .append_pair("os", norm_os)
        .append_pair("n", &clean_name);
    let qr_uri: String = u.into();
    let qr_svg = generate_qr_svg(&qr_uri)?;
    let qr_matrix = generate_qr_matrix(&qr_uri)?;

    Ok(PendingApprovalSession {
        session_id,
        poll_secret,
        poll_hash,
        secret_key_b64,
        public_key_b64,
        confirmation_code,
        qr_uri,
        qr_svg,
        qr_matrix,
    })
}

fn derive_ecdh_aead_material(
    session_id: &str,
    shared_secret: &[u8; 32],
    target_pk: &[u8; 32],
    approver_pk: &[u8; 32],
) -> Result<([u8; 32], [u8; 12]), String> {
    if shared_secret.iter().all(|&b| b == 0) {
        return Err("無効な X25519 公開鍵が検出されました。".to_string());
    }
    let hk = Hkdf::<Sha256>::new(Some(session_id.trim().as_bytes()), shared_secret);
    let mut info_aead = Vec::with_capacity(28 + 64);
    info_aead.extend_from_slice(b"pastracker/pair/ecdh/v1/aead");
    info_aead.extend_from_slice(target_pk);
    info_aead.extend_from_slice(approver_pk);

    let mut info_nonce = Vec::with_capacity(29 + 64);
    info_nonce.extend_from_slice(b"pastracker/pair/ecdh/v1/nonce");
    info_nonce.extend_from_slice(target_pk);
    info_nonce.extend_from_slice(approver_pk);

    let mut k_enc = [0u8; 32];
    let mut nonce = [0u8; 12];
    hk.expand(&info_aead, &mut k_enc)
        .map_err(|_| "hkdf ecdh aead expand failed".to_string())?;
    hk.expand(&info_nonce, &mut nonce)
        .map_err(|_| "hkdf ecdh nonce expand failed".to_string())?;
    Ok((k_enc, nonce))
}

pub fn encrypt_approval_bundle(
    session_id: &str,
    target_pk_b64: &str,
    bundle: &PairingSecretBundle,
) -> Result<EncryptedApprovalPayload, String> {
    let _ = E2eeKeyring::from_secret(&bundle.e2ee_master_key)?;
    if !is_valid_token_chars(session_id.trim(), 12, 48) {
        return Err("セッション ID が不正です。".to_string());
    }
    let target_pk_bytes = decode_exact_32(target_pk_b64, "相手公開鍵")?;
    let target_pk = PublicKey::from(target_pk_bytes);

    let mut sk_raw = random_bytes_32();
    let approver_sk = StaticSecret::from(sk_raw);
    sk_raw.zeroize();
    let approver_pk = PublicKey::from(&approver_sk);

    let shared = approver_sk.diffie_hellman(&target_pk);
    let (mut k_enc, mut nonce_bytes) = derive_ecdh_aead_material(
        session_id,
        shared.as_bytes(),
        &target_pk_bytes,
        approver_pk.as_bytes(),
    )?;

    let json = serde_json::to_string(bundle).map_err(|e| format!("バンドルシリアライズ失敗: {e}"))?;
    let padded = pad_utf8_bucket(json.as_bytes());
    let aad = format!("v1:pair_approval:{}", session_id.trim());
    let cipher = Aes256GcmSiv::new_from_slice(&k_enc)
        .map_err(|_| "invalid approval AEAD key".to_string())?;
    let ct = cipher
        .encrypt(
            Nonce::from_slice(&nonce_bytes),
            Payload {
                msg: &padded,
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| "承認バンドルの暗号化に失敗しました。".to_string())?;
    k_enc.zeroize();
    nonce_bytes.zeroize();

    Ok(EncryptedApprovalPayload {
        peer_public_key: URL_SAFE_NO_PAD.encode(approver_pk.as_bytes()),
        enc_bundle: URL_SAFE_NO_PAD.encode(ct),
    })
}

pub fn decrypt_approval_bundle(
    session_id: &str,
    own_sk_b64: &str,
    peer_pk_b64: &str,
    enc_bundle_b64: &str,
) -> Result<PairingSecretBundle, String> {
    let mut own_sk_bytes = decode_exact_32(own_sk_b64, "端末一時秘密鍵")?;
    let own_sk = StaticSecret::from(own_sk_bytes);
    own_sk_bytes.zeroize();
    let own_pk = PublicKey::from(&own_sk);

    let peer_pk_bytes = decode_exact_32(peer_pk_b64, "承認側公開鍵")?;
    let peer_pk = PublicKey::from(peer_pk_bytes);

    let ct = URL_SAFE_NO_PAD
        .decode(enc_bundle_b64.trim())
        .map_err(|_| "暗号化バンドルの形式が不正です。".to_string())?;
    if ct.len() < 17 {
        return Err("暗号化バンドルが破損しています。".to_string());
    }

    let shared = own_sk.diffie_hellman(&peer_pk);
    let (mut k_enc, mut nonce_bytes) = derive_ecdh_aead_material(
        session_id,
        shared.as_bytes(),
        own_pk.as_bytes(),
        &peer_pk_bytes,
    )?;

    let aad = format!("v1:pair_approval:{}", session_id.trim());
    let cipher = Aes256GcmSiv::new_from_slice(&k_enc)
        .map_err(|_| "invalid approval AEAD key".to_string())?;
    let plain = cipher
        .decrypt(
            Nonce::from_slice(&nonce_bytes),
            Payload {
                msg: &ct,
                aad: aad.as_bytes(),
            },
        )
        .map_err(|_| "承認データの復号に失敗しました（鍵不一致または改ざん）。".to_string())?;
    k_enc.zeroize();
    nonce_bytes.zeroize();

    let raw = unpad_utf8_bucket(&plain)?;
    let bundle: PairingSecretBundle =
        serde_json::from_slice(raw).map_err(|e| format!("承認データの解析に失敗しました: {e}"))?;
    let _ = E2eeKeyring::from_secret(&bundle.e2ee_master_key)?;
    Ok(bundle)
}

// =========================================================================
// Unified URI Parser
// =========================================================================

pub fn parse_pairing_uri(raw: &str) -> Result<ParsedPairingUri, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("ペアリングコードが空です。".to_string());
    }
    let parsed =
        Url::parse(trimmed).map_err(|_| "Pastracker のペアリングコード形式（pastracker://...）ではありません。".to_string())?;
    if !parsed.scheme().eq_ignore_ascii_case("pastracker") {
        return Err("pastracker:// で始まるペアリングコードを指定してください。".to_string());
    }
    let host = parsed.host_str().unwrap_or_default().to_ascii_lowercase();
    let get_param = |key: &str| -> Option<String> {
        parsed
            .query_pairs()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.into_owned())
    };

    let version = get_param("v").unwrap_or_default();
    if version != PAIRING_PROTOCOL_VERSION.to_string() {
        return Err("未対応のペアリングコードバージョンです。アプリを最新版に更新してください。".to_string());
    }

    match host.as_str() {
        "pair" => {
            let raw_url = get_param("u").ok_or("接続先 API URL が欠落しています。")?;
            let base_url = normalize_cloud_base_url(&raw_url)
                .ok_or("ペアリングコード内の API URL が不正です。")?;
            let session_id = get_param("s").ok_or("セッション ID が欠落しています。")?;
            let claim_secret = get_param("c").ok_or("認証シークレットが欠落しています。")?;
            let pair_key = get_param("k").ok_or("復号鍵が欠落しています。")?;

            if !is_valid_token_chars(&session_id, 12, 48)
                || !is_valid_token_chars(&claim_secret, 24, 64)
            {
                return Err("ペアリングコードのトークン形式が不正です。".to_string());
            }
            let _ = decode_exact_32(&pair_key, "ペアリング鍵")?;

            Ok(ParsedPairingUri::Invite(ParsedInviteUri {
                base_url,
                session_id,
                claim_secret,
                pair_key,
            }))
        }
        "approve" => {
            let session_id = get_param("s").ok_or("セッション ID が欠落しています。")?;
            let peer_public_key = get_param("p").ok_or("公開鍵が欠落しています。")?;
            let poll_hash = get_param("h").ok_or("ポーリングハッシュが欠落しています。")?;
            let source_id = get_param("sid").ok_or("端末 Source ID が欠落しています。")?;
            let os = get_param("os")
                .unwrap_or_default()
                .trim()
                .to_ascii_lowercase();
            let device_name = get_param("n").unwrap_or_default().trim().to_string();

            if !is_valid_token_chars(&session_id, 12, 48) {
                return Err("セッション ID の形式が不正です。".to_string());
            }
            let _ = decode_exact_32(&peer_public_key, "相手公開鍵")?;
            if !is_valid_token_chars(&poll_hash, 16, 44) {
                return Err("ポーリングハッシュの形式が不正です。".to_string());
            }
            if source_id.trim().len() < 6 || source_id.trim().len() > 128 {
                return Err("端末 Source ID の形式が不正です。".to_string());
            }
            if os != "windows" && os != "android" {
                return Err("対応していない端末 OS です。".to_string());
            }
            let resolved_name = if device_name.is_empty() {
                if os == "windows" {
                    "Windows PC".to_string()
                } else {
                    "Android".to_string()
                }
            } else {
                device_name.chars().filter(|c| !c.is_control()).take(120).collect()
            };
            let confirmation_code = compute_confirmation_code(&session_id, &peer_public_key);

            Ok(ParsedPairingUri::Approval(ParsedApprovalUri {
                session_id,
                peer_public_key,
                poll_hash,
                source_id: source_id.trim().to_string(),
                os,
                device_name: resolved_name,
                confirmation_code,
            }))
        }
        _ => Err("未対応のペアリングコード種別です。".to_string()),
    }
}

// =========================================================================
// QR Code Generation (SVG + Compose Matrix) & Offline Luma Decoder
// =========================================================================

fn encode_qr(content: &str) -> Result<QrCode, String> {
    QrCode::with_error_correction_level(content.as_bytes(), EcLevel::M)
        .or_else(|_| QrCode::with_error_correction_level(content.as_bytes(), EcLevel::L))
        .map_err(|e| format!("QR コードの生成に失敗しました: {e}"))
}

pub fn generate_qr_matrix(content: &str) -> Result<QrMatrix, String> {
    let code = encode_qr(content)?;
    let width = code.width();
    let colors = code.to_colors();
    let mut modules = String::with_capacity(width * width);
    for c in colors {
        modules.push(if c == Color::Dark { '1' } else { '0' });
    }
    Ok(QrMatrix { width, modules })
}

pub fn generate_qr_svg(content: &str) -> Result<String, String> {
    let code = encode_qr(content)?;
    let raw_svg = code
        .render::<svg::Color>()
        .min_dimensions(240, 240)
        .quiet_zone(true)
        .dark_color(svg::Color("#090d16"))
        .light_color(svg::Color("#ffffff"))
        .build();
    Ok(raw_svg)
}

/// Decode the first valid QR code payload from an 8-bit grayscale image (`luma.len() == width * height`).
pub fn decode_qr_from_luma(width: usize, height: usize, luma: &[u8]) -> Result<Option<String>, String> {
    if width == 0 || height == 0 || width > 4096 || height > 4096 {
        return Err("画像サイズが範囲外です。".to_string());
    }
    let expected = width
        .checked_mul(height)
        .ok_or_else(|| "画像サイズ計算がオーバーフローしました。".to_string())?;
    if luma.len() != expected {
        return Err("画像データのバイト長が一致しません。".to_string());
    }

    let mut prepared = rqrr::PreparedImage::prepare_from_greyscale(width, height, |x, y| {
        luma[y * width + x]
    });
    for grid in prepared.detect_grids() {
        if let Ok((_meta, content)) = grid.decode() {
            let trimmed = content.trim();
            if !trimmed.is_empty() {
                return Ok(Some(trimmed.to_string()));
            }
        }
    }
    Ok(None)
}

/// Decode the first valid QR code payload from a standard or URL-safe Base64 grayscale buffer.
pub fn decode_qr_from_luma_b64(
    width: usize,
    height: usize,
    luma_b64: &str,
) -> Result<Option<String>, String> {
    let trimmed = luma_b64.trim();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(trimmed)
        .or_else(|_| URL_SAFE_NO_PAD.decode(trimmed))
        .map_err(|_| "QR 画像データのデコードに失敗しました。".to_string())?;
    decode_qr_from_luma(width, height, &bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::LocalStore;
    use crate::models::IngestRecord;
    use crate::sync::SansIoSync;

    #[test]
    fn mode_a_invite_crypto_uri_and_qr_roundtrip() {
        let mk = E2eeKeyring::generate_master_key();
        let bundle = PairingSecretBundle {
            v: PAIRING_PROTOCOL_VERSION,
            e2ee_master_key: mk.clone(),
            ingest_token: None,
            app_sync_token: None,
            day_cutoff_hour: Some(5),
            cf_monitor: Some(PairingCfMonitorBundle {
                account_id: "0123456789abcdef0123456789abcdef".into(),
                api_token: Some("cf-secret-token-xyz".into()),
                d1_database_id: Some("db-uuid".into()),
                r2_bucket_name: Some("pastracker-archive".into()),
                worker_script_name: Some("pastracker-api".into()),
                billable_enabled: true,
            }),
        };

        let pair_key = generate_invite_key();
        let enc = encrypt_invite_bundle(&pair_key, &bundle).unwrap();
        // Ciphertext never leaks plaintext secrets
        assert!(!enc.contains(&mk));
        assert!(!enc.contains("cf-secret-token-xyz"));

        let uri = build_invite_uri(
            "https://pastracker.example.workers.dev/",
            "InviteSession001",
            "ClaimSecret0123456789abcdefghijk",
            &pair_key,
        )
        .unwrap();
        assert!(uri.starts_with("pastracker://pair?"));
        assert!(uri.len() < 220, "QR payload should stay compact, got {}", uri.len());

        // Render QR matrix -> upscale to grayscale image -> decode offline with rqrr
        let matrix = generate_qr_matrix(&uri).unwrap();
        let scale = 6usize;
        let quiet = 4usize;
        let dim = (matrix.width + quiet * 2) * scale;
        let mut luma = vec![255u8; dim * dim];
        let chars: Vec<char> = matrix.modules.chars().collect();
        for my in 0..matrix.width {
            for mx in 0..matrix.width {
                if chars[my * matrix.width + mx] == '1' {
                    for dy in 0..scale {
                        for dx in 0..scale {
                            let py = (my + quiet) * scale + dy;
                            let px = (mx + quiet) * scale + dx;
                            luma[py * dim + px] = 0;
                        }
                    }
                }
            }
        }
        let decoded_uri = decode_qr_from_luma(dim, dim, &luma)
            .unwrap()
            .expect("rqrr must decode generated QR");
        assert_eq!(decoded_uri, uri);

        let ParsedPairingUri::Invite(parsed) = parse_pairing_uri(&decoded_uri).unwrap() else {
            panic!("expected invite URI");
        };
        assert_eq!(parsed.base_url, "https://pastracker.example.workers.dev");
        assert_eq!(parsed.session_id, "InviteSession001");
        assert_eq!(parsed.pair_key, pair_key);

        let decrypted = decrypt_invite_bundle(&parsed.pair_key, &enc).unwrap();
        assert_eq!(decrypted, bundle);

        // Wrong pair key must reject authentication
        let wrong_key = generate_invite_key();
        assert!(decrypt_invite_bundle(&wrong_key, &enc).is_err());

        // SVG output contains valid root tag
        let svg = generate_qr_svg(&uri).unwrap();
        assert!(svg.contains("<svg") && svg.contains("</svg>"));
    }

    #[test]
    fn mode_b_reverse_qr_ecdh_and_sas_roundtrip() {
        let pending = create_approval_request(
            "11111111-2222-4333-8444-555555555555",
            "windows",
            "DESKTOP-WORK",
        )
        .unwrap();

        // Neither sk_new nor poll_secret appears in the QR URI
        assert!(!pending.qr_uri.contains(&pending.secret_key_b64));
        assert!(!pending.qr_uri.contains(&pending.poll_secret));
        assert_eq!(compute_poll_hash(&pending.poll_secret), pending.poll_hash);

        let ParsedPairingUri::Approval(parsed) = parse_pairing_uri(&pending.qr_uri).unwrap() else {
            panic!("expected approval URI");
        };
        assert_eq!(parsed.session_id, pending.session_id);
        assert_eq!(parsed.confirmation_code, pending.confirmation_code);
        assert_eq!(parsed.os, "windows");
        assert_eq!(parsed.device_name, "DESKTOP-WORK");

        let mk = E2eeKeyring::generate_master_key();
        let bundle = PairingSecretBundle {
            v: PAIRING_PROTOCOL_VERSION,
            e2ee_master_key: mk,
            ingest_token: Some("pst_ing_abc123.secret_ingest_value_0123456789".into()),
            app_sync_token: Some("pst_app_def456.secret_appsync_value_0123456789".into()),
            day_cutoff_hour: Some(4),
            cf_monitor: None,
        };

        let encrypted =
            encrypt_approval_bundle(&parsed.session_id, &parsed.peer_public_key, &bundle).unwrap();
        let decrypted = decrypt_approval_bundle(
            &pending.session_id,
            &pending.secret_key_b64,
            &encrypted.peer_public_key,
            &encrypted.enc_bundle,
        )
        .unwrap();
        assert_eq!(decrypted, bundle);

        // Wrong session_id or wrong own secret key must fail AEAD verification
        assert!(decrypt_approval_bundle(
            "DifferentSessionId",
            &pending.secret_key_b64,
            &encrypted.peer_public_key,
            &encrypted.enc_bundle,
        )
        .is_err());
        let other = create_approval_request(
            "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
            "windows",
            "OTHER",
        )
        .unwrap();
        assert!(decrypt_approval_bundle(
            &pending.session_id,
            &other.secret_key_b64,
            &encrypted.peer_public_key,
            &encrypted.enc_bundle,
        )
        .is_err());
    }

    #[test]
    fn pairing_resets_pull_cursor_and_reencrypts_pre_pairing_local_queue() {
        let store = LocalStore::open_in_memory().unwrap();
        let old_ring = E2eeKeyring::from_secret(&E2eeKeyring::generate_master_key()).unwrap();
        let shared_ring = E2eeKeyring::from_secret(&E2eeKeyring::generate_master_key()).unwrap();

        let now = 1_765_500_000_000i64;
        store
            .enqueue_and_cache(
                "local-win-src",
                "windows",
                None,
                &IngestRecord::AppSession {
                    record_id: "rec-pre-pair-1".into(),
                    app_key: "windows:exe:notepad.exe".into(),
                    app_name: Some("Notepad".into()),
                    browser_family: None,
                    window_title: None,
                    start_at: now - 5_000,
                    end_at: now,
                    quality: 0,
                    is_continued: 0,
                },
            )
            .unwrap();
        // Simulate a prior uncommitted batch assignment and old pull cursor
        let old_batch = SansIoSync::prepare_ingest_batch(
            &store,
            &old_ring,
            "local-win-src",
            "windows",
            "normal",
            vec![],
        )
        .unwrap()
        .unwrap();
        store.set_kv("last_pull_batch_seq", "42").unwrap();
        store.set_kv("last_pull_meta_seq", "19").unwrap();

        let reset = store
            .prepare_for_paired_cloud(
                "https://pastracker.example.workers.dev",
                shared_ring.key_id_hex(),
                Some(old_ring.key_id_hex()),
            )
            .unwrap();
        assert!(reset);
        assert_eq!(store.get_kv("last_pull_batch_seq").unwrap().as_deref(), Some("0"));
        assert_eq!(store.get_kv("last_pull_meta_seq").unwrap().as_deref(), Some("0"));

        // Re-preparing yields a brand-new batch ID encrypted under `shared_ring`
        let new_batch = SansIoSync::prepare_ingest_batch(
            &store,
            &shared_ring,
            "local-win-src",
            "windows",
            "normal",
            vec![],
        )
        .unwrap()
        .unwrap();
        assert_ne!(new_batch.batch_id, old_batch.batch_id);
        assert_eq!(new_batch.record_count, 1);
    }
}
