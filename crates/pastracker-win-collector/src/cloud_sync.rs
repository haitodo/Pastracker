use std::thread;
use std::time::Duration;

use pastracker_core::sync::SansIoSync;
use pastracker_core::{CoverageUpdate, E2eeKeyring, LocalStore};

use crate::CloudSyncResult;
use crate::win_events::now_utc_ms;
use crate::winhttp::HttpResponse;

type SendRequest<'a> =
    dyn FnMut(&str, &str, &[(&str, &str)], Option<&str>) -> Result<HttpResponse, String> + 'a;

struct Session<'a> {
    store: &'a LocalStore,
    source_id: &'a str,
    base_url: &'a str,
    keyring: &'a E2eeKeyring,
    send: &'a mut SendRequest<'a>,
    result: CloudSyncResult,
    account_writes: u64,
}

// This also works when the Worker has no optional Analytics secret.
// A stored account value expires at the UTC reset, even when offline.
fn cached_writes(store: &LocalStore) -> u64 {
    use pastracker_core::cf_analytics::{CloudflareUsageReport, KV_CF_USAGE_SNAPSHOT_JSON};
    let now = now_utc_ms();
    store
        .get_kv(KV_CF_USAGE_SNAPSHOT_JSON)
        .ok()
        .flatten()
        .and_then(|raw| serde_json::from_str::<CloudflareUsageReport>(&raw).ok())
        .filter(|r| now < r.next_daily_reset_at && r.fetched_at.is_some_and(|at| at <= now))
        .and_then(|r| r.overview.writes)
        .unwrap_or(0)
}

pub(super) fn sync(
    store: &LocalStore,
    source_id: &str,
    base_url: &str,
    ingest_token: Option<&str>,
    app_sync_token: Option<&str>,
    keyring: &E2eeKeyring,
    send: &mut SendRequest<'_>,
) -> Result<CloudSyncResult, String> {
    let mut session = Session {
        store,
        source_id,
        base_url,
        keyring,
        send,
        result: CloudSyncResult::default(),
        account_writes: cached_writes(store),
    };
    let mut errors = Vec::new();
    if let Some(token) = ingest_token.map(str::trim).filter(|s| !s.is_empty()) {
        if let Err(e) = session.push_records(&format!("Bearer {token}"), false) {
            errors.push(format!("ログ送信エラー（{e}）"));
        }
        if app_sync_token.is_none_or(|t| t.trim().is_empty())
            && let Err(e) = session.push_icons(&format!("Bearer {token}"))
        {
            errors.push(format!("アイコン送信エラー（{e}）"));
        }
    }

    // Separate credentials and queues. A failed upload must never prevent
    // applying an independent pull or moving its cursor forward.
    if let Some(token) = app_sync_token.map(str::trim).filter(|s| !s.is_empty()) {
        let auth = format!("Bearer {token}");
        if let Err(e) = session.push_meta(&auth) {
            errors.push(format!("設定送信エラー（{e}）"));
        }
        if let Err(e) = session.pull(&auth) {
            errors.push(format!("受信エラー（{e}）"));
        }
    }

    let result = session.result;
    if errors.is_empty() {
        Ok(result)
    } else {
        Err(format!(
            "{} / 送信済み {}件 / 受信済み {}件",
            errors.join(" / "),
            result.pushed_records,
            result.pulled_records
        ))
    }
}

// Lock and suspend share the normal encrypted batches and verified ACKs. Do
// not enumerate icons, send metadata, pull or refresh analytics on this path.
pub(super) fn upload_records(
    store: &LocalStore,
    source_id: &str,
    base_url: &str,
    token: &str,
    keyring: &E2eeKeyring,
    suspending: bool,
    send: &mut SendRequest<'_>,
) -> Result<(), String> {
    Session {
        store,
        source_id,
        base_url,
        keyring,
        send,
        result: CloudSyncResult::default(),
        account_writes: cached_writes(store),
    }
    .push_records(&format!("Bearer {token}"), suspending)
}

