use pastracker_core::analytics::{logical_date_for_utc, parse_tz};
use pastracker_core::id::deterministic_session_id;
use pastracker_core::models::{
    ActiveSessionCheckpoint, ActivityTimelineLive, AppSessionRecord, CategoryDef, CategoryRole,
    DeviceScope, DomainUserMetaPlain, IngestRecord, RemoteDomainMetaDelta,
};
use pastracker_core::sync::{SansIoSync, SyncPullDelta};
use pastracker_core::timeline_blocks::compute_timeline_day_view;
use pastracker_core::{E2eeKeyring, LocalStore};

#[test]
fn windows_sends_one_source_at_a_time_under_cpu_pressure() {
    let key = E2eeKeyring::from_secret("split-sources").unwrap();
    let now = chrono::Utc::now().timestamp_millis();
    for (age, hint, sources) in [(300_001, 20, 1), (0, 10, 1), (0, 5, 1), (0, 20, 2)] {
        let db = LocalStore::open_in_memory().unwrap();
        db.set_kv("cpu_batch", &format!("[{},{hint}]", now - age)).unwrap();
        db.enqueue_and_cache("desktop", "windows", None, &IngestRecord::DeviceState {
            record_id: "screen".into(), state_kind: "display".into(), state: "on".into(),
            start_at: now - 1000, end_at: now, quality: 0, is_continued: 0,
        }).unwrap();
        db.enqueue_and_cache("browser", "windows", Some("edge"), &IngestRecord::WebVisit {
            record_id: "visit".into(), url: "https://example.org/".into(),
            domain: "example.org".into(), title: None, visited_at: now,
            origin_kind: 0, origin_visit_id: None,
        }).unwrap();
        let mut sent = Vec::new();
        while let Some(req) = SansIoSync::prepare_multi_ingest_batch(
            &db, &key, "desktop", "windows", "normal", vec![],
        ).unwrap() {
            assert_eq!(req.items.len(), sources);
            for item in req.items {
                sent.push(item.source_id);
                db.finalize_committed_batch(&item.batch_id, &[], now).unwrap();
            }
        }
        assert_eq!(sent, ["desktop", "browser"]);
    }
}

#[test]
fn partial_pull_is_resumable_and_a_failed_page_does_not_advance_it() {
    let db = LocalStore::open_in_memory().unwrap();
    let key = E2eeKeyring::from_secret("partial-page").unwrap();
    let now = chrono::Utc::now().timestamp_millis();
    let apply = |page: serde_json::Value| {
        SansIoSync::apply_pull_delta_detailed(&db, &key, &page.to_string(), now)
    };
    let url = || SansIoSync::build_pull_url(&db, "https://example.com", None).unwrap();

    let first = apply(serde_json::json!({
        "latest_batch_seq": 41, "latest_meta_seq": 8, "has_more_batches": true,
        "pull_cursor": "42-1-0-1700000000000-abcd", "records": []
    })).unwrap();
    assert!(first.has_more_batches);
    assert_eq!(first.pull_cursor.as_deref(), Some("42-1-0-1700000000000-abcd"));
    let resume = url();
    assert!(resume.contains("since_batch_seq=41&since_meta_seq=8"));
    assert!(resume.contains("&cursor=42-1-0-1700000000000-abcd"));

    assert!(apply(serde_json::json!({
        "latest_batch_seq": 42, "records": [{"record":{"kind":"invalid"}}]
    })).is_err());
    assert_eq!(url(), resume);
    let done = apply(serde_json::json!({
        "latest_batch_seq": 42, "latest_meta_seq": 9, "records": []
    })).unwrap();
    assert!(done.pull_cursor.is_none());
    assert!(!url().contains("&cursor="));
    assert!(url().contains("since_batch_seq=42&since_meta_seq=9"));

    // Pulls stay capped at 20 rows even when ingest hint is 40, and cold-start min_ts is hour-aligned.
    db.set_kv("cpu_batch", &format!("[{now},40]")).unwrap();
    assert!(!url().contains("&page_records="));
    db.set_kv("last_pull_batch_seq", "0").unwrap();
    let cold_a = SansIoSync::build_pull_url_with_opts(&db, "https://example.com", None, now, false).unwrap();
    let cold_b = SansIoSync::build_pull_url_with_opts(&db, "https://example.com", None, now + 500, false).unwrap();
    assert_eq!(cold_a, cold_b);
}

