//! Chrome / Edge Native Messaging local bridge protocol (`dev.pastracker.nmhost`).
//! Enables zero-port, zero-daemon, local-first transfer from MV3 browser extensions directly into
//! the Windows local SQLite WAL database (`pastracker.db`), unifying timed pause, domain privacy
//! overrides, live active web tab tracking, and single-pipe cloud upload.

use std::io::{self, Read, Write};
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::analytics::subtract_interval_set;
use crate::db::LocalStore;
use crate::id::deterministic_session_id;
use crate::models::{IngestRecord, PauseState, RejectedRecordInfo, MAX_INTERVAL_MS};
use crate::privacy::PrivacyRuleset;

pub const NATIVE_HOST_NAME: &str = "dev.pastracker.nmhost";
pub const NATIVE_BRIDGE_PROTOCOL_VERSION: u32 = 1;
pub const MAX_NATIVE_FRAME_BYTES: usize = 8 * 1024 * 1024;
/// Chrome Native Messaging host -> extension single-message cap is 1 MiB.
pub const MAX_HOST_RESPONSE_BYTES: usize = 960 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ActiveWebSessionPayload {
    pub url: String,
    pub domain: String,
    #[serde(default)]
    pub title: Option<String>,
    pub start_at: i64,
    #[serde(default)]
    pub is_continued: u8,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NativeBridgeRequest {
    #[serde(default = "default_protocol_version")]
    pub protocol_version: u32,
    #[serde(rename = "type")]
    pub msg_type: String, // "ping" | "sync_local" | "set_pause" | "resume"
    #[serde(default)]
    pub source_id: Option<String>,
    #[serde(default)]
    pub browser_family: Option<String>,
    #[serde(default)]
    pub source_name: Option<String>,
    #[serde(default)]
    pub now_ms: Option<i64>,
    #[serde(default)]
    pub through_at: Option<i64>,
    #[serde(default)]
    pub records: Vec<serde_json::Value>,
    #[serde(default)]
    pub active_web_session: Option<ActiveWebSessionPayload>,
    #[serde(default)]
    pub duration_minutes: Option<i64>,
}

fn default_protocol_version() -> u32 {
    NATIVE_BRIDGE_PROTOCOL_VERSION
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NativeBridgeResponse {
    pub ok: bool,
    pub protocol_version: u32,
    pub host_version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub day_cutoff_hour: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub windows_source_id: Option<String>,
    pub accepted_count: usize,
    pub persisted_count: usize,
    #[serde(default)]
    pub rejected: Vec<RejectedRecordInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pause_state: Option<PauseState>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effective_rules: Option<PrivacyRuleset>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl NativeBridgeResponse {
    pub fn error_response(msg: impl Into<String>) -> Self {
        Self {
            ok: false,
            protocol_version: NATIVE_BRIDGE_PROTOCOL_VERSION,
            host_version: env!("CARGO_PKG_VERSION").to_string(),
            day_cutoff_hour: None,
            windows_source_id: None,
            accepted_count: 0,
            persisted_count: 0,
            rejected: Vec::new(),
            pause_state: None,
            effective_rules: None,
            error: Some(msg.into()),
        }
    }
}

/// Read one Chrome/Edge Native Messaging stdio frame (`u32 LE byte length` + UTF-8 JSON payload).
/// Returns `Ok(None)` on clean EOF.
pub fn read_native_frame<R: Read>(reader: &mut R) -> io::Result<Option<Vec<u8>>> {
    let mut len_buf = [0u8; 4];
    let mut read_hdr = 0usize;
    while read_hdr < 4 {
        match reader.read(&mut len_buf[read_hdr..]) {
            Ok(0) if read_hdr == 0 => return Ok(None),
            Ok(0) => {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "truncated native messaging length header",
                ));
            }
            Ok(n) => read_hdr += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
    let len = u32::from_le_bytes(len_buf) as usize;
    if len == 0 {
        return Ok(Some(Vec::new()));
    }
    if len > MAX_NATIVE_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("native frame length {len} exceeds {MAX_NATIVE_FRAME_BYTES} byte cap"),
        ));
    }
    let mut body = vec![0u8; len];
    reader.read_exact(&mut body)?;
    Ok(Some(body))
}

/// Write one Chrome/Edge Native Messaging stdio frame (`u32 LE byte length` + UTF-8 JSON payload).
pub fn write_native_frame<W: Write>(writer: &mut W, payload: &[u8]) -> io::Result<()> {
    let len = u32::try_from(payload.len()).map_err(|_| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "native response exceeds u32 max",
        )
    })?;
    writer.write_all(&len.to_le_bytes())?;
    writer.write_all(payload)?;
    writer.flush()
}