fn checked_body(resp: HttpResponse) -> Result<String, String> {
    if resp.status == 200 {
        return Ok(resp.body);
    }
    // Do not display a whole proxy error page or arbitrary response data.
    let code = serde_json::from_str::<serde_json::Value>(&resp.body)
        .ok()
        .and_then(|value| value["error"].as_str().map(str::to_owned))
        .filter(|s| s.len() <= 64 && s.bytes().all(|b| b.is_ascii_uppercase() || b == b'_'))
        .unwrap_or_default();
    Err(format!("HTTP {} {code}", resp.status).trim_end().to_owned())
}

impl Session<'_> {
    fn post(
        &mut self,
        path: &str,
        auth: &str,
        body: &str,
        logs: bool,
    ) -> Result<HttpResponse, String> {
        // Keep the deferral endpoint-scoped. Optional metadata throttling must
        // never delay history, and GET /sync/pull always remains independent.
        let key = if logs {
            "quota_retry_logs"
        } else {
            "quota_retry_metadata"
        };
        let now = now_utc_ms();
        let hold = "D1の書き込み保護中です。未送信分は端末に保持して再送します";
        if self.account_writes >= if logs { 100_000 } else { 85_000 } {
            return Err(hold.into());
        }
        if let Some((target, until)) = self
            .store
            .get_kv(key)
            .ok()
            .flatten()
            .and_then(|raw| serde_json::from_str::<(String, i64)>(&raw).ok())
            && target == self.base_url
            && now < until
        {
            return Err(hold.into());
        }
        let resp = (self.send)(
            "POST",
            &format!("{}{path}", self.base_url),
            &[
                ("Content-Type", "application/json"),
                ("Authorization", auth),
            ],
            Some(body),
        )?;
        if resp.status == 429
            && let Ok(reply) = serde_json::from_str::<serde_json::Value>(&resp.body)
            && reply["error"] == "D1_WRITE_BUDGET"
            && let Some(until) = reply["retry_at"].as_i64()
            && (now..=now + 86_400_000).contains(&until)
        {
            let _ = self
                .store
                .set_kv(key, &serde_json::json!([self.base_url, until]).to_string());
            return Err(hold.into());
        }
        Ok(resp)
    }

    // The original Worker routes unknown paths through app authentication,
    // so /v2/ingest responds 401 even with a valid write-only token.
    fn legacy_worker(&mut self) -> bool {
        let url = format!("{}/health", self.base_url);
        let Ok(resp) = (self.send)("GET", &url, &[], None) else {
            return false;
        };
        let Ok(health) = serde_json::from_str::<serde_json::Value>(&resp.body) else {
            return false;
        };
        resp.status == 200
            && health["ok"] == true
            && health["service"] == "pastracker-api"
            && health["e2ee"] == true
            && health.get("version").is_none()
    }

    fn push_records(&mut self, auth: &str, suspending: bool) -> Result<(), String> {
        let store = self.store;
        let paused = store
            .get_pause_state()
            .map_err(|e| e.to_string())?
            .is_paused;
        let mode = if !suspending
            && store
                .has_pending_at_least(1_001)
                .map_err(|e| e.to_string())?
        {
            "backfill"
        } else {
            "normal"
        };
        let mut legacy = false;
        let mut retried_cpu = false;
        let mut check_heartbeat = false;
        let mut rejected = 0;
        for page in 0..80 {
            let now = now_utc_ms();
            let coverage = || {
                vec![CoverageUpdate {
                    stream_kind: "app".into(),
                    through_at: now,
                    status: if paused { "paused" } else { "ok" }.into(),
                }]
            };

            if !legacy {
                // A small page may have deferred a coverage-only browser heartbeat.
                // Check once after draining records, even on a busy Windows host.
                let final_check = check_heartbeat
                    && !store.has_pending_at_least(1).map_err(|e| e.to_string())?;
                let Some(prepared) = SansIoSync::prepare_multi_ingest_batch_with_opts(
                    store,
                    self.keyring,
                    self.source_id,
                    "windows",
                    mode,
                    if page == 0 || final_check { coverage() } else { Vec::new() },
                    suspending,
                )?
                else {
                    break;
                };
                check_heartbeat = prepared.total_records > 0
                    && prepared.items.iter().all(|b| b.record_count > 0);
                let resp = self.post("/v2/ingest", auth, &prepared.body_json, true)?;
                if !suspending && !retried_cpu && resp.status >= 500 && resp.body.contains("1102") {
                    retried_cpu = true;
                    for item in &prepared.items {
                        let data = serde_json::json!({"batch_id":item.batch_id}).to_string();
                        let reply = self.post("/v1/ingest/check", auth, &data, true)
                            .and_then(checked_body).unwrap_or_default();
                        pastracker_core::sync::cpu_retry(store, &item.batch_id, &reply);
                    }
                    continue;
                }
                if !suspending
                    && page == 0
                    && matches!(resp.status, 401 | 404 | 405)
                    && self.legacy_worker()
                {
                    legacy = true;
                } else {
                    let ack = SansIoSync::apply_multi_ingest_ack(
                        store,
                        &prepared.items,
                        &checked_body(resp)?,
                        now,
                    )?;
                    for batch in ack.results {
                        self.result.pushed_records += batch.accepted_count;
                        rejected += batch.rejected.len();
                    }
                }
            }

            if legacy {
                // The v1 coordinator drains already assigned v2 batches one
                // source at a time, keeping the batch ID until a verified ACK.
                let Some(req) = SansIoSync::prepare_ingest_batch(
                    store,
                    self.keyring,
                    self.source_id,
                    "windows",
                    mode,
                    coverage(),
                )?
                else {
                    break;
                };
                let resp = self.post("/v1/ingest", auth, &req.body_json, true)?;
                let ack = SansIoSync::apply_ingest_ack(
                    store,
                    &req.batch_id,
                    req.record_count,
                    &checked_body(resp)?,
                    now,
                )?;
                self.result.pushed_records += ack.accepted_count;
                rejected += ack.rejected.len();
            }

            // One multi-source request at most. Leave any backlog (including
            // unacknowledged batches on a legacy Worker) for the wake sync.
            if suspending || self.account_writes >= 95_000 {
                break;
            }
            if mode == "backfill" {
                thread::sleep(Duration::from_millis(250));
            }
            if page == 79 {
                let (pending, _, _) = store.queue_counts().map_err(|e| e.to_string())?;
                if pending > 0 {
                    return Err(format!("送信待ちが残っています。残り {pending}件"));
                }
            }
        }
        if rejected > 0 {
            return Err(format!("{rejected}件が拒否され、端末に隔離されました"));
        }
        Ok(())
    }

    // Write-only devices have no push-meta credential.
    fn push_icons(&mut self, auth: &str) -> Result<(), String> {
        for _ in 0..20 {
            let Some(req) = SansIoSync::prepare_icon_ingest_batch(
                self.store,
                self.keyring,
                self.source_id,
                "windows",
            )?
            else {
                break;
            };
            let resp = self.post("/v1/ingest", auth, &req.body_json, false)?;
            let marked = SansIoSync::apply_icon_ingest_ack(
                self.store,
                &req.batch_id,
                &req.synced_icons,
                &checked_body(resp)?,
            )?;
            if marked == 0 {
                break;
            }
        }
        Ok(())
    }

    fn push_meta(&mut self, auth: &str) -> Result<(), String> {
        for _ in 0..20 {
            let Some(req) = SansIoSync::prepare_meta_push(self.store, self.keyring)? else {
                break;
            };
            let resp = self.post("/v1/sync/push-meta", auth, &req.body_json, false)?;
            let (_, marked) = SansIoSync::apply_meta_push_ack_with_icons(
                self.store,
                &req.mutation_keys,
                &req.synced_icons,
                &checked_body(resp)?,
            )?;
            self.result.pushed_meta += req.mutation_keys.len();
            // No icons left, or an older server did not acknowledge this page.
            if marked == 0 && req.mutation_keys.is_empty() {
                break;
            }
        }
        Ok(())
    }

    fn pull(&mut self, auth: &str) -> Result<(), String> {
        const MAX_PULL_PAGES: usize = 500;
        const MAX_TRANSIENT_RETRIES: usize = 2;
        let mut retried_cpu = false;
        let mut last_progress: Option<(i64, i64, String)> = None;
        let mut page = 0usize;
        while page < MAX_PULL_PAGES {
            let now = now_utc_ms();
            let url = SansIoSync::build_pull_url_with_opts(
                self.store,
                self.base_url,
                Some(self.source_id),
                now,
                page == 0 && !retried_cpu,
            )?;
            let mut attempt = 0usize;
            let resp = loop {
                match (self.send)("GET", &url, &[("Authorization", auth)], None) {
                    Ok(resp) if !retried_cpu && resp.status >= 500 && resp.body.contains("1102") => {
                        retried_cpu = true;
                        pastracker_core::sync::cpu_retry(self.store, "", "");
                        break None;
                    }
                    Ok(resp)
                        if matches!(resp.status, 502..=504) && attempt < MAX_TRANSIENT_RETRIES =>
                    {
                        attempt += 1;
                        #[cfg(not(test))]
                        thread::sleep(Duration::from_millis(attempt as u64 * 500));
                    }
                    Ok(resp) => break Some(resp),
                    Err(_) if attempt < MAX_TRANSIENT_RETRIES => {
                        attempt += 1;
                        #[cfg(not(test))]
                        thread::sleep(Duration::from_millis(attempt as u64 * 500));
                    }
                    Err(e) => return Err(e),
                }
            };
            let Some(resp) = resp else {
                continue;
            };
            let summary = SansIoSync::apply_pull_delta_detailed(
                self.store,
                self.keyring,
                &checked_body(resp)?,
                now,
            )?;
            self.result.pulled_records += summary.records_applied;
            self.result.latest_batch_seq = summary.latest_batch_seq;
            if !summary.has_more_batches {
                return Ok(());
            }
            let progress = (
                summary.latest_batch_seq,
                summary.latest_meta_seq,
                summary.pull_cursor.unwrap_or_default(),
            );
            if last_progress.as_ref() == Some(&progress) {
                return Err("受信が進まないため中断しました。時間をおいて再試行してください".into());
            }
            last_progress = Some(progress);
            page += 1;
        }
        Err("未受信のログがあります。次の同期で続きを受信します".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use pastracker_core::{EncryptedBatchRequest, IngestRecord};
    use serde_json::{Value, json};

    fn response(status: u16, body: Value) -> Result<HttpResponse, String> {
        Ok(HttpResponse {
            status,
            body: body.to_string(),
            etag: None,
        })
    }

    fn app(os: &str, now: i64) -> IngestRecord {
        IngestRecord::AppSession {
            record_id: format!("rec-{os}"),
            app_key: format!("{os}:example"),
            app_name: Some("Example".into()),
            browser_family: None,
            window_title: None,
            start_at: now - 1000,
            end_at: now,
            quality: 0,
            is_continued: 0,
        }
    }

    #[test]
    fn cpu_retry_splits_only_after_confirmation_and_preserves_uncertain_ids() {
        for confirmed in [true, false] {
            let store = LocalStore::open_in_memory().unwrap();
            let keys = E2eeKeyring::from_secret("test-secret").unwrap();
            let now = now_utc_ms();
            for i in 0..28 {
                store.enqueue_and_cache("desktop", "windows", None, &app(&format!("app{i}"), now+i)).unwrap();
            }
            let mut attempts = Vec::new();
            let mut failed_id = Value::Null;
            let mut checked = false;
            upload_records(&store, "desktop", "https://test", "write", &keys, false,
                &mut |_, url, _, body| {
                    let req: Value = serde_json::from_str(body.unwrap()).unwrap();
                    if url.ends_with("/check") {
                        assert_eq!(req["batch_id"], failed_id);
                        checked = true;
                        if confirmed {
                            return response(200, json!({"uncommitted_batch":failed_id}));
                        }
                        return response(503, json!({"error":"temporary"}));
                    }
                    let item = &req["batches"][0];
                    let id = &item["batch_id"];
                    let n = item["records"].as_array().unwrap().len();
                    attempts.push(n);
                    if attempts.len() == 2 {
                        failed_id = id.clone();
                        return response(503, json!({"code":1102}));
                    }
                    if attempts.len() == 3 {
                        assert!(checked);
                        assert_eq!(id != &failed_id, confirmed);
                    }
                    let status = if id == &failed_id { "already_committed" } else { "committed" };
                    response(200, json!({"results":[{"batch_id":id,"status":status,
                        "committed_at":now,"accepted_count":n,"rejected":[],"batch_records":20}]}))
                },
            ).unwrap();
            if confirmed {
                assert_eq!(attempts, [5, 20, 5, 5, 5, 5, 3]);
            } else {
                assert_eq!(attempts, [5, 20, 20, 3]);
            }
            assert_eq!(store.queue_counts().unwrap().0, 0);
        }
    }

    #[test]
    fn budget_deferral_keeps_inflight_batches_and_does_not_block_pulls() {
        let store = LocalStore::open_in_memory().unwrap();
        let keys = E2eeKeyring::from_secret("test-secret").unwrap();
        let now = now_utc_ms();
        store
            .enqueue_and_cache("desktop", "windows", None, &app("windows", now))
            .unwrap();
        let mut post_count = 0;
        let mut pulls = 0;
        let mut batch_id = None;
        for attempt in 0..3 {
            if attempt == 2 {
                store.set_kv("quota_retry_logs", "").unwrap();
            }
            let res = sync(
                &store,
                "desktop",
                "https://test",
                Some("write"),
                Some("read"),
                &keys,
                &mut |method, _, _, body| {
                    if method == "GET" {
                        pulls += 1;
                        return response(200, json!({"latest_batch_seq":7,"records":[]}));
                    }
                    post_count += 1;
                    let req: Value = serde_json::from_str(body.unwrap()).unwrap();
                    let id = req["batches"][0]["batch_id"].clone();
                    if attempt == 0 {
                        batch_id = Some(id);
                        return response(
                            429,
                            json!({"error":"D1_WRITE_BUDGET","retry_at":now+60000}),
                        );
                    }
                    assert_eq!(Some(id.clone()), batch_id);
                    response(
                        200,
                        json!({"results":[{"batch_id":id,"status":"committed",
                        "committed_at":now,"accepted_count":1,"rejected":[]}]}),
                    )
                },
            );
            if attempt < 2 {
                assert!(res.unwrap_err().contains("書き込み保護"));
                assert_eq!(store.queue_counts().unwrap().0, 1);
            } else {
                assert_eq!(res.unwrap().pushed_records, 1);
                assert_eq!(store.queue_counts().unwrap().0, 0);
            }
        }
        assert_eq!((post_count, pulls), (2, 3));
    }

    #[test]
    fn suspend_posts_once_and_reuses_both_batch_ids_after_interruption() {
        let store = LocalStore::open_in_memory().unwrap();
        let keys = E2eeKeyring::from_secret("test-secret").unwrap();
        let now = now_utc_ms();
        store
            .enqueue_and_cache("desktop", "windows", None, &app("windows", now))
            .unwrap();
        store
            .enqueue_and_cache(
                "profile",
                "windows",
                Some("edge"),
                &IngestRecord::WebVisit {
                    record_id: "visit".into(),
                    url: "https://example.com/".into(),
                    domain: "example.com".into(),
                    title: None,
                    visited_at: now,
                    origin_kind: 0,
                    origin_visit_id: None,
                },
            )
            .unwrap();
        let mut ids = vec![];
        for interrupted in [true, false] {
            let mut calls = 0;
            let result = upload_records(
                &store,
                "desktop",
                "https://test",
                "upload",
                &keys,
                true,
                &mut |method, url, headers, body| {
                    calls += 1;
                    assert_eq!((method, url), ("POST", "https://test/v2/ingest"));
                    assert!(headers.contains(&("Authorization", "Bearer upload")));
                    let raw = body.unwrap();
                    assert!(!raw.contains("example"));
                    let request: Value = serde_json::from_str(raw).unwrap();
                    let batches = request["batches"].as_array().unwrap();
                    assert_eq!(batches.len(), 2);
                    let mut sent: Vec<_> =
                        batches.iter().map(|b| b["batch_id"].to_string()).collect();
                    sent.sort();
                    if interrupted {
                        ids = sent;
                        return Err("suspended".into());
                    }
                    assert_eq!(ids, sent);
                    let results: Vec<_> = batches
                        .iter()
                        .map(|batch| {
                            json!({
                                "batch_id":batch["batch_id"], "status":"already_committed",
                                "committed_at":now, "accepted_count":1, "rejected":[]
                            })
                        })
                        .collect();
                    response(200, json!({"results":results}))
                },
            );
            assert_eq!(calls, 1);
            assert_eq!(result.is_err(), interrupted);
            assert_eq!(
                store.queue_counts().unwrap().0,
                if interrupted { 2 } else { 0 }
            );
            assert!(store.get_kv("last_pull_at").unwrap().is_none());
        }
    }

    #[test]
    fn sends_all_icon_pages_and_stops_without_acknowledgement() {
        let store = LocalStore::open_in_memory().unwrap();
        let keys = E2eeKeyring::from_secret("icon-test").unwrap();
        let images = (0..27)
            .map(|i| {
                (
                    format!("windows:exe:<pf>/editor-{i}.exe"),
                    include_bytes!("../../../apps/browser-extension/src/icons/icon32.png").to_vec(),
                )
            })
            .collect();
        store
            .remember_app_icons("windows", &images, now_utc_ms())
            .unwrap();
        for acknowledge in [false, true] {
            let mut sizes = Vec::new();
            sync(
                &store,
                "desktop",
                "https://test",
                None,
                Some("app"),
                &keys,
                &mut |method, url, _, body| {
                    if method == "GET" {
                        assert!(url.contains("/v1/sync/pull?"));
                        return response(200, json!({"latest_batch_seq":1}));
                    }
                    assert!(url.ends_with("/v1/sync/push-meta"));
                    let raw = body.unwrap();
                    assert!(!raw.contains("editor-"));
                    let request: Value = serde_json::from_str(raw).unwrap();
                    let count = request["apps_meta"].as_array().unwrap().len();
                    sizes.push(count);
                    if acknowledge {
                        response(200, json!({"ok":true, "icons_applied_count":count}))
                    } else {
                        response(200, json!({"ok":true}))
                    }
                },
            )
            .unwrap();
            let remaining = store.list_unsynced_app_icons(None, 64).unwrap().len();
            if acknowledge {
                assert_eq!(sizes, [3; 9]);
                assert_eq!(remaining, 0);
            } else {
                assert_eq!(sizes, [3]);
                assert_eq!(remaining, 27);
            }
        }
    }

    #[test]
    fn legacy_worker_drains_assigned_windows_and_browser_batches_before_pulling() {
        let store = LocalStore::open_in_memory().unwrap();
        let keys = E2eeKeyring::from_secret("test-secret").unwrap();
        let now = now_utc_ms();
        store
            .enqueue_and_cache("desktop", "windows", None, &app("windows", now))
            .unwrap();
        store
            .enqueue_and_cache(
                "local-browser",
                "windows",
                Some("edge"),
                &IngestRecord::WebVisit {
                    record_id: "rec-web".into(),
                    url: "https://example.com/".into(),
                    domain: "example.com".into(),
                    title: None,
                    visited_at: now,
                    origin_kind: 0,
                    origin_visit_id: None,
                },
            )
            .unwrap();
        // Simulate two IDs already assigned by a warm client before fallback.
        store.set_kv("cpu_batch", &format!("[{now},20]")).unwrap();
        let mut pending = SansIoSync::prepare_multi_ingest_batch(
            &store,
            &keys,
            "desktop",
            "windows",
            "normal",
            vec![],
        )
        .unwrap()
        .unwrap()
        .items;
        assert_eq!(pending.len(), 2);
        store.set_kv("cpu_batch", "").unwrap();
        let retry = SansIoSync::prepare_multi_ingest_batch(
            &store, &keys, "desktop", "windows", "normal", vec![],
        ).unwrap().unwrap();
        assert_eq!(retry.items.len(), 1);
        assert!(pending.iter().any(|b| b.batch_id == retry.items[0].batch_id));
        let mut probes = 0;
        let result = sync(
            &store,
            "desktop",
            "https://test",
            Some("upload"),
            Some("app"),
            &keys,
            &mut |method, url, headers, body| {
                if url.ends_with("/v2/ingest") {
                    return response(401, json!({"error":"UNAUTHORIZED"}));
                }
                if url.ends_with("/health") {
                    probes += 1;
                    assert_eq!(method, "GET");
                    assert!(headers.is_empty());
                    return response(
                        200,
                        json!({"ok":true,"service":"pastracker-api","e2ee":true}),
                    );
                }
                if url.ends_with("/v1/ingest") {
                    assert!(headers.contains(&("Authorization", "Bearer upload")));
                    let raw = body.unwrap();
                    assert!(!raw.contains("example"));
                    let req: EncryptedBatchRequest = serde_json::from_str(raw).unwrap();
                    let pos = pending
                        .iter()
                        .position(|item| item.batch_id == req.batch_id)
                        .unwrap();
                    assert_eq!(req.source_id, pending.remove(pos).source_id);
                    if req.source_id == "local-browser" {
                        assert_eq!(req.source_type.as_deref(), Some("browser_ext"));
                    }
                    return response(
                        200,
                        json!({
                            "batch_id":req.batch_id,"status":"committed","committed_at":now,
                            "accepted_count":1,"rejected":[]
                        }),
                    );
                }
                assert!(url.contains("/v1/sync/pull?"));
                assert!(headers.contains(&("Authorization", "Bearer app")));
                response(200, json!({"latest_batch_seq":7}))
            },
        )
        .unwrap();
        assert_eq!(probes, 1);
        assert!(pending.is_empty());
        assert_eq!(result.pushed_records, 2);
        assert_eq!(result.latest_batch_seq, 7);
        assert_eq!(store.queue_counts().unwrap(), (0, 0, 0));
    }

    #[test]
    fn real_auth_and_meta_failures_keep_queues_and_still_receive_android() {
        let store = LocalStore::open_in_memory().unwrap();
        let keys = E2eeKeyring::from_secret("test-secret").unwrap();
        let now = now_utc_ms();
        store
            .enqueue_and_cache("desktop", "windows", None, &app("windows", now))
            .unwrap();
        store
            .upsert_entity_meta(
                "website",
                "example.org",
                Some("windows"),
                Some("Example"),
                1,
                None,
                None,
                now,
            )
            .unwrap();
        store.set_kv("last_pull_batch_seq", "45").unwrap();
        let encrypted = SansIoSync::encrypt_ingest_record(
            &keys,
            "android",
            None,
            &app("android", now),
            &mut Default::default(),
            &mut Default::default(),
        )
        .unwrap();
        let error = sync(
            &store,
            "desktop",
            "https://test",
            Some("bad"),
            Some("app"),
            &keys,
            &mut |_, url, _, _| {
                if url.ends_with("/v2/ingest") {
                    return response(401, json!({"error":"UNAUTHORIZED"}));
                }
                if url.ends_with("/health") {
                    return response(
                        200,
                        json!({
                            "ok":true,"service":"pastracker-api","e2ee":true,"version":"3.1"
                        }),
                    );
                }
                if url.ends_with("/v1/sync/push-meta") {
                    return response(500, json!({}));
                }
                assert!(url.contains("/v1/sync/pull?since_batch_seq=45&"));
                response(
                    200,
                    json!({"latest_batch_seq":49,"records":[{
                        "source_id":"phone","os":"android","record":encrypted
                    }]}),
                )
            },
        )
        .unwrap_err();
        assert!(error.contains("401") && error.contains("500") && error.contains("受信済み 1件"));
        assert_eq!(store.queue_counts().unwrap(), (1, 1, 0));
        assert_eq!(
            store.get_kv("last_pull_batch_seq").unwrap().as_deref(),
            Some("49")
        );
        assert!(
            store
                .query_app_sessions(now - 2000, now + 1)
                .unwrap()
                .iter()
                .any(|a| a.os == "android")
        );
    }

    #[test]
    fn failed_pull_does_not_roll_back_ack_or_advance_cursor() {
        let store = LocalStore::open_in_memory().unwrap();
        let keys = E2eeKeyring::from_secret("test-secret").unwrap();
        let now = now_utc_ms();
        store
            .enqueue_and_cache("desktop", "windows", None, &app("windows", now))
            .unwrap();
        store.set_kv("last_pull_batch_seq", "45").unwrap();
        let error = sync(
            &store,
            "desktop",
            "https://test",
            Some("upload"),
            Some("app"),
            &keys,
            &mut |_, url, _, body| {
                if url.ends_with("/v2/ingest") {
                    let req: Value = serde_json::from_str(body.unwrap()).unwrap();
                    return response(
                        200,
                        json!({"results":[{
                            "batch_id":req["batches"][0]["batch_id"],"status":"committed",
                            "committed_at":now,"accepted_count":1,"rejected":[]
                        }]}),
                    );
                }
                assert!(url.contains("/v1/sync/pull?"));
                response(503, json!({}))
            },
        )
        .unwrap_err();
        assert!(error.contains("503") && error.contains("送信済み 1件"));
        assert_eq!(store.queue_counts().unwrap(), (0, 0, 0));
        assert_eq!(
            store.get_kv("last_pull_batch_seq").unwrap().as_deref(),
            Some("45")
        );
    }

    #[test]
    fn pull_drains_over_80_pages_recovers_from_1102_and_aborts_when_stalled() {
        let store = LocalStore::open_in_memory().unwrap();
        let keys = E2eeKeyring::from_secret("test-secret").unwrap();
        let now = now_utc_ms();
        store.set_kv("cpu_batch", &format!("[{now},20]")).unwrap();
        let mut seq = 0i64;
        let mut hit_1102 = false;
        let mut saw_backoff_5 = false;
        let res = sync(
            &store,
            "desktop",
            "https://test",
            None,
            Some("app"),
            &keys,
            &mut |_, url, _, _| {
                assert!(url.contains("/v1/sync/pull?"));
                if seq == 5 && !hit_1102 {
                    hit_1102 = true;
                    return response(503, json!({"code":1102}));
                }
                if hit_1102 && seq == 5 {
                    assert!(url.contains("page_records=5"));
                    saw_backoff_5 = true;
                }
                seq += 1;
                response(
                    200,
                    json!({
                        "latest_batch_seq": seq,
                        "has_more_batches": seq < 120,
                        "records": []
                    }),
                )
            },
        )
        .unwrap();
        assert!(hit_1102 && saw_backoff_5);
        assert_eq!(res.latest_batch_seq, 120);

        // Stalled server returning identical progress aborts instead of looping 500 times
        let mut calls = 0;
        let err = sync(
            &store,
            "desktop",
            "https://test",
            None,
            Some("app"),
            &keys,
            &mut |_, _, _, _| {
                calls += 1;
                response(
                    200,
                    json!({
                        "latest_batch_seq": 120,
                        "latest_meta_seq": 0,
                        "pull_cursor": "121-1-0-1-aa",
                        "has_more_batches": true,
                        "records": []
                    }),
                )
            },
        )
        .unwrap_err();
        assert_eq!(calls, 2);
        assert!(err.contains("受信が進まない"));
    }
}