#[test]
fn both_timelines_show_local_and_remote_activity_after_resuming_from_a_cursor() {
    let pc = LocalStore::open_in_memory().unwrap();
    let phone = LocalStore::open_in_memory().unwrap();
    let key = E2eeKeyring::from_secret("timeline-sync-test").unwrap();
    let tz = parse_tz("Asia/Tokyo");
    let now = 1_797_307_200_000;
    let date = logical_date_for_utc(now, tz, 4);
    for (db, os, app, start) in [
        (&pc, "windows", "windows:exe:editor.exe", now - 600_000),
        (&phone, "android", "android:dev.example.reader", now - 300_000),
    ] {
        db.set_kv("last_pull_batch_seq", "45").unwrap();
        db.enqueue_and_cache(os, os, None, &IngestRecord::AppSession {
            record_id: format!("rec-{os}"),
            app_key: app.into(),
            app_name: Some("Example".into()),
            browser_family: None,
            window_title: None,
            start_at: start,
            end_at: start + 120_000,
            quality: 0,
            is_continued: 0,
        }).unwrap();
    }
    let win = SansIoSync::prepare_multi_ingest_batch(
        &pc, &key, "windows", "windows", "normal", vec![],
    ).unwrap().unwrap();
    let android = SansIoSync::prepare_ingest_batch(
        &phone, &key, "android", "android", "normal", vec![],
    ).unwrap().unwrap();
    let win: serde_json::Value = serde_json::from_str(&win.body_json).unwrap();
    let android: serde_json::Value = serde_json::from_str(&android.body_json).unwrap();
    for (db, local, remote, record) in [
        (&pc, DeviceScope::Windows, "android", &android["records"][0]),
        (&phone, DeviceScope::Android, "windows", &win["batches"][0]["records"][0]),
    ] {
        let delta = serde_json::json!({
            "latest_batch_seq": 47,
            "records": [{"source_id": remote, "os": remote, "record": record}]
        });
        SansIoSync::apply_pull_delta(db, &key, &delta.to_string(), now).unwrap();
        let view = compute_timeline_day_view(
            db, date, tz, 4, DeviceScope::All, local, now, None,
        ).unwrap();
        assert_eq!((view.windows_sec, view.android_sec), (120, 120));
        assert_eq!(db.get_kv("last_pull_batch_seq").unwrap().as_deref(), Some("47"));
        assert_eq!(db.queue_counts().unwrap(), (1, 0, 0), "no re-upload of the remote log");
    }
}

#[test]
fn upsert_supersede_merges_checkpoints_without_session_fragmentation() {
    let store = LocalStore::open_in_memory().expect("in-memory store");
    let source_id = "0193a000-1111-7000-8000-000000000010";
    let start_ms = 1_765_000_000_000i64;
    let app_key = "windows:exe:<localappdata>/programs/microsoft vs code/code.exe";
    let rec_id = deterministic_session_id(source_id, "app_session", app_key, start_ms);

    // 5-minute checkpoint (quality = 1)
    store
        .enqueue_and_cache(
            source_id,
            "windows",
            None,
            &IngestRecord::AppSession {
                record_id: rec_id.clone(),
                app_key: app_key.to_string(),
                app_name: Some("Visual Studio Code".to_string()),
                browser_family: None,
                window_title: None,
                start_at: start_ms,
                end_at: start_ms + 300_000,
                quality: 1,
                is_continued: 0,
            },
        )
        .unwrap();

    // Final close at 25 minutes (quality = 0, window title resolved)
    store
        .enqueue_and_cache(
            source_id,
            "windows",
            None,
            &IngestRecord::AppSession {
                record_id: rec_id.clone(),
                app_key: app_key.to_string(),
                app_name: Some("Visual Studio Code".to_string()),
                browser_family: None,
                window_title: Some("db.rs - Pastracker".to_string()),
                start_at: start_ms,
                end_at: start_ms + 1_500_000,
                quality: 0,
                is_continued: 0,
            },
        )
        .unwrap();

    let cached = store
        .query_app_sessions(start_ms - 60_000, start_ms + 2_000_000)
        .unwrap();
    assert_eq!(cached.len(), 1);
    assert_eq!(cached[0].end_at, start_ms + 1_500_000);
    assert_eq!(cached[0].quality, 0);
    assert_eq!(cached[0].window_title.as_deref(), Some("db.rs - Pastracker"));

    let (pending_count, _) = store.pending_and_quarantine_counts().unwrap();
    assert_eq!(pending_count, 1, "unassigned pending checkpoint must coalesce in-place");
}

