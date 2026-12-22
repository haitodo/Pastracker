//! Windows WinHTTP client for Two-Step Mutual-Confirmation Zero-Knowledge Device Pairing
//! (Mode A & Mode B), 1st-device self-registration, and per-device listing / credential revocation.

use pastracker_core::cf_analytics::{load_monitor_config, save_monitor_config};
use pastracker_core::pairing::{
    build_invite_uri, compute_confirmation_code, create_invite_join_session,
    decrypt_approval_bundle, encrypt_approval_bundle, generate_qr_svg, parse_pairing_uri,
    PairingCfMonitorBundle, PairingSecretBundle, ParsedApprovalUri, ParsedPairingUri,
    PAIRING_BUNDLE_VERSION,
};
use pastracker_core::sync::normalize_cloud_base_url;
use pastracker_core::{E2eeKeyring, LocalStore};
use serde::{Deserialize, Serialize};

use crate::credentials::{
    load_or_init_e2ee_keyring, load_secret, save_secret, CRED_APP_SYNC_TOKEN_KEY,
    CRED_CF_ANALYTICS_TOKEN_KEY, CRED_E2EE_MASTER_KEY, CRED_INGEST_TOKEN_KEY,
};
use crate::{winhttp, WindowsCloud};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PairingInviteView {
    pub session_id: String,
    pub pairing_uri: String,
    pub qr_svg: String,
    pub expires_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PendingInvitePeerRequest {
    pub device_id: String,
    pub device_name: String,
    pub os: String,
    pub os_version: Option<String>,
    pub device_type: String,
    pub source_id: String,
    pub source_type: String,
    pub source_name: Option<String>,
    pub peer_public_key: String,
    pub confirmation_code: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PairingSessionStatus {
    pub session_id: String,
    pub mode: String,
    pub status: String,
    pub expires_at: i64,
    pub claimed_at: Option<i64>,
    pub claimed_device_name: Option<String>,
    pub claimed_source_no: Option<i64>,
    pub pending_request: Option<PendingInvitePeerRequest>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PairingApplyResult {
    pub base_url: String,
    pub source_id: String,
    pub device_name: String,
    pub e2ee_key_id: String,
    pub applied_day_cutoff_hour: Option<u8>,
    pub applied_cf_monitor: bool,
    pub sync_message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApprovalWaitView {
    pub session_id: String,
    pub confirmation_code: String,
    pub qr_svg: String,
    pub device_name: String,
    pub source_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InviteJoinWaitView {
    pub session_id: String,
    pub confirmation_code: String,
    pub device_name: String,
    pub base_url: String,
    pub expires_at: i64,
}

/// Secret session state kept strictly in Rust memory (`AppState`) while polling for approval.
#[derive(Debug, Clone)]
pub struct ActivePollSession {
    pub session_id: String,
    pub poll_secret: String,
    pub secret_key_b64: String,
    pub device_name: String,
    pub base_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApprovalPollResult {
    pub status: String,
    pub applied: Option<PairingApplyResult>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteDeviceSource {
    pub source_no: i64,
    pub source_id: String,
    pub source_type: String,
    pub name: String,
    pub last_covered_at: Option<i64>,
    pub archived_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteDeviceInfo {
    pub device_id: String,
    pub name: String,
    pub os: String,
    pub os_version: Option<String>,
    pub device_type: String,
    pub registered_at: i64,
    pub last_seen_at: i64,
    pub is_current_auth_device: bool,
    pub active_ingest_tokens: usize,
    pub active_app_sync_tokens: usize,
    pub last_credential_used_at: Option<i64>,
    pub archived: bool,
    pub can_revoke: bool,
    pub revoke_blocked_reason: Option<String>,
    pub sources: Vec<RemoteDeviceSource>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteDevicesResponse {
    pub current_token_id: String,
    pub current_device_id: Option<String>,
    pub total_active_app_sync_tokens: usize,
    pub devices: Vec<RemoteDeviceInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RevokeDeviceResponse {
    pub ok: bool,
    pub device_id: String,
    pub revoked_token_count: usize,
    pub archived_source_count: usize,
}

pub fn default_windows_device_name() -> String {
    std::env::var("COMPUTERNAME")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Windows PC".to_string())
}

fn format_api_error(status: u16, body: &str) -> String {
    let code = serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|v| v["error"].as_str().map(str::to_owned))
        .unwrap_or_default();
    match code.as_str() {
        "INVALID_PAIRING_SESSION" | "INVALID_PAIRING_SECRET" | "INVALID_PAIRING_CREDENTIALS" => {
            "ペアリングコードが無効です。新しいコードを発行してください。".to_string()
        }
        "PAIRING_ALREADY_CLAIMED" => {
            "このペアリングコードはすでに使用済みです。新しく発行してください。".to_string()
        }
        "PAIRING_EXPIRED" => {
            "ペアリングコードの有効期限が切れました。新しく発行してください。".to_string()
        }
        "PAIRING_REJECTED" => "登録済み端末側で連携リクエストが拒否されました。".to_string(),
        "PAIRING_UPGRADE_REQUIRED" => {
            "同期 API が最新の二段階承認方式に更新されています。アプリも最新版に更新してください。"
                .to_string()
        }
        "SESSION_ALREADY_EXISTS" => "この承認リクエストはすでに処理済みです。".to_string(),
        "INVALID_SESSION_STATE" => "このセッションはすでに承認・拒否または完了しています。".to_string(),
        "CANNOT_REVOKE_CURRENT_DEVICE" => {
            "操作中の端末自身の連携は解除できません。別の登録済み端末から実行してください。".to_string()
        }
        "LAST_APP_SYNC_TOKEN" => {
            "有効な同期トークンが 0 件になるため、この端末は解除できません。".to_string()
        }
        "UNAUTHORIZED" => {
            "クラウド API の認証に失敗しました（双方向同期トークンを確認してください）。".to_string()
        }
        "" => format!("クラウド API エラー (HTTP {status})"),
        other => format!("クラウド API エラー (HTTP {status}: {other})"),
    }
}

fn build_local_secret_bundle(
    store: &LocalStore,
    include_cutoff_hour: bool,
    include_cf_monitor: bool,
    ingest_token: Option<String>,
    app_sync_token: Option<String>,
) -> Result<PairingSecretBundle, String> {
    let (master_key, _) = load_or_init_e2ee_keyring()?;
    let day_cutoff_hour = include_cutoff_hour.then(|| store.day_cutoff_hour().unwrap_or_default());

    let cf_monitor = if include_cf_monitor {
        let cf_tok = load_secret(CRED_CF_ANALYTICS_TOKEN_KEY)
            .ok()
            .flatten()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let cfg = load_monitor_config(store, cf_tok.is_some());
        if !cfg.account_id.trim().is_empty() {
            Some(PairingCfMonitorBundle {
                account_id: cfg.account_id,
                api_token: cf_tok,
                d1_database_id: cfg.d1_database_id,
                r2_bucket_name: cfg.r2_bucket_name,
                worker_script_name: cfg.worker_script_name,
                billable_enabled: cfg.billable_enabled,
            })
        } else {
            None
        }
    } else {
        None
    };

    Ok(PairingSecretBundle {
        v: PAIRING_BUNDLE_VERSION,
        e2ee_master_key: master_key,
        ingest_token,
        app_sync_token,
        day_cutoff_hour,
        cf_monitor,
    })
}

fn require_configured_admin(cloud: &WindowsCloud) -> Result<(LocalStore, String, String), String> {
    let store = LocalStore::open(&cloud.db_path).map_err(|e| e.to_string())?;
    let raw_endpoint = store
        .get_kv("ingest_endpoint")
        .map_err(|e| e.to_string())?
        .unwrap_or_default();
    let base_url = normalize_cloud_base_url(&raw_endpoint)
        .ok_or_else(|| "クラウド API URL が設定されていません。".to_string())?;
    let app_token = load_secret(CRED_APP_SYNC_TOKEN_KEY)?
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "双方向同期トークン（pst_app_*）が設定されていません。".to_string())?;
    Ok((store, base_url, app_token))
}

fn apply_paired_credentials(
    cloud: &WindowsCloud,
    base_url: &str,
    device_name: &str,
    ingest_token: &str,
    app_sync_token: &str,
    bundle: &PairingSecretBundle,
) -> Result<PairingApplyResult, String> {
    let new_ring = E2eeKeyring::from_secret(&bundle.e2ee_master_key)?;
    let prev_key_id = load_secret(CRED_E2EE_MASTER_KEY)
        .ok()
        .flatten()
        .and_then(|raw| E2eeKeyring::from_secret(&raw).ok())
        .map(|r| r.key_id_hex().to_string());

    save_secret(CRED_E2EE_MASTER_KEY, bundle.e2ee_master_key.trim())?;
    save_secret(CRED_INGEST_TOKEN_KEY, ingest_token.trim())?;
    save_secret(CRED_APP_SYNC_TOKEN_KEY, app_sync_token.trim())?;

    let mut applied_cutoff = None;
    let mut applied_cf = false;
    {
        let store = LocalStore::open(&cloud.db_path).map_err(|e| e.to_string())?;
        store
            .prepare_for_paired_cloud(base_url, new_ring.key_id_hex(), prev_key_id.as_deref())
            .map_err(|e| e.to_string())?;

        if let Some(hr) = bundle.day_cutoff_hour {
            let clamped = hr.min(12);
            store
                .set_kv("day_cutoff_hour", &clamped.to_string())
                .map_err(|e| e.to_string())?;
            applied_cutoff = Some(clamped);
        }

        if let Some(cf) = bundle.cf_monitor.as_ref()
            && !cf.account_id.trim().is_empty()
        {
            if let Some(tok) = cf.api_token.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                save_secret(CRED_CF_ANALYTICS_TOKEN_KEY, tok)?;
            }
            save_monitor_config(
                &store,
                &cf.account_id,
                cf.d1_database_id.as_deref(),
                cf.r2_bucket_name.as_deref(),
                cf.worker_script_name.as_deref(),
                cf.billable_enabled,
            )?;
            applied_cf = true;
        }
    }

    let sync_message = match cloud.sync_full(base_url, Some(ingest_token), Some(app_sync_token)) {
        Ok(res) => format!(
            "初回同期完了（送信 {}件 / 受信 {}件）",
            res.pushed_records, res.pulled_records
        ),
        Err(err) => format!("資格情報を保存しました（初回同期は後で再試行されます: {err}）"),
    };

    Ok(PairingApplyResult {
        base_url: base_url.to_string(),
        source_id: cloud.source_id.clone(),
        device_name: device_name.to_string(),
        e2ee_key_id: new_ring.key_id_hex().to_string(),
        applied_day_cutoff_hour: applied_cutoff,
        applied_cf_monitor: applied_cf,
        sync_message,
    })
}

struct PairingPeer<'a> {
    public_key: &'a str,
    device_id: &'a str,
    device_name: &'a str,
    os: &'a str,
    os_version: Option<&'a str>,
    device_type: &'a str,
    source_id: &'a str,
    source_type: &'a str,
}

fn provision_and_encrypt_for_peer(
    store: &LocalStore,
    base_url: &str,
    auth_header: &str,
    session_id: &str,
    peer: PairingPeer<'_>,
    include_cutoff_hour: bool,
    include_cf_monitor: bool,
) -> Result<(i64, String, String), String> {
    let prov_url = format!("{base_url}/v1/admin/devices/provision");
    let prov_body = serde_json::json!({
        "device_id": peer.device_id,
        "device_name": peer.device_name,
        "os": peer.os,
        "os_version": peer.os_version,
        "device_type": peer.device_type,
        "source_id": peer.source_id,
        "source_type": peer.source_type,
        "source_name": peer.device_name,
        "issue_app_sync_token": true,
    })
    .to_string();
    let prov_resp = winhttp::send_https_request(
        "POST",
        &prov_url,
        &[
            ("Content-Type", "application/json"),
            ("Authorization", auth_header),
        ],
        Some(&prov_body),
    )?;
    if prov_resp.status != 201 && prov_resp.status != 200 {
        return Err(format_api_error(prov_resp.status, &prov_resp.body));
    }

    #[derive(Deserialize)]
    struct ProvResp {
        source_no: i64,
        ingest_token: String,
        app_sync_token: Option<String>,
    }
    let prov: ProvResp = serde_json::from_str(&prov_resp.body)
        .map_err(|e| format!("端末発行応答の解析失敗: {e}"))?;
    let new_app_token = prov
        .app_sync_token
        .ok_or_else(|| "新端末用の双方向同期トークンが発行されませんでした。".to_string())?;

    let bundle = build_local_secret_bundle(
        store,
        include_cutoff_hour,
        include_cf_monitor,
        Some(prov.ingest_token),
        Some(new_app_token),
    )?;
    let enc = encrypt_approval_bundle(session_id, peer.public_key, &bundle)?;
    Ok((prov.source_no, enc.peer_public_key, enc.enc_bundle))
}

impl WindowsCloud {
    /// Mode A Step 1: Open an empty invite slot (ZERO secrets uploaded until owner confirms & approves).
    pub fn create_pairing_invite(&self) -> Result<PairingInviteView, String> {
        let (_, base_url, app_token) = require_configured_admin(self)?;
        let url = format!("{base_url}/v1/admin/pairing/invites");
        let auth = format!("Bearer {app_token}");
        let body = serde_json::json!({ "ttl_sec": 600 }).to_string();
        let resp = winhttp::send_https_request(
            "POST",
            &url,
            &[
                ("Content-Type", "application/json"),
                ("Authorization", &auth),
            ],
            Some(&body),
        )?;
        if resp.status != 201 && resp.status != 200 {
            return Err(format_api_error(resp.status, &resp.body));
        }

        #[derive(Deserialize)]
        struct InviteResp {
            session_id: String,
            claim_secret: String,
            expires_at: i64,
        }
        let parsed: InviteResp =
            serde_json::from_str(&resp.body).map_err(|e| format!("招待応答の解析失敗: {e}"))?;
        let pairing_uri = build_invite_uri(&base_url, &parsed.session_id, &parsed.claim_secret)?;
        let qr_svg = generate_qr_svg(&pairing_uri)?;

        Ok(PairingInviteView {
            session_id: parsed.session_id,
            pairing_uri,
            qr_svg,
            expires_at: parsed.expires_at,
        })
    }

    pub fn get_pairing_session_status(
        &self,
        session_id: &str,
    ) -> Result<PairingSessionStatus, String> {
        let (_, base_url, app_token) = require_configured_admin(self)?;
        let encoded = winhttp::url_encode_component(session_id.trim());
        let url = format!("{base_url}/v1/admin/pairing/sessions/{encoded}");
        let auth = format!("Bearer {app_token}");
        let resp = winhttp::send_https_request("GET", &url, &[("Authorization", &auth)], None)?;
        if resp.status != 200 {
            return Err(format_api_error(resp.status, &resp.body));
        }

        #[derive(Deserialize)]
        struct RawPendingReq {
            device_id: String,
            device_name: String,
            os: String,
            os_version: Option<String>,
            device_type: String,
            source_id: String,
            source_type: String,
            source_name: Option<String>,
            peer_public_key: String,
        }
        #[derive(Deserialize)]
        struct RawStatus {
            session_id: String,
            mode: String,
            status: String,
            expires_at: i64,
            claimed_at: Option<i64>,
            claimed_device_name: Option<String>,
            claimed_source_no: Option<i64>,
            pending_request: Option<RawPendingReq>,
        }
        let raw: RawStatus =
            serde_json::from_str(&resp.body).map_err(|e| format!("セッション状態の解析失敗: {e}"))?;
        let pending_request = raw.pending_request.map(|req| {
            let confirmation_code =
                compute_confirmation_code(&raw.session_id, &req.peer_public_key);
            PendingInvitePeerRequest {
                device_id: req.device_id,
                device_name: req.device_name,
                os: req.os,
                os_version: req.os_version,
                device_type: req.device_type,
                source_id: req.source_id,
                source_type: req.source_type,
                source_name: req.source_name,
                peer_public_key: req.peer_public_key,
                confirmation_code,
            }
        });

        Ok(PairingSessionStatus {
            session_id: raw.session_id,
            mode: raw.mode,
            status: raw.status,
            expires_at: raw.expires_at,
            claimed_at: raw.claimed_at,
            claimed_device_name: raw.claimed_device_name,
            claimed_source_no: raw.claimed_source_no,
            pending_request,
        })
    }

    /// Mode A Step 3a: Owner confirms the joining device name + 6-digit SAS code and approves!
    pub fn approve_invite_session(
        &self,
        session_id: &str,
        peer_req: &PendingInvitePeerRequest,
        include_cutoff_hour: bool,
        include_cf_monitor: bool,
    ) -> Result<String, String> {
        let (store, base_url, app_token) = require_configured_admin(self)?;
        let auth = format!("Bearer {app_token}");
        let (source_no, peer_pub_b64, enc_bundle_b64) = provision_and_encrypt_for_peer(
            &store,
            &base_url,
            &auth,
            session_id,
            PairingPeer {
                public_key: &peer_req.peer_public_key,
                device_id: &peer_req.device_id,
                device_name: &peer_req.device_name,
                os: &peer_req.os,
                os_version: peer_req.os_version.as_deref(),
                device_type: &peer_req.device_type,
                source_id: &peer_req.source_id,
                source_type: &peer_req.source_type,
            },
            include_cutoff_hour,
            include_cf_monitor,
        )?;

        let encoded = winhttp::url_encode_component(session_id.trim());
        let url = format!("{base_url}/v1/admin/pairing/sessions/{encoded}/approve");
        let body = serde_json::json!({
            "peer_public_key": peer_pub_b64,
            "enc_bundle": enc_bundle_b64,
            "device_name": peer_req.device_name,
            "source_no": source_no,
        })
        .to_string();
        let resp = winhttp::send_https_request(
            "POST",
            &url,
            &[
                ("Content-Type", "application/json"),
                ("Authorization", &auth),
            ],
            Some(&body),
        )?;
        if resp.status != 200 {
            return Err(format_api_error(resp.status, &resp.body));
        }
        Ok(format!(
            "「{}」の追加を承認しました。相手端末が暗号化データを受信して同期を開始します。",
            peer_req.device_name
        ))
    }

    /// Mode A Step 3b: Owner rejects an unauthorized/unexpected join request.
    pub fn reject_invite_session(&self, session_id: &str) -> Result<(), String> {
        let (_, base_url, app_token) = require_configured_admin(self)?;
        let encoded = winhttp::url_encode_component(session_id.trim());
        let url = format!("{base_url}/v1/admin/pairing/sessions/{encoded}/reject");
        let auth = format!("Bearer {app_token}");
        let resp = winhttp::send_https_request("POST", &url, &[("Authorization", &auth)], None)?;
        if resp.status != 200 {
            return Err(format_api_error(resp.status, &resp.body));
        }
        Ok(())
    }

    /// Mode A Step 2 (Joining Windows PC): Scans/pastes invite URI, generates ephemeral X25519 + SAS,
    /// submits join request, and returns the secret poll session (for Rust `AppState`) + public view.
    pub fn submit_invite_join_request(
        &self,
        raw_uri: &str,
        device_name: Option<&str>,
    ) -> Result<(ActivePollSession, InviteJoinWaitView), String> {
        let invite = match parse_pairing_uri(raw_uri)? {
            ParsedPairingUri::Invite(inv) => inv,
            ParsedPairingUri::Approval(_) => {
                return Err(
                    "これは未登録端末の承認用 QR コードです。登録済み端末の「新端末の QR を承認」から読み取ってください。"
                        .to_string(),
                );
            }
        };

        let resolved_name = device_name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(default_windows_device_name);
        let device_id = format!("windows-{}", self.source_id);
        let join = create_invite_join_session(&invite.session_id)?;

        let url = format!("{}/v1/pairing/request", invite.base_url);
        let body = serde_json::json!({
            "session_id": invite.session_id,
            "claim_secret": invite.claim_secret,
            "poll_hash": join.poll_hash,
            "peer_public_key": join.public_key_b64,
            "device_id": device_id,
            "device_name": resolved_name,
            "os": "windows",
            "device_type": "desktop",
            "source_id": self.source_id,
            "source_type": "windows_os",
            "source_name": resolved_name,
        })
        .to_string();

        let resp = winhttp::send_https_request(
            "POST",
            &url,
            &[("Content-Type", "application/json")],
            Some(&body),
        )?;
        if resp.status != 200 {
            return Err(format_api_error(resp.status, &resp.body));
        }

        #[derive(Deserialize)]
        struct ReqResp {
            expires_at: i64,
        }
        let req_resp: ReqResp =
            serde_json::from_str(&resp.body).map_err(|e| format!("リクエスト応答の解析失敗: {e}"))?;

        let active = ActivePollSession {
            session_id: join.session_id.clone(),
            poll_secret: join.poll_secret,
            secret_key_b64: join.secret_key_b64,
            device_name: resolved_name.clone(),
            base_url: Some(invite.base_url.clone()),
        };
        let view = InviteJoinWaitView {
            session_id: join.session_id,
            confirmation_code: join.confirmation_code,
            device_name: resolved_name,
            base_url: invite.base_url,
            expires_at: req_resp.expires_at,
        };
        Ok((active, view))
    }

    /// Unified single-use polling for BOTH Mode A (after submitting join request) and Mode B (reverse QR).
    pub fn poll_active_session(
        &self,
        endpoint_override: Option<&str>,
        session: &ActivePollSession,
    ) -> Result<ApprovalPollResult, String> {
        let raw_endpoint = session
            .base_url
            .as_deref()
            .or(endpoint_override)
            .unwrap_or_default();
        let base_url = normalize_cloud_base_url(raw_endpoint)
            .ok_or_else(|| "有効なクラウド API URL（https://...）を入力してください。".to_string())?;
        let url = format!("{base_url}/v1/pairing/poll");
        let body = serde_json::json!({
            "session_id": session.session_id,
            "poll_secret": session.poll_secret,
        })
        .to_string();

        let resp = winhttp::send_https_request(
            "POST",
            &url,
            &[("Content-Type", "application/json")],
            Some(&body),
        )?;
        if resp.status == 410 {
            return Ok(ApprovalPollResult {
                status: "expired".to_string(),
                applied: None,
            });
        }
        if resp.status == 409 {
            return Ok(ApprovalPollResult {
                status: "already_claimed".to_string(),
                applied: None,
            });
        }
        if resp.status != 200 {
            return Err(format_api_error(resp.status, &resp.body));
        }

        #[derive(Deserialize)]
        struct PollResp {
            status: String,
            peer_public_key: Option<String>,
            enc_bundle: Option<String>,
        }
        let polled: PollResp =
            serde_json::from_str(&resp.body).map_err(|e| format!("ポーリング応答の解析失敗: {e}"))?;
        if polled.status == "rejected" {
            return Ok(ApprovalPollResult {
                status: "rejected".to_string(),
                applied: None,
            });
        }
        if polled.status != "approved" {
            return Ok(ApprovalPollResult {
                status: polled.status,
                applied: None,
            });
        }

        let peer_pk = polled
            .peer_public_key
            .ok_or_else(|| "承認公開鍵が応答に含まれていません。".to_string())?;
        let enc_bundle = polled
            .enc_bundle
            .ok_or_else(|| "暗号化バンドルが応答に含まれていません。".to_string())?;
        let bundle = decrypt_approval_bundle(
            &session.session_id,
            &session.secret_key_b64,
            &peer_pk,
            &enc_bundle,
        )?;
        let ingest_token = bundle
            .ingest_token
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| "承認バンドルに書込トークンが含まれていません。".to_string())?;
        let app_sync_token = bundle
            .app_sync_token
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| "承認バンドルに双方向同期トークンが含まれていません。".to_string())?;

        let applied = apply_paired_credentials(
            self,
            &base_url,
            &session.device_name,
            ingest_token,
            app_sync_token,
            &bundle,
        )?;
        Ok(ApprovalPollResult {
            status: "approved".to_string(),
            applied: Some(applied),
        })
    }

    /// Mode B Approver: Registered Windows approves another device's offline QR code.
    pub fn approve_pairing_request(
        &self,
        req_info: &ParsedApprovalUri,
        include_cutoff_hour: bool,
        include_cf_monitor: bool,
    ) -> Result<String, String> {
        let (store, base_url, app_token) = require_configured_admin(self)?;
        let auth = format!("Bearer {app_token}");
        let (device_type, source_type) = if req_info.os == "android" {
            ("mobile", "android_usage")
        } else {
            ("desktop", "windows_os")
        };
        let device_id = format!("{}-{}", req_info.os, req_info.source_id);

        let (source_no, peer_pub_b64, enc_bundle_b64) = provision_and_encrypt_for_peer(
            &store,
            &base_url,
            &auth,
            &req_info.session_id,
            PairingPeer {
                public_key: &req_info.peer_public_key,
                device_id: &device_id,
                device_name: &req_info.device_name,
                os: &req_info.os,
                os_version: None,
                device_type,
                source_id: &req_info.source_id,
                source_type,
            },
            include_cutoff_hour,
            include_cf_monitor,
        )?;

        let appr_url = format!("{base_url}/v1/admin/pairing/approvals");
        let appr_body = serde_json::json!({
            "session_id": req_info.session_id,
            "poll_hash": req_info.poll_hash,
            "peer_public_key": peer_pub_b64,
            "enc_bundle": enc_bundle_b64,
            "device_name": req_info.device_name,
            "source_no": source_no,
            "ttl_sec": 300,
        })
        .to_string();
        let appr_resp = winhttp::send_https_request(
            "POST",
            &appr_url,
            &[
                ("Content-Type", "application/json"),
                ("Authorization", &auth),
            ],
            Some(&appr_body),
        )?;
        if appr_resp.status != 201 && appr_resp.status != 200 {
            return Err(format_api_error(appr_resp.status, &appr_resp.body));
        }

        Ok(format!(
            "「{}」の追加を承認しました。相手端末が自動的に設定を受信して同期を開始します。",
            req_info.device_name
        ))
    }

    /// 1st-device convenience: auto-register this Windows PC using `base_url` + `pst_app_*`
    /// and save the minted `pst_ing_*` directly into Windows DPAPI.
    pub fn self_register_ingest_token(
        &self,
        endpoint_override: Option<&str>,
        app_token_override: Option<&str>,
        device_name: Option<&str>,
    ) -> Result<String, String> {
        let store = LocalStore::open(&self.db_path).map_err(|e| e.to_string())?;
        let raw_endpoint = endpoint_override
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| store.get_kv("ingest_endpoint").ok().flatten())
            .unwrap_or_default();
        let base_url = normalize_cloud_base_url(&raw_endpoint)
            .ok_or_else(|| "有効なクラウド API URL（https://...）を入力してください。".to_string())?;
        let app_token = app_token_override
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| load_secret(CRED_APP_SYNC_TOKEN_KEY).ok().flatten())
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| {
                "双方向同期トークン（pst_app_*）を先に入力または保存してください。".to_string()
            })?;

        let resolved_name = device_name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(default_windows_device_name);
        let device_id = format!("windows-{}", self.source_id);

        let url = format!("{base_url}/v1/admin/devices/provision");
        let auth = format!("Bearer {}", app_token.trim());
        let body = serde_json::json!({
            "device_id": device_id,
            "device_name": resolved_name,
            "os": "windows",
            "device_type": "desktop",
            "source_id": self.source_id,
            "source_type": "windows_os",
            "source_name": resolved_name,
            "issue_app_sync_token": false,
        })
        .to_string();

        let resp = winhttp::send_https_request(
            "POST",
            &url,
            &[
                ("Content-Type", "application/json"),
                ("Authorization", &auth),
            ],
            Some(&body),
        )?;
        if resp.status != 201 && resp.status != 200 {
            return Err(format_api_error(resp.status, &resp.body));
        }

        #[derive(Deserialize)]
        struct ProvResp {
            source_no: i64,
            ingest_token: String,
        }
        let prov: ProvResp = serde_json::from_str(&resp.body)
            .map_err(|e| format!("書込トークン発行応答の解析失敗: {e}"))?;

        store
            .set_kv("ingest_endpoint", &base_url)
            .map_err(|e| e.to_string())?;
        save_secret(CRED_APP_SYNC_TOKEN_KEY, app_token.trim())?;
        save_secret(CRED_INGEST_TOKEN_KEY, prov.ingest_token.trim())?;
        let _ = load_or_init_e2ee_keyring()?;

        Ok(format!(
            "この PC（{} / Source #{}）を登録し、書込専用トークンを DPAPI に自動保存しました。",
            resolved_name, prov.source_no
        ))
    }

    pub fn list_remote_devices(&self) -> Result<RemoteDevicesResponse, String> {
        let (_, base_url, app_token) = require_configured_admin(self)?;
        let url = format!("{base_url}/v1/admin/devices");
        let auth = format!("Bearer {app_token}");
        let resp = winhttp::send_https_request("GET", &url, &[("Authorization", &auth)], None)?;
        if resp.status != 200 {
            return Err(format_api_error(resp.status, &resp.body));
        }
        serde_json::from_str(&resp.body).map_err(|e| format!("端末一覧の解析失敗: {e}"))
    }

    pub fn revoke_remote_device(&self, device_id: &str) -> Result<RevokeDeviceResponse, String> {
        let (_, base_url, app_token) = require_configured_admin(self)?;
        let encoded = winhttp::url_encode_component(device_id.trim());
        let url = format!("{base_url}/v1/admin/devices/{encoded}/revoke");
        let auth = format!("Bearer {app_token}");
        let resp = winhttp::send_https_request(
            "POST",
            &url,
            &[("Authorization", &auth)],
            None,
        )?;
        if resp.status != 200 {
            return Err(format_api_error(resp.status, &resp.body));
        }
        serde_json::from_str(&resp.body).map_err(|e| format!("端末解除応答の解析失敗: {e}"))
    }
}