pub fn handle_native_message_json(db_path: &Path, raw_json: &str, host_now_ms: i64) -> String {
    handle_native_message_with_pause_notification(db_path, raw_json, host_now_ms, || {})
}

/// Notify a sleeping collector only after a pause change has reached the WAL.
pub fn handle_native_message_with_pause_notification(
    db_path: &Path,
    raw_json: &str,
    host_now_ms: i64,
    on_pause_change: impl FnOnce(),
) -> String {
    let req: NativeBridgeRequest = match serde_json::from_str(raw_json) {
        Ok(r) => r,
        Err(e) => {
            return serde_json::to_string(&NativeBridgeResponse::error_response(format!(
                "INVALID_JSON: {e}"
            )))
            .unwrap_or_else(|_| r#"{"ok":false,"error":"INVALID_JSON"}"#.to_string());
        }
    };

    let store = match LocalStore::open(db_path) {
        Ok(s) => s,
        Err(e) => {
            return serde_json::to_string(&NativeBridgeResponse::error_response(format!(
                "DB_OPEN_FAILED: {e}"
            )))
            .unwrap_or_else(|_| r#"{"ok":false,"error":"DB_OPEN_FAILED"}"#.to_string());
        }
    };

    let changes_pause = matches!(req.msg_type.as_str(), "set_pause" | "resume");
    let mut resp = match handle_native_bridge_request(&store, req, host_now_ms) {
        Ok(r) => r,
        Err(e) => NativeBridgeResponse::error_response(format!("DB_ERROR: {e}")),
    };

    if changes_pause && resp.ok {
        on_pause_change();
    }
    let mut json = serde_json::to_string(&resp)
        .unwrap_or_else(|_| r#"{"ok":false,"error":"SERIALIZE_ERROR"}"#.to_string());
    if json.len() > MAX_HOST_RESPONSE_BYTES {
        // Safety guard against exceeding Chromium's 1 MiB host-to-extension frame cap
        resp.effective_rules = None;
        json = serde_json::to_string(&resp)
            .unwrap_or_else(|_| r#"{"ok":false,"error":"RESPONSE_TOO_LARGE"}"#.to_string());
    }
    json
}

fn default_browser_label(bf: &str) -> String {
    match bf {
        "chrome" => "Google Chrome 拡張".to_string(),
        "edge" => "Microsoft Edge 拡張".to_string(),
        "brave" => "Brave 拡張".to_string(),
        "vivaldi" => "Vivaldi 拡張".to_string(),
        "opera" => "Opera 拡張".to_string(),
        "firefox" => "Firefox 拡張".to_string(),
        other => format!("{other} 拡張"),
    }
}

pub fn handle_native_bridge_request(
    store: &LocalStore,
    req: NativeBridgeRequest,
    host_now_ms: i64,
) -> rusqlite::Result<NativeBridgeResponse> {
    let now_ms = req
        .now_ms
        .filter(|&ts| (host_now_ms - ts).abs() <= 60_000)
        .unwrap_or(host_now_ms);
    let win_sid = store.get_kv("windows_source_id")?;
    let day_cutoff_hour = store.get_kv("day_cutoff_hour")?
        .and_then(|v| v.parse::<u8>().ok()).filter(|h| *h <= 12).or(Some(4));
    if let Some(ref wsid) = win_sid {
        let _ = store.resume_if_due_or_manual(wsid, "windows", now_ms, false);
    }

    match req.msg_type.as_str() {
        "ping" => {
            if let Some(sid) = req.source_id.as_deref().map(str::trim).filter(|s| s.len() >= 8) {
                let bf = req
                    .browser_family
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("edge")
                    .to_ascii_lowercase();
                let name = req
                    .source_name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| default_browser_label(&bf));
                store.upsert_local_browser_source(sid, &bf, &name, now_ms, 0, 0)?;
            }
            let pause_state = store.get_pause_state()?;
            let rules = store.load_privacy_engine().rules().clone();
            Ok(NativeBridgeResponse {
                ok: true,
                protocol_version: NATIVE_BRIDGE_PROTOCOL_VERSION,
                host_version: env!("CARGO_PKG_VERSION").to_string(),
                day_cutoff_hour,
                windows_source_id: win_sid,
                accepted_count: 0,
                persisted_count: 0,
                rejected: Vec::new(),
                pause_state: Some(pause_state),
                effective_rules: Some(rules),
                error: None,
            })
        }
        "set_pause" => {
            let dur_ms = req.duration_minutes.filter(|&m| m > 0).map(|m| m * 60_000);
            let pause_state = store.set_pause(now_ms, dur_ms)?;
            let rules = store.load_privacy_engine().rules().clone();
            Ok(NativeBridgeResponse {
                ok: true,
                protocol_version: NATIVE_BRIDGE_PROTOCOL_VERSION,
                host_version: env!("CARGO_PKG_VERSION").to_string(),
                day_cutoff_hour,
                windows_source_id: win_sid,
                accepted_count: 0,
                persisted_count: 0,
                rejected: Vec::new(),
                pause_state: Some(pause_state),
                effective_rules: Some(rules),
                error: None,
            })
        }
        "resume" => {
            let fallback_sid = win_sid
                .clone()
                .or_else(|| req.source_id.clone())
                .unwrap_or_else(|| "windows-local".to_string());
            let pause_state =
                store.resume_if_due_or_manual(&fallback_sid, "windows", now_ms, true)?;
            let rules = store.load_privacy_engine().rules().clone();
            Ok(NativeBridgeResponse {
                ok: true,
                protocol_version: NATIVE_BRIDGE_PROTOCOL_VERSION,
                host_version: env!("CARGO_PKG_VERSION").to_string(),
                day_cutoff_hour,
                windows_source_id: win_sid,
                accepted_count: 0,
                persisted_count: 0,
                rejected: Vec::new(),
                pause_state: Some(pause_state),
                effective_rules: Some(rules),
                error: None,
            })
        }
        "sync_local" => {
            let Some(source_id) = req
                .source_id
                .as_deref()
                .map(str::trim)
                .filter(|s| s.len() >= 8)
                .map(str::to_string)
            else {
                return Ok(NativeBridgeResponse::error_response("MISSING_SOURCE_ID"));
            };
            let bf = req
                .browser_family
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("edge")
                .to_ascii_lowercase();
            let name = req
                .source_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| default_browser_label(&bf));

            let pause_state = store.get_pause_state()?;
            let privacy = store.load_privacy_engine();

            // Build full paused interval shield (historical + active pause)
            let mut paused = store.load_paused_intervals(now_ms - 30 * MAX_INTERVAL_MS)?;
            if pause_state.is_paused {
                if let Some(p_start) = pause_state.pause_started_at {
                    let p_end = pause_state.pause_until.unwrap_or(now_ms + MAX_INTERVAL_MS);
                    paused.push((p_start, p_end.max(now_ms + 60_000)));
                }
            }

            let mut accepted_count = 0usize;
            let mut rejected: Vec<RejectedRecordInfo> = Vec::new();
            let mut to_persist: Vec<IngestRecord> = Vec::new();

            for raw_val in req.records {
                let raw_id = raw_val
                    .get("record_id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("missing")
                    .to_string();
                let parsed: IngestRecord = match serde_json::from_value(raw_val) {
                    Ok(r) => r,
                    Err(e) => {
                        rejected.push(RejectedRecordInfo {
                            record_id: raw_id,
                            code: "INVALID_RECORD".to_string(),
                            message: e.to_string(),
                        });
                        continue;
                    }
                };

                match parsed {
                    IngestRecord::WebSession {
                        record_id,
                        browser_family: rec_bf,
                        url,
                        domain: _,
                        title,
                        start_at,
                        end_at,
                        quality,
                        is_continued,
                    } => {
                        if end_at <= start_at || end_at - start_at > MAX_INTERVAL_MS {
                            rejected.push(RejectedRecordInfo {
                                record_id,
                                code: "INVALID_INTERVAL".to_string(),
                                message: "invalid web_session bounds".to_string(),
                            });
                            continue;
                        }
                        accepted_count += 1;
                        let san = privacy.sanitize_web(&url, title.as_deref());
                        if san.dropped {
                            continue;
                        }
                        let (Some(clean_url), Some(clean_domain)) = (san.url, san.domain) else {
                            continue;
                        };
                        let eff_bf = rec_bf.unwrap_or_else(|| bf.clone());
                        let unpaused = subtract_interval_set(&[(start_at, end_at)], &paused);
                        for (idx, (s, e)) in unpaused.into_iter().enumerate() {
                            if e - s < 500 {
                                continue;
                            }
                            let eff_id = if s == start_at && clean_url == url {
                                record_id.clone()
                            } else {
                                deterministic_session_id(&source_id, "web_session", &clean_url, s)
                            };
                            to_persist.push(IngestRecord::WebSession {
                                record_id: eff_id,
                                browser_family: Some(eff_bf.clone()),
                                url: clean_url.clone(),
                                domain: clean_domain.clone(),
                                title: san.title.clone(),
                                start_at: s,
                                end_at: e,
                                quality,
                                is_continued: if idx == 0 { is_continued } else { 1 },
                            });
                        }
                    }
                    IngestRecord::WebVisit {
                        record_id,
                        url,
                        domain: _,
                        title,
                        visited_at,
                        origin_kind,
                        origin_visit_id,
                    } => {
                        accepted_count += 1;
                        if paused
                            .iter()
                            .any(|&(ps, pe)| visited_at >= ps && visited_at <= pe)
                        {
                            continue;
                        }
                        let san = privacy.sanitize_web(&url, title.as_deref());
                        if san.dropped {
                            continue;
                        }
                        let (Some(clean_url), Some(clean_domain)) = (san.url, san.domain) else {
                            continue;
                        };
                        to_persist.push(IngestRecord::WebVisit {
                            record_id,
                            url: clean_url,
                            domain: clean_domain,
                            title: san.title,
                            visited_at,
                            origin_kind,
                            origin_visit_id,
                        });
                    }
                    IngestRecord::CollectionGap {
                        record_id,
                        stream_kind,
                        reason,
                        start_at,
                        end_at,
                        quality,
                        is_continued,
                    } => {
                        if end_at <= start_at || end_at - start_at > MAX_INTERVAL_MS {
                            rejected.push(RejectedRecordInfo {
                                record_id,
                                code: "INVALID_GAP".to_string(),
                                message: "invalid collection_gap bounds".to_string(),
                            });
                            continue;
                        }
                        accepted_count += 1;
                        to_persist.push(IngestRecord::CollectionGap {
                            record_id,
                            stream_kind,
                            reason,
                            start_at,
                            end_at,
                            quality,
                            is_continued,
                        });
                    }
                    other => {
                        rejected.push(RejectedRecordInfo {
                            record_id: other.record_id().to_string(),
                            code: "UNSUPPORTED_KIND".to_string(),
                            message: "browser native bridge only accepts web records".to_string(),
                        });
                    }
                }
            }

            let through_at = req.through_at.unwrap_or(now_ms);
            let persisted_count = store.ingest_local_browser_batch(
                &source_id,
                &bf,
                &name,
                now_ms,
                through_at,
                &to_persist,
            )?;

            // Update or clear live active web session slot for instant UI reflection
            if !pause_state.is_paused {
                if let Some(act) = req.active_web_session {
                    let san = privacy.sanitize_web(&act.url, act.title.as_deref());
                    if let (false, Some(clean_url), Some(clean_domain)) =
                        (san.dropped, san.url, san.domain)
                    {
                        let latest_pause_end = paused
                            .iter()
                            .filter(|&&(ps, pe)| pe > act.start_at && ps <= now_ms)
                            .map(|&(_, pe)| pe)
                            .max()
                            .unwrap_or(act.start_at);
                        let eff_start = act.start_at.max(latest_pause_end);
                        if eff_start <= now_ms + 5_000 {
                            store.save_live_web_session(
                                &source_id,
                                &bf,
                                &clean_url,
                                &clean_domain,
                                san.title.as_deref(),
                                eff_start,
                                now_ms,
                                act.is_continued,
                            )?;
                        }
                    } else {
                        store.clear_live_web_session(&source_id)?;
                    }
                } else {
                    store.clear_live_web_session(&source_id)?;
                }
            } else {
                store.clear_live_web_session(&source_id)?;
            }

            let rules = privacy.rules().clone();
            Ok(NativeBridgeResponse {
                ok: true,
                protocol_version: NATIVE_BRIDGE_PROTOCOL_VERSION,
                host_version: env!("CARGO_PKG_VERSION").to_string(),
                day_cutoff_hour,
                windows_source_id: win_sid,
                accepted_count,
                persisted_count,
                rejected,
                pause_state: Some(pause_state),
                effective_rules: Some(rules),
                error: None,
            })
        }
        other => Ok(NativeBridgeResponse::error_response(format!(
            "UNKNOWN_MESSAGE_TYPE:{other}"
        ))),
    }
}