#[test]
fn crash_recovery_restores_open_checkpoint_and_records_unexpected_shutdown_gap() {
    let store = LocalStore::open_in_memory().expect("in-memory store");
    let source_id = "0193a000-1111-7000-8000-000000000020";
    let start_ms = 1_765_100_000_000i64;
    let last_cp_ms = start_ms + 900_000; // 15m checkpoint before BSOD
    let reboot_ms = last_cp_ms + 600_000; // 10m downtime

    store
        .save_active_checkpoint(&ActiveSessionCheckpoint {
            state_slot: "win_foreground".to_string(),
            source_id: source_id.to_string(),
            os: "windows".to_string(),
            kind: "app_session".to_string(),
            key: "windows:exe:<pf>/rustrover/bin/rustrover64.exe".to_string(),
            display_name: Some("RustRover".to_string()),
            browser_family: None,
            window_title: Some("pastracker-core".to_string()),
            start_at: start_ms,
            last_checkpoint_at: last_cp_ms,
            quality: 0,
            is_continued: 0,
        })
        .unwrap();

    let recovered = store
        .recover_crashed_checkpoints(source_id, "windows", reboot_ms)
        .unwrap();
    assert_eq!(recovered, 2, "1 recovered app_session + 1 unexpected_shutdown gap");
    assert!(store.load_active_checkpoint("win_foreground").unwrap().is_none());

    let apps = store.query_app_sessions(start_ms - 1000, reboot_ms + 1000).unwrap();
    assert_eq!(apps.len(), 1);
    assert_eq!(apps[0].start_at, start_ms);
    assert_eq!(apps[0].end_at, last_cp_ms);
    assert_eq!(apps[0].quality, 1);

    let gaps = store
        .query_collection_gaps(start_ms - 1000, reboot_ms + 1000)
        .unwrap();
    assert_eq!(gaps.len(), 1);
    assert_eq!(gaps[0].reason, "unexpected_shutdown");
    assert_eq!(gaps[0].start_at, last_cp_ms);
    assert_eq!(gaps[0].end_at, reboot_ms);
}

