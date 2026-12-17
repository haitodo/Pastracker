use chrono::NaiveDate;
use pastracker_core::analytics::{logical_day_bounds, parse_tz, search_unified_history};
use pastracker_core::models::{
    ActivityTimelineLive, AppSessionRecord, CoverageUpdate, DeviceScope, EncryptedBatchRequest,
    IngestRecord, INGEST_SCHEMA_VERSION,
};
use pastracker_core::native_bridge::{
    handle_native_bridge_request, read_native_frame, write_native_frame, ActiveWebSessionPayload,
    NativeBridgeRequest,
};
use pastracker_core::sync::SansIoSync;
use pastracker_core::timeline_blocks::compute_timeline_day_view;
use pastracker_core::{E2eeKeyring, LocalStore};

#[test]
fn native_host_defaults_to_midnight_and_preserves_the_selected_cutoff() {
    let store = LocalStore::open_in_memory().unwrap();
    let ping = || {
        let req = serde_json::from_str(r#"{"type":"ping"}"#).unwrap();
        handle_native_bridge_request(&store, req, 0).unwrap().day_cutoff_hour
    };
    assert_eq!(ping(), Some(0));
    store.set_kv("day_cutoff_hour", "4").unwrap();
    assert_eq!(ping(), Some(4));
    store.set_kv("day_cutoff_hour", "0").unwrap();
    assert_eq!(ping(), Some(0));
}

#[test]
fn native_messaging_frame_roundtrip_preserves_utf8_json() {
    let payload = br#"{"protocol_version":1,"type":"ping","source_id":"src-browser-test1"}"#;
    let mut pipe = Vec::new();
    write_native_frame(&mut pipe, payload).unwrap();
    assert_eq!(pipe.len(), 4 + payload.len());

    let mut cursor = std::io::Cursor::new(pipe);
    let decoded = read_native_frame(&mut cursor).unwrap().unwrap();
    assert_eq!(decoded, payload);
    assert!(read_native_frame(&mut cursor).unwrap().is_none());
}

#[test]
fn upgrade_rechecks_pending_backfills_with_legacy_urls_but_preserves_inflight_and_other_profiles() {
    let store = LocalStore::open_in_memory().unwrap();
    let now = 1_765_340_000_000;
    let old = "https://www.amazon.co.jp/example/dp/B012345678/ref=sr_1_6?th=1&sr=1";
    let new = "https://www.amazon.co.jp/dp/B012345678";
    let make_visit = |id: &str, url: &str| IngestRecord::WebVisit {
        record_id: id.into(), origin_visit_id: Some("42".into()), visited_at: now - 5000,
        domain: "www.amazon.co.jp".into(), url: url.into(), title: Some("Item".into()), origin_kind: 0,
    };
    // Simulate a previous host which unconditionally enqueued a new source's first 24h.
    for (sid, first, family, id, url) in [
        ("initial-edge", now - 10_000, "edge", "original", old),
        ("new-edge", now, "edge", "copy", new),
        ("inflight-edge", now, "edge", "assigned", new),
        ("other-chrome", now, "chrome", "other", new),
    ] {
        store.upsert_local_browser_source(sid, family, family, first, now, 1).unwrap();
        store.enqueue_and_cache(sid, "windows", Some(family), &make_visit(id, url)).unwrap();
    }
    store.assign_batch_id("sent", &["assigned".to_owned()]).unwrap();
    let batches = store.take_unassigned_pending_multi_source("windows-host", 4, 100).unwrap();
    assert_eq!(batches.len(), 2);
    assert!(batches.iter().all(|(source, _, _)| source != "new-edge"));
    assert_eq!(store.queue_counts().unwrap().0, 3);
    assert_eq!(store.query_web_visits(0, now, None, None, None, 10).unwrap().len(), 3);
    let req = serde_json::from_value(serde_json::json!({
        "type":"sync_local", "source_id":"another-reinstall", "browser_family":"edge",
        "records":[make_visit("another", new)]
    })).unwrap();
    let result = handle_native_bridge_request(&store, req, now).unwrap();
    assert_eq!((result.accepted_count, result.persisted_count), (1, 0));

    // Cross-host canonicalization (e.g. legacy amazon.co.jp -> www.amazon.co.jp) also deduplicates replays
    let bare_host_visit = IngestRecord::WebVisit {
        record_id: "legacy-bare".into(),
        origin_visit_id: Some("77".into()),
        visited_at: now - 3_000,
        domain: "amazon.co.jp".into(),
        url: "https://amazon.co.jp/gp/product/B012345678?pf_rd_r=1".into(),
        title: Some("Item".into()),
        origin_kind: 0,
    };
    store
        .enqueue_and_cache("initial-edge", "windows", Some("edge"), &bare_host_visit)
        .unwrap();
    let cross_host_req = serde_json::from_value(serde_json::json!({
        "type":"sync_local", "source_id":"another-reinstall", "browser_family":"edge",
        "records":[{
            "kind":"web_visit", "record_id":"reinstall-www", "origin_visit_id":"77",
            "visited_at": now - 3_000, "domain":"www.amazon.co.jp",
            "url":"https://www.amazon.co.jp/dp/B012345678", "title":"Item", "origin_kind":0
        }]
    })).unwrap();
    let cross_res = handle_native_bridge_request(&store, cross_host_req, now).unwrap();
    assert_eq!((cross_res.accepted_count, cross_res.persisted_count), (1, 0));
}

#[test]
fn repeated_backfills_are_acknowledged_once_and_do_not_refill_the_cloud_queue() {
    let store = LocalStore::open_in_memory().unwrap();
    let now = 1_765_340_000_000i64;
    let visit = |record: &str, id: &str| {
        serde_json::json!({
            "kind": "web_visit", "record_id": record, "origin_visit_id": id,
            "url": "https://example.org/a#fragment", "domain": "example.org",
            "visited_at": now - 10_000, "origin_kind": 0, "title": "Article"
        })
    };
    let ingest = |source: &str, family: &str, records: Vec<serde_json::Value>| {
        let request = serde_json::from_value(serde_json::json!({
            "type": "sync_local", "source_id": source, "browser_family": family,
            "records": records
        }))
        .unwrap();
        let response = handle_native_bridge_request(&store, request, now).unwrap();
        assert!(response.ok && response.rejected.is_empty());
        assert_eq!(response.accepted_count, records.len());
        response.persisted_count
    };
    let first = visit("record-1", "123");
    let mut backfill = visit("record-2", "123");
    backfill["url"] = "https://example.org/a?utm_source=test".into();
    assert_eq!(ingest("profile-one", "edge", vec![first.clone()]), 1);
    assert_eq!(ingest("profile-two", "edge", vec![backfill.clone()]), 0);
    let info = store
        .get_local_browser_source("profile-two")
        .unwrap()
        .unwrap();
    assert_eq!(info.total_ingested, 0);
    assert_eq!(info.last_through_at, now);

    let ring = E2eeKeyring::from_secret(&E2eeKeyring::generate_master_key()).unwrap();
    let batch = SansIoSync::prepare_multi_ingest_batch(
        &store,
        &ring,
        "windows-host",
        "windows",
        "normal",
        vec![],
    )
    .unwrap()
    .unwrap();
    assert_eq!(batch.total_records, 1);
    assert_eq!(batch.items[0].source_id, "profile-one");
    store
        .finalize_committed_batch(&batch.items[0].batch_id, &[], now)
        .unwrap();
    assert_eq!(ingest("profile-one", "edge", vec![first]), 0);
    assert_eq!(ingest("profile-two", "edge", vec![backfill]), 0);
    assert_eq!(store.queue_counts().unwrap().0, 0);

    // A different profile's visit ID, browser, origin, URL or time is independent.
    let mut remote = visit("record-4", "123");
    remote["origin_kind"] = 1.into();
    let mut other = visit("record-5", "123");
    other["url"] = "https://example.org/b".into();
    let mut later = visit("record-6", "123");
    later["visited_at"] = (now - 1_000).into();
    assert_eq!(
        ingest(
            "profile-two",
            "edge",
            vec![visit("record-3", "456"), remote, other, later]
        ),
        4
    );
    assert_eq!(
        ingest("profile-three", "chrome", vec![visit("record-7", "123")]),
        1
    );
    assert_eq!(store.queue_counts().unwrap().0, 5);
    assert_eq!(
        store
            .query_web_visits(0, now, None, None, None, 100)
            .unwrap()
            .len(),
        6
    );
}

#[test]
fn local_first_bridge_unifies_offline_analytics_live_tabs_pause_privacy_and_delegated_sync() {
    let store = LocalStore::open_in_memory().unwrap();
    let win_sid = "src-windows-pc-01";
    let ext_sid = "src-chrome-prof-01";
    store.set_kv("windows_source_id", win_sid).unwrap();

    let tz = parse_tz("Asia/Tokyo");
    let date = NaiveDate::from_ymd_opt(2026, 12, 11).unwrap();
    let (day_start, _) = logical_day_bounds(date, tz, 4);
    let t0 = day_start + 6 * 3_600_000; // 10:00 JST

    // 1. Windows OS records Google Chrome in foreground [10:00, 10:20) and live [10:20, 10:25)
    store
        .enqueue_and_cache(
            win_sid,
            "windows",
            Some("chrome"),
            &IngestRecord::AppSession {
                record_id: "rec-win-chrome-1".to_string(),
                app_key: "windows:exe:<pf>/google/chrome/application/chrome.exe".to_string(),
                app_name: Some("Google Chrome".to_string()),
                browser_family: Some("chrome".to_string()),
                window_title: None,
                start_at: t0,
                end_at: t0 + 20 * 60_000,
                quality: 0,
                is_continued: 0,
            },
        )
        .unwrap();

    // 2. Chrome extension sends completed GitHub session [10:00, 10:20), built-in excluded Bitwarden vault session,
    //    visit record, AND live active Docs session [10:20, now=10:25) via Native Messaging (100% offline!)
    let now_ms = t0 + 25 * 60_000;
    let sync_resp = handle_native_bridge_request(
        &store,
        NativeBridgeRequest {
            protocol_version: 1,
            msg_type: "sync_local".to_string(),
            source_id: Some(ext_sid.to_string()),
            browser_family: Some("chrome".to_string()),
            source_name: Some("Google Chrome 拡張".to_string()),
            now_ms: Some(now_ms),
            through_at: Some(now_ms),
            records: vec![
                serde_json::json!({
                    "record_id": "rec-ext-gh-1",
                    "kind": "web_session",
                    "browser_family": "chrome",
                    "url": "https://github.com/rust-lang/rust?utm_source=x&token=my_secret_pat",
                    "domain": "github.com",
                    "title": "rust-lang/rust",
                    "start_at": t0,
                    "end_at": t0 + 15 * 60_000,
                    "quality": 0,
                    "is_continued": 0
                }),
                serde_json::json!({
                    "record_id": "rec-ext-vault-dropped",
                    "kind": "web_session",
                    "browser_family": "chrome",
                    "url": "https://vault.bitwarden.com/#/vault",
                    "domain": "vault.bitwarden.com",
                    "title": "Bitwarden Web Vault",
                    "start_at": t0 + 15 * 60_000,
                    "end_at": t0 + 20 * 60_000,
                    "quality": 0,
                    "is_continued": 0
                }),
                serde_json::json!({
                    "record_id": "rec-visit-gh-1",
                    "kind": "web_visit",
                    "url": "https://github.com/rust-lang/rust",
                    "domain": "github.com",
                    "title": "rust-lang/rust",
                    "visited_at": t0 + 5_000,
                    "origin_kind": 0
                }),
            ],
            active_web_session: Some(ActiveWebSessionPayload {
                url: "https://doc.rust-lang.org/book/".to_string(),
                domain: "doc.rust-lang.org".to_string(),
                title: Some("The Rust Programming Language".to_string()),
                start_at: t0 + 20 * 60_000,
                is_continued: 0,
            }),
            duration_minutes: None,
        },
        now_ms,
    )
    .unwrap();

    assert!(sync_resp.ok);
    assert_eq!(sync_resp.accepted_count, 3);
    // Bitwarden vault domain was automatically dropped before entering SQLite! Only GitHub session + visit were persisted (2 rows).
    assert_eq!(sync_resp.persisted_count, 2);
    assert!(
        sync_resp
            .effective_rules
            .unwrap()
            .excluded_domains
            .iter()
            .any(|r| r.domain == "bitwarden.com")
    );

    // 4. Offline Windows Timeline and Web History immediately reflect both closed GitHub (15m)
    //    and live active doc.rust-lang.org (5m) clipped against live Chrome foreground — zero double-counting!
    let live = ActivityTimelineLive {
        foreground: Some(AppSessionRecord {
            record_id: "rec-win-chrome-live".to_string(),
            source_id: win_sid.to_string(),
            os: "windows".to_string(),
            app_key: "windows:exe:<pf>/google/chrome/application/chrome.exe".to_string(),
            app_name: Some("Google Chrome".to_string()),
            browser_family: Some("chrome".to_string()),
            window_title: None,
            start_at: t0 + 20 * 60_000,
            end_at: now_ms,
            quality: 0,
            is_continued: 0,
        }),
        states: Vec::new(),
    };

    let timeline = compute_timeline_day_view(
        &store,
        date,
        tz,
        4,
        DeviceScope::All,
        DeviceScope::Windows,
        now_ms,
        Some(live),
    )
    .unwrap();
    // Total active time MUST equal 25 minutes (1,500s) — never 25m + 20m!
    assert_eq!(timeline.active_sec, 25 * 60);
    assert!(
        timeline
            .summary
            .top_entities
            .iter()
            .any(|e| e.entity_key == "github.com" && e.duration_sec == 15 * 60)
    );
    assert!(
        timeline
            .summary
            .top_entities
            .iter()
            .any(|e| e.entity_key == "doc.rust-lang.org" && e.duration_sec == 5 * 60)
    );
    assert!(
        !timeline
            .summary
            .top_entities
            .iter()
            .any(|e| e.entity_key == "vault.bitwarden.com")
    );
    assert!(timeline.blocks.iter().any(|b| b.is_current));

    let visits = search_unified_history(
        &store,
        0,
        now_ms + 60_000,
        Some("rust-lang"),
        None,
        "web",
        None,
        tz,
        4,
        50,
    )
    .unwrap();
    assert_eq!(visits.len(), 1);

    // 5. Bidirectional Pause from Browser Extension pauses Windows store AND flushes active live web session!
    let pause_resp = handle_native_bridge_request(
        &store,
        NativeBridgeRequest {
            protocol_version: 1,
            msg_type: "set_pause".to_string(),
            source_id: Some(ext_sid.to_string()),
            browser_family: Some("chrome".to_string()),
            source_name: None,
            now_ms: Some(now_ms),
            through_at: None,
            records: Vec::new(),
            active_web_session: None,
            duration_minutes: Some(15),
        },
        now_ms,
    )
    .unwrap();
    assert!(pause_resp.pause_state.unwrap().is_paused);
    assert!(store.get_pause_state().unwrap().is_paused);

    // Records arriving during pause are shielded out before entering SQLite
    let paused_sync = handle_native_bridge_request(
        &store,
        NativeBridgeRequest {
            protocol_version: 1,
            msg_type: "sync_local".to_string(),
            source_id: Some(ext_sid.to_string()),
            browser_family: Some("chrome".to_string()),
            source_name: None,
            now_ms: Some(now_ms + 60_000),
            through_at: Some(now_ms + 60_000),
            records: vec![serde_json::json!({
                "record_id": "rec-during-pause",
                "kind": "web_visit",
                "url": "https://example.org/during-pause",
                "domain": "example.org",
                "title": "Paused Visit",
                "visited_at": now_ms + 30_000,
                "origin_kind": 0
            })],
            active_web_session: None,
            duration_minutes: None,
        },
        now_ms + 60_000,
    )
    .unwrap();
    assert_eq!(paused_sync.accepted_count, 1);
    assert_eq!(paused_sync.persisted_count, 0);

    // 6. Single-pipe Zero-Knowledge Cloud Sync drains Windows OS batch first, then delegated browser_ext batch,
    //    encrypts all titles/URLs/app names via AES-256-GCM-SIV, and excludes BOTH local source_ids from Pull URL!
    let keyring = E2eeKeyring::from_secret(&E2eeKeyring::generate_master_key()).unwrap();
    let pull_url =
        SansIoSync::build_pull_url(&store, "https://api.example.com", Some(win_sid)).unwrap();
    assert!(pull_url.contains(&format!("exclude_source_ids={win_sid},{ext_sid}")));

    let b1 = SansIoSync::prepare_ingest_batch(
        &store,
        &keyring,
        win_sid,
        "windows",
        "normal",
        vec![CoverageUpdate {
            stream_kind: "app".to_string(),
            through_at: now_ms,
            status: "paused".to_string(),
        }],
    )
    .unwrap()
    .unwrap();
    assert!(!b1.body_json.contains("Google Chrome"));
    assert!(!b1.body_json.contains("chrome.exe"));
    let req1: EncryptedBatchRequest = serde_json::from_str(&b1.body_json).unwrap();
    assert_eq!(req1.schema_version, INGEST_SCHEMA_VERSION);
    assert_eq!(req1.source_id, win_sid);
    assert!(req1.source_type.is_none());
    store
        .finalize_committed_batch(&b1.batch_id, &[], now_ms)
        .unwrap();

    let b2 = SansIoSync::prepare_ingest_batch(&store, &keyring, win_sid, "windows", "normal", Vec::new())
        .unwrap()
        .unwrap();
    assert!(!b2.body_json.contains("github.com"));
    assert!(!b2.body_json.contains("rust-lang"));
    assert!(!b2.body_json.contains("doc.rust-lang.org"));
    let req2: EncryptedBatchRequest = serde_json::from_str(&b2.body_json).unwrap();
    assert_eq!(req2.source_id, ext_sid);
    assert_eq!(req2.source_type.as_deref(), Some("browser_ext"));
    assert_eq!(
        req2.browser_tag.as_deref(),
        Some(keyring.browser_tag_hex("chrome").as_str())
    );
    assert!(!req2.coverage.is_empty());
    store
        .finalize_committed_batch(&b2.batch_id, &[], now_ms)
        .unwrap();

    assert!(
        SansIoSync::prepare_ingest_batch(&store, &keyring, win_sid, "windows", "normal", Vec::new())
            .unwrap()
            .is_none()
    );
}

#[test]
fn native_pause_changes_wake_resident_after_database_commit() {
    use pastracker_core::native_bridge::handle_native_message_with_pause_notification;
    let db = std::env::temp_dir().join(format!("nm-pause-{}.db", pastracker_core::id::new_uuid_v4()));
    let store = pastracker_core::LocalStore::open(&db).unwrap();
    store.set_kv("windows_source_id", "win-source").unwrap();
    let mut notifications = 0;
    for (request, expected, now) in [
        (r#"{"type":"set_pause"}"#, true, 1000),
        (r#"{"type":"ping"}"#, true, 2000),
        (r#"{"type":"resume"}"#, false, 3000),
    ] {
        handle_native_message_with_pause_notification(&db, request, now, || {
            assert_eq!(store.get_pause_state().unwrap().is_paused, expected);
            notifications += 1;
        });
    }
    assert_eq!(notifications, 2);
    drop(store);
    std::fs::remove_file(db).unwrap();
}

#[test]
fn multi_ingest_forwards_active_browser_coverage_heartbeats_without_spam_or_stale_spoofing() {
    let store = LocalStore::open_in_memory().unwrap();
    let keyring = E2eeKeyring::from_secret("heartbeat-test-key").unwrap();
    let win_sid = "win-host-hb-01";
    let old_edge = "edge-old-0001";
    let new_edge = "edge-new-0002";
    let stale_chrome = "chrome-stale-0003";
    let hour = 3_600_000i64;
    let now = 1_797_348_000_000i64;

    // Two Edge sources (one superseded, one active) + one >24h stale Chrome source
    store
        .upsert_local_browser_source(old_edge, "edge", "Microsoft Edge 拡張", now - 30 * hour, now - 30 * hour, 100)
        .unwrap();
    store
        .upsert_local_browser_source(new_edge, "edge", "Microsoft Edge 拡張", now - 10_000, now - 10_000, 0)
        .unwrap();
    store
        .upsert_local_browser_source(stale_chrome, "chrome", "Google Chrome 拡張", now - 30 * hour, now - 30 * hour, 50)
        .unwrap();

    let host_cov = |ts: i64| {
        vec![CoverageUpdate {
            stream_kind: "app".to_string(),
            through_at: ts,
            status: "ok".to_string(),
        }]
    };

    // 1. First sync with 0 pending rows forwards ONLY the active Edge representative heartbeat
    let prepared = SansIoSync::prepare_multi_ingest_batch(
        &store,
        &keyring,
        win_sid,
        "windows",
        "normal",
        host_cov(now),
    )
    .unwrap()
    .expect("heartbeat batch should be generated");
    assert_eq!(prepared.total_records, 0);
    assert_eq!(prepared.items.len(), 1);
    assert_eq!(prepared.items[0].source_id, new_edge);
    assert_eq!(prepared.items[0].browser_coverage_through_at, Some(now - 10_000));

    let body: serde_json::Value = serde_json::from_str(&prepared.body_json).unwrap();
    assert_eq!(body["batches"][0]["source_id"], new_edge);
    assert_eq!(body["batches"][0]["source_type"], "browser_ext");
    assert_eq!(
        body["batches"][0]["browser_tag"],
        keyring.browser_tag_hex("edge")
    );
    assert_eq!(body["batches"][0]["records"].as_array().unwrap().len(), 0);
    assert!(!body["batches"][0]["coverage"].as_array().unwrap().is_empty());

    // Commit ACK marks cloud coverage so immediate re-sync does NOT spam empty heartbeats
    let ack_json = serde_json::json!({
        "results": [{
            "batch_id": prepared.items[0].batch_id,
            "status": "committed",
            "committed_at": now,
            "accepted_count": 0,
            "rejected": [],
            "next_sync_after_ms": 0
        }],
        "next_sync_after_ms": 0
    })
    .to_string();
    SansIoSync::apply_multi_ingest_ack(&store, &prepared.items, &ack_json, now).unwrap();

    // 2. Small local coverage advance (<4h) does not trigger another empty heartbeat
    store
        .upsert_local_browser_source(new_edge, "edge", "Microsoft Edge 拡張", now + hour, now + hour, 0)
        .unwrap();
    assert!(
        SansIoSync::prepare_multi_ingest_batch(
            &store,
            &keyring,
            win_sid,
            "windows",
            "normal",
            host_cov(now + hour),
        )
        .unwrap()
        .is_none()
    );

    // 3. >=4h local coverage advance triggers a fresh heartbeat
    store
        .upsert_local_browser_source(new_edge, "edge", "Microsoft Edge 拡張", now + 5 * hour, now + 5 * hour, 0)
        .unwrap();
    let hb2 = SansIoSync::prepare_multi_ingest_batch(
        &store,
        &keyring,
        win_sid,
        "windows",
        "normal",
        host_cov(now + 5 * hour),
    )
    .unwrap()
    .expect("heartbeat expected after >=4h advance");
    assert_eq!(hb2.items.len(), 1);
    assert_eq!(hb2.items[0].source_id, new_edge);
    let ack2 = serde_json::json!({
        "results": [{
            "batch_id": hb2.items[0].batch_id,
            "status": "committed",
            "committed_at": now + 5 * hour,
            "accepted_count": 0,
            "rejected": [],
            "next_sync_after_ms": 0
        }],
        "next_sync_after_ms": 0
    })
    .to_string();
    SansIoSync::apply_multi_ingest_ack(&store, &hb2.items, &ack2, now + 5 * hour).unwrap();

    // 4. Cached browser_cross_mismatch alert forces an immediate recovery heartbeat on next sync
    store
        .set_kv(
            "remote_health_alerts",
            r#"[{"alert_key":"browser_cross_mismatch:2","source_id":"edge-old-0001","source_name":"browser_ext","severity":"critical","first_fired_at":1,"last_notified_at":1}]"#,
        )
        .unwrap();
    let hb3 = SansIoSync::prepare_multi_ingest_batch(
        &store,
        &keyring,
        win_sid,
        "windows",
        "normal",
        host_cov(now + 5 * hour + 60_000),
    )
    .unwrap()
    .expect("open browser alert should trigger immediate heartbeat");
    assert_eq!(hb3.items.len(), 1);
    assert_eq!(hb3.items[0].source_id, new_edge);
}