#[test]
fn manual_category_survives_a_newer_remote_preset() {
    let store = LocalStore::open_in_memory().expect("in-memory store");
    let now_ms = 1_765_200_000_000i64;

    let keyring =
        E2eeKeyring::from_secret("pst_e2ee_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef")
            .unwrap();

    // 1. User manually categorizes `zenn.dev` locally (category_source = 1)
    store
        .upsert_category(
            &CategoryDef {
                id: "cat_study".to_string(),
                name: "技術調査".to_string(),
                subtitle: "Rust / Web".to_string(),
                color_hex: "#29B6F6".to_string(),
                role: CategoryRole::Focus,
                sort_order: 5,
                is_system: false,
            },
            now_ms,
        )
        .unwrap();
    store
        .upsert_entity_meta(
            "website",
            "zenn.dev",
            Some("windows"),
            Some("Zenn"),
            1,
            Some("cat_study"),
            Some("#3EA8FF"),
            now_ms,
        )
        .unwrap();

    // Verify outbox prepared payload encrypts both category and domain_meta with zero plaintext leaks
    let prepared = SansIoSync::prepare_meta_push(&store, &keyring)
        .unwrap()
        .expect("pending meta push");
    assert_eq!(prepared.mutation_keys.len(), 2);
    assert!(!prepared.body_json.contains("zenn.dev"));
    assert!(!prepared.body_json.contains("技術調査"));
    SansIoSync::apply_meta_push_ack(
        &store,
        &prepared.mutation_keys,
        r#"{"ok":true,"latest_meta_seq":2}"#,
    )
    .unwrap();
    assert!(SansIoSync::prepare_meta_push(&store, &keyring).unwrap().is_none());

    // A preset from another device has a later timestamp but lower priority.
    let zenn_tag = keyring.domain_tag_hex("zenn.dev");
    let skewed_ts = now_ms + 999_999;
    let enc_zenn = keyring
        .encrypt_json_b64(
            &format!("v1:domain_meta:{zenn_tag}:{skewed_ts}"),
            &DomainUserMetaPlain {
                domain: "zenn.dev".to_string(),
                display_name: Some("Auto Zenn".to_string()),
                category: 0,
                category_id: "other".to_string(),
                brand_color: None,
            },
        )
        .unwrap();

    let delta = SyncPullDelta {
        pull_cursor: None,
        latest_batch_seq: 7,
        has_more_batches: false,
        latest_meta_seq: 5,
        records: Vec::new(),
        apps_meta: Vec::new(),
        domains_meta: vec![RemoteDomainMetaDelta {
            domain_tag: zenn_tag,
            enc_user_meta: enc_zenn,
            category_source: 0,
            updated_at: skewed_ts,
            meta_seq: 5,
        }],
        categories: Vec::new(),
        health_alerts: Vec::new(),
        cloud_storage: None,
    };
    let delta_json = serde_json::to_string(&delta).unwrap();

    SansIoSync::apply_pull_delta_detailed(&store, &keyring, &delta_json, now_ms).unwrap();

    // Priority Lattice preserved `cat_study` despite skewed remote timestamp!
    let dom_map = store.load_domains_meta_map().unwrap();
    let zenn = dom_map.get("zenn.dev").expect("zenn meta");
    assert_eq!(zenn.category_id, "cat_study");

    let url = SansIoSync::build_pull_url(&store, "https://example.com", None).unwrap();
    assert_eq!(url, "https://example.com/v1/sync/pull?since_batch_seq=7&since_meta_seq=5&paged=1&page_records=5");
}

#[test]
fn timeline_day_view_with_live_foreground_includes_ongoing_session_without_double_counting() {
    let store = LocalStore::open_in_memory().expect("in-memory store");
    let source_id = "0193a000-1111-7000-8000-000000000040";
    let tz = parse_tz("Asia/Tokyo");
    let now_ms = 1_765_332_000_000i64; // Daytime JST
    let start_ms = now_ms - 1_800_000; // 30 minutes ago
    let cp_ms = start_ms + 300_000; // 5m checkpoint already persisted in SQLite
    let app_key = "windows:exe:<localappdata>/programs/microsoft vs code/code.exe";
    let rec_id = deterministic_session_id(source_id, "app_session", app_key, start_ms);

    store
        .enqueue_and_cache(
            source_id,
            "windows",
            None,
            &IngestRecord::AppSession {
                record_id: rec_id.clone(),
                app_key: app_key.to_string(),
                app_name: Some("Visual Studio Code".to_string()),
                browser_family: None,
                window_title: Some("main.rs".to_string()),
                start_at: start_ms,
                end_at: cp_ms,
                quality: 0,
                is_continued: 0,
            },
        )
        .unwrap();

    let live = ActivityTimelineLive {
        foreground: Some(AppSessionRecord {
            record_id: rec_id,
            source_id: source_id.to_string(),
            os: "windows".to_string(),
            app_key: app_key.to_string(),
            app_name: Some("Visual Studio Code".to_string()),
            browser_family: None,
            window_title: Some("main.rs".to_string()),
            start_at: start_ms,
            end_at: now_ms,
            quality: 0,
            is_continued: 0,
        }),
        states: Vec::new(),
    };

    let date = logical_date_for_utc(now_ms, tz, 4);
    let vm = compute_timeline_day_view(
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
    assert_eq!(vm.active_sec, 1_800, "exact 30m live session without 5m checkpoint double-counting");
    assert_eq!(vm.windows_sec, 1_800, "windows active duration matches live session");
}

#[test]
fn unified_history_search_coalesces_app_titles_matches_percent_encoded_x_queries_and_dedups_batch_ciphertexts() {
    let store = LocalStore::open_in_memory().expect("in-memory store");
    let source_id = "0193a000-1111-7000-8000-000000000099";
    let tz = parse_tz("Asia/Tokyo");
    let now_ms = 1_765_340_000_000i64;
    let keyring = E2eeKeyring::from_secret(
        "pst_e2ee_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    )
    .unwrap();

    let excel_key = "windows:exe:<pf>/microsoft office/root/office16/excel.exe";
    // Two nearby segments on the same Excel window title (3 minutes apart)
    store
        .enqueue_and_cache(
            source_id,
            "windows",
            None,
            &IngestRecord::AppSession {
                record_id: "app-seg-1".to_string(),
                app_key: excel_key.to_string(),
                app_name: Some("Microsoft Excel".to_string()),
                browser_family: None,
                window_title: Some("山田商事_見積書.xlsx - Excel".to_string()),
                start_at: now_ms - 40 * 60_000,
                end_at: now_ms - 30 * 60_000, // 10m
                quality: 0,
                is_continued: 0,
            },
        )
        .unwrap();
    store
        .enqueue_and_cache(
            source_id,
            "windows",
            None,
            &IngestRecord::AppSession {
                record_id: "app-seg-2".to_string(),
                app_key: excel_key.to_string(),
                app_name: Some("Microsoft Excel".to_string()),
                browser_family: None,
                window_title: Some("山田商事_見積書.xlsx - Excel".to_string()),
                start_at: now_ms - 27 * 60_000,
                end_at: now_ms - 7 * 60_000, // 20m
                quality: 0,
                is_continued: 0,
            },
        )
        .unwrap();

    // Two visits to the same X search URL (>15m apart) with percent-encoded Japanese query & generic SPA title
    let x_url = "https://x.com/search?q=%E7%A2%BA%E5%AE%9A%E7%94%B3%E5%91%8A+Rust&src=typed_query";
    store
        .enqueue_and_cache(
            source_id,
            "windows",
            None,
            &IngestRecord::WebVisit {
                record_id: "wv-x-1".to_string(),
                url: x_url.to_string(),
                domain: "x.com".to_string(),
                title: Some("Explore / X".to_string()),
                visited_at: now_ms - 25 * 60_000,
                origin_kind: 0,
                origin_visit_id: None,
            },
        )
        .unwrap();
    store
        .enqueue_and_cache(
            source_id,
            "windows",
            None,
            &IngestRecord::WebVisit {
                record_id: "wv-x-2".to_string(),
                url: x_url.to_string(),
                domain: "x.com".to_string(),
                title: Some("Explore / X".to_string()),
                visited_at: now_ms - 5 * 60_000,
                origin_kind: 0,
                origin_visit_id: None,
            },
        )
        .unwrap();

    // 1. Outbound batch deduplicates repeated `enc_app_meta`, `enc_window_title`, and `enc_url`
    let prepared = SansIoSync::prepare_ingest_batch(
        &store,
        &keyring,
        source_id,
        "windows",
        "normal",
        Vec::new(),
    )
    .unwrap()
    .expect("prepared batch");
    let batch_val: serde_json::Value = serde_json::from_str(&prepared.body_json).unwrap();
    let recs = batch_val["records"].as_array().unwrap();
    assert_eq!(recs.len(), 4);
    let app_recs: Vec<&serde_json::Value> = recs
        .iter()
        .filter(|r| r["kind"] == "app_session")
        .collect();
    assert!(app_recs[0].get("enc_app_meta").is_some());
    assert!(app_recs[0].get("enc_window_title").is_some());
    assert!(app_recs[0].get("title_pbits_b64").is_some());
    assert!(app_recs[1].get("enc_app_meta").is_none());
    assert!(app_recs[1].get("enc_window_title").is_none());

    let web_recs: Vec<&serde_json::Value> = recs
        .iter()
        .filter(|r| r["kind"] == "web_visit")
        .collect();
    assert!(web_recs[0].get("enc_url").is_some());
    assert!(web_recs[1].get("enc_url").is_none());

    // 2. Percent-encoded Japanese search keyword in X URL matches `"確定申告"` even when title is `"Explore / X"`
    let x_hits = pastracker_core::analytics::search_unified_history(
        &store,
        0,
        now_ms + 60_000,
        Some("確定申告"),
        None,
        "all",
        None,
        tz,
        4,
        50,
    )
    .unwrap();
    assert_eq!(x_hits.len(), 2);
    assert_eq!(x_hits[0].item_kind, "web");
    assert_eq!(x_hits[0].url.as_deref(), Some(x_url));

    // 3. App window title search coalesces the 10m + 20m Excel segments into 1 hit with 30m (1800s) active_sec
    let app_hits = pastracker_core::analytics::search_unified_history(
        &store,
        0,
        now_ms + 60_000,
        Some("見積書"),
        None,
        "all",
        None,
        tz,
        4,
        50,
    )
    .unwrap();
    assert_eq!(app_hits.len(), 1);
    assert_eq!(app_hits[0].item_kind, "app");
    assert_eq!(app_hits[0].active_sec, 1_800);
    assert_eq!(app_hits[0].gap_sec, Some(180));
    assert_eq!(app_hits[0].title, "山田商事_見積書.xlsx - Excel");
}

#[test]
fn android_app_icons_sync_e2ee_idempotently_and_survive_older_servers() {
    use pastracker_core::models::{EncryptedBatchRequest, RemoteAppMetaDelta};
    use std::collections::HashMap;

    let android_store = LocalStore::open_in_memory().unwrap();
    let windows_store = LocalStore::open_in_memory().unwrap();
    let ring = E2eeKeyring::from_secret(
        "pst_e2ee_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    )
    .unwrap();
    let android_sid = "0193a000-1111-7000-8000-000000000077";
    let now_ms = 1_765_500_000_000i64;
    let app_key = "android:jp.ne.paypay.android.app";

    // Record an Android app session so the icon becomes due for extraction
    android_store
        .enqueue_and_cache(
            android_sid,
            "android",
            None,
            &IngestRecord::AppSession {
                record_id: deterministic_session_id(android_sid, "app_session", app_key, now_ms),
                app_key: app_key.to_string(),
                app_name: Some("PayPay".to_string()),
                browser_family: None,
                window_title: None,
                start_at: now_ms,
                end_at: now_ms + 60_000,
                quality: 0,
                is_continued: 0,
            },
        )
        .unwrap();

    let due = android_store
        .app_icons_due(android_sid, "android", now_ms)
        .unwrap();
    assert_eq!(due, vec![app_key.to_string()]);

    let make_png = |fill: u8| -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(b"\x89PNG\r\n\x1a\n");
        out.extend_from_slice(&[fill; 48]);
        out.extend_from_slice(b"IEND\xaeB\x60\x82");
        out
    };
    let png_v1 = make_png(0x2a);
    let png_v2 = make_png(0x7f);

    let mut batch_map = HashMap::new();
    batch_map.insert(app_key.to_string(), png_v1.clone());
    assert_eq!(
        android_store.remember_app_icons("android", &batch_map, now_ms).unwrap(),
        1
    );
    assert!(android_store
        .app_icons_due(android_sid, "android", now_ms + 1_000)
        .unwrap()
        .is_empty());

    // Prepare deterministic icon-only ingest batch
    let prepared = SansIoSync::prepare_icon_ingest_batch(&android_store, &ring, android_sid, "android")
        .unwrap()
        .expect("icon ingest batch");
    let parsed: EncryptedBatchRequest = serde_json::from_str(&prepared.body_json).unwrap();
    assert!(parsed.records.is_empty());
    assert_eq!(parsed.app_icons.len(), 1);

    // An older server omitting `icons_accepted_count` must NOT mark icons synced
    let legacy_ack = serde_json::json!({
        "batch_id": prepared.batch_id,
        "status": "committed",
        "committed_at": now_ms,
        "accepted_count": 0,
        "rejected": []
    })
    .to_string();
    assert_eq!(
        SansIoSync::apply_icon_ingest_ack(&android_store, &prepared.batch_id, &prepared.synced_icons, &legacy_ack)
            .unwrap(),
        0
    );
    assert_eq!(
        android_store.list_unsynced_app_icons(Some("android"), 10).unwrap().len(),
        1
    );

    // Upgraded server acknowledges `icons_accepted_count: 1`
    let modern_ack = serde_json::json!({
        "batch_id": prepared.batch_id,
        "status": "committed",
        "committed_at": now_ms,
        "accepted_count": 0,
        "icons_accepted_count": 1,
        "rejected": []
    })
    .to_string();
    assert_eq!(
        SansIoSync::apply_icon_ingest_ack(&android_store, &prepared.batch_id, &prepared.synced_icons, &modern_ack)
            .unwrap(),
        1
    );
    assert!(android_store
        .list_unsynced_app_icons(Some("android"), 10)
        .unwrap()
        .is_empty());

    // Re-checking after 7 days with the exact same PNG keeps it synced (0 re-upload)
    let after_8d = now_ms + 8 * 86_400_000;
    assert_eq!(
        android_store.app_icons_due(android_sid, "android", after_8d).unwrap(),
        vec![app_key.to_string()]
    );
    android_store.remember_app_icons("android", &batch_map, after_8d).unwrap();
    assert!(android_store
        .list_unsynced_app_icons(Some("android"), 10)
        .unwrap()
        .is_empty());

    // Windows pulls the encrypted icon delta (icon-only app row without user/ingest meta)
    let icon_item = &parsed.app_icons[0];
    let pull_delta = SyncPullDelta {
        pull_cursor: None,
        latest_batch_seq: 1,
        has_more_batches: false,
        latest_meta_seq: 1,
        records: Vec::new(),
        apps_meta: vec![RemoteAppMetaDelta {
            app_tag: icon_item.app_tag.clone(),
            enc_icon_meta: Some(icon_item.enc_icon_meta.clone()),
            icon_updated_at: Some(icon_item.icon_updated_at),
            updated_at: icon_item.icon_updated_at,
            meta_seq: 1,
            ..Default::default()
        }],
        domains_meta: Vec::new(),
        categories: Vec::new(),
        health_alerts: Vec::new(),
        cloud_storage: None,
    };
    SansIoSync::apply_pull_delta(
        &windows_store,
        &ring,
        &serde_json::to_string(&pull_delta).unwrap(),
        now_ms + 5_000,
    )
    .unwrap();
    let (_, loaded_v1) = windows_store
        .load_app_icon(app_key)
        .unwrap()
        .expect("synced icon on Windows");
    assert_eq!(loaded_v1, png_v1);
    // Pulled icon on Windows must already be marked synced (never re-pushed)
    assert!(windows_store
        .list_unsynced_app_icons(None, 10)
        .unwrap()
        .is_empty());

    // Updated icon on Android re-queues and replaces Windows copy via LWW
    let mut updated_map = HashMap::new();
    updated_map.insert(app_key.to_string(), png_v2.clone());
    android_store
        .remember_app_icons("android", &updated_map, after_8d + 10_000)
        .unwrap();
    let meta_push = SansIoSync::prepare_meta_push(&android_store, &ring)
        .unwrap()
        .expect("meta push with updated icon");
    assert_eq!(meta_push.synced_icons.len(), 1);
    let push_body: serde_json::Value = serde_json::from_str(&meta_push.body_json).unwrap();
    let pushed_app = &push_body["apps_meta"][0];
    let pull_v2 = SyncPullDelta {
        pull_cursor: None,
        latest_batch_seq: 1,
        has_more_batches: false,
        latest_meta_seq: 2,
        records: Vec::new(),
        apps_meta: vec![RemoteAppMetaDelta {
            app_tag: pushed_app["app_tag"].as_str().unwrap().to_string(),
            enc_icon_meta: Some(pushed_app["enc_icon_meta"].as_str().unwrap().to_string()),
            icon_updated_at: Some(pushed_app["icon_updated_at"].as_i64().unwrap()),
            updated_at: pushed_app["updated_at"].as_i64().unwrap(),
            meta_seq: 2,
            ..Default::default()
        }],
        domains_meta: Vec::new(),
        categories: Vec::new(),
        health_alerts: Vec::new(),
        cloud_storage: None,
    };
    SansIoSync::apply_pull_delta(
        &windows_store,
        &ring,
        &serde_json::to_string(&pull_v2).unwrap(),
        after_8d + 20_000,
    )
    .unwrap();
    let (_, loaded_v2) = windows_store
        .load_app_icon(app_key)
        .unwrap()
        .expect("updated icon on Windows");
    assert_eq!(loaded_v2, png_v2);
}
