use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono_tz::Asia::Tokyo;
use pastracker_core::analytics::search_unified_history;
use pastracker_core::psta::{PstaRawRecord, encode_psta_v1};
use pastracker_core::sync::SansIoSync;
use pastracker_core::{AppIngestMetaPlain, E2eeKeyring, IngestRecord, LocalStore};
use serde_json::json;

const KEY: &str = "android:com.example.notes";

fn app(id: &str, key: &str, title: Option<&str>, at: i64) -> IngestRecord {
    IngestRecord::AppSession {
        record_id: id.into(),
        app_key: key.into(),
        app_name: None,
        browser_family: None,
        window_title: title.map(str::to_owned),
        start_at: at,
        end_at: at + 10_000,
        quality: 0,
        is_continued: 0,
    }
}

#[test]
fn search_uses_android_labels_packages_and_share_intents_without_collecting_titles() {
    let store = LocalStore::open_in_memory().unwrap();
    store
        .enqueue_and_cache_batch(
            "phone",
            "android",
            None,
            &[
                app("a", KEY, None, 10_000),
                app("b", KEY, None, 30_000),
                IngestRecord::WebVisit {
                    record_id: "share".into(),
                    url: "https://example.org/notes".into(),
                    domain: "example.org".into(),
                    title: None,
                    visited_at: 50_000,
                    origin_kind: 0,
                    origin_visit_id: Some("android_share".into()),
                },
            ],
        )
        .unwrap();
    store
        .remember_android_names(&[(KEY.into(), "メモ帳".into())].into(), 55_000)
        .unwrap();
    store
        .enqueue_and_cache_batch(
            "pc",
            "windows",
            None,
            &[
                app("win", "windows:exe:editor.exe", Some("Notes.txt"), 60_000),
                app("untitled", "windows:exe:editor.exe", None, 80_000),
            ],
        )
        .unwrap();

    let search = |kind, origin, query, domain| {
        search_unified_history(
            &store, 0, 100_000, query, domain, kind, origin, Tokyo, 4, 20,
        )
        .unwrap()
    };
    let all = search("all", None, None, None);
    assert_eq!(
        all.iter().map(|r| r.record_id.as_str()).collect::<Vec<_>>(),
        ["win", "share", "a"]
    );
    assert_eq!(all[0].title, "Notes.txt");
    assert_eq!(all[0].origin_kind, 0);
    assert_eq!(all[0].gap_sec, None);
    assert_eq!(all[1].origin_kind, 1);
    assert_eq!(all[2].title, "メモ帳");
    assert_eq!(all[2].app_name.as_deref(), Some("メモ帳"));
    assert_eq!(all[2].app_key.as_deref(), Some(KEY));
    assert_eq!(all[2].subtitle, "メモ帳");
    assert_eq!(all[2].origin_kind, 1);
    assert_eq!(all[2].active_sec, 20);
    assert_eq!(all[2].time_label, "09:00");
    assert_eq!(all[2].gap_sec, Some(10));
    assert_eq!(search("all", Some(0), None, None).len(), 1);
    assert_eq!(search("all", Some(1), None, None).len(), 2);
    assert_eq!(search("web", Some(1), None, None)[0].record_id, "share");
    assert_eq!(search("app", Some(1), Some("メモ"), None).len(), 1);
    assert_eq!(search("app", None, Some("Example.notes"), None).len(), 1);
    assert!(search("app", Some(1), Some("txt"), None).is_empty());
    assert!(search("app", Some(1), None, Some("example.org")).is_empty());
    store
        .set_app_custom_name(KEY, Some("買い物リスト"), 90_000)
        .unwrap();
    assert_eq!(
        search("all", None, Some("買い物"), None)[0].title,
        "買い物リスト"
    );
    assert!(
        store
            .query_app_sessions(0, 50_000)
            .unwrap()
            .iter()
            .all(|r| r.window_title.is_none())
    );
}

#[test]
fn app_history_clips_each_use_before_combining_sessions_across_a_cutoff() {
    let store = LocalStore::open_in_memory().unwrap();
    let cutoff = 19 * 3_600_000; // 04:00 JST
    store
        .enqueue_and_cache_batch(
            "phone",
            "android",
            None,
            &[
                app("before", KEY, None, cutoff - 10_000),
                app("crossing", KEY, None, cutoff - 6_000),
                app("after", KEY, None, cutoff + 20_000),
            ],
        )
        .unwrap();
    let rows = search_unified_history(
        &store, cutoff, cutoff + 25_000, None, None, "app", None, Tokyo, 4, 20,
    )
    .unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].logical_date, "1970-01-02");
    assert_eq!((rows[0].start_at, rows[0].end_at), (cutoff, cutoff + 25_000));
    assert_eq!(rows[0].active_sec, 9);
    assert_eq!(rows[0].gap_sec, Some(16));
}

#[test]
fn app_history_separates_net_use_from_gaps_without_counting_adjacent_checkpoints() {
    let store = LocalStore::open_in_memory().unwrap();
    let start = (3 * 60 + 11) * 60_000; // 12:11 JST
    // Two 30-second uses, each stored as three adjoining ten-second records.
    let records: Vec<_> = [0, 10, 20, 390, 400, 410]
        .into_iter()
        .map(|s| app(&format!("use-{s}"), KEY, None, start + s * 1000))
        .collect();
    store
        .enqueue_and_cache_batch("phone", "android", None, &records)
        .unwrap();
    let rows = search_unified_history(
        &store, start, start + 420_000, None, None, "app", None, Tokyo, 4, 20,
    )
    .unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].time_label, "12:11–12:18");
    assert_eq!(rows[0].active_sec, 60);
    assert_eq!(rows[0].gap_sec, Some(360));
}

#[test]
fn older_windows_titles_and_custom_names_survive_the_candidate_limit() {
    let store = LocalStore::open_in_memory().unwrap();
    let editor = "windows:exe:editor.exe";
    let mut sessions = vec![app("old", editor, Some("Résumé.txt"), 10_000)];
    for i in 1..=310 {
        sessions.push(app(
            &format!("recent-{i}"),
            "windows:exe:other.exe",
            Some("Unrelated"),
            10_000 + i * 20_000,
        ));
    }
    store
        .enqueue_and_cache_batch("pc", "windows", None, &sessions)
        .unwrap();
    store.set_app_custom_name(editor, Some("編集ツール"), 100_000).unwrap();
    for query in ["RÉSUMÉ", "編集ツール"] {
        let items = search_unified_history(
            &store, 0, 9_000_000, Some(query), None, "app", Some(0), Tokyo, 4, 1,
        )
        .unwrap();
        assert_eq!(items.len(), 1, "{query}");
        assert_eq!(items[0].record_id, "old");
    }
}

#[test]
fn filter_android_packages_before_the_candidate_limit_and_send_only_keyed_tags() {
    let store = LocalStore::open_in_memory().unwrap();
    let ring = E2eeKeyring::from_secret("android-search-test").unwrap();
    store
        .set_app_custom_name(KEY, Some("買い物リスト"), 1_000)
        .unwrap();
    let mut sessions = vec![app("old", KEY, None, 10_000)];
    for i in 1..=310 {
        sessions.push(app(
            &format!("recent-{i}"),
            "android:com.other",
            None,
            10_000 + i * 20_000,
        ));
    }
    store
        .enqueue_and_cache_batch("phone", "android", None, &sessions)
        .unwrap();
    let items = search_unified_history(
        &store,
        0,
        9_000_000,
        Some("買い物"),
        None,
        "all",
        None,
        Tokyo,
        4,
        1,
    )
    .unwrap();
    assert_eq!(items[0].record_id, "old");
    let url = |kind, origin, query| {
        SansIoSync::build_cloud_history_search_url_v2(
            &ring,
            "https://example.org",
            0,
            9_000_000,
            kind,
            Some(query),
            None,
            origin,
            200,
            true,
            false,
            Some(&store),
        )
    };
    let named = url("all", None, "買い物");
    assert!(named.contains(&format!(
        "&android_tags={}",
        ring.app_tag_hex("android", KEY)
    )));
    assert!(!named.contains("買い物") && !named.contains("example.notes"));
    assert!(url("app", Some(1), "").contains("&android_apps=1"));
    assert!(!url("app", Some(0), "買い物").contains("android_"));
    assert!(!url("web", None, "買い物").contains("android_"));
    assert!(!url("all", None, "unrelated").contains("android_"));
}

#[test]
fn encrypted_android_history_merges_hot_archived_and_unsynced_sessions() {
    let store = LocalStore::open_in_memory().unwrap();
    let ring = E2eeKeyring::from_secret("android-search-test").unwrap();
    let tag = ring.app_tag_hex("android", KEY);
    let encrypted = ring
        .encrypt_json_b64(
            &format!("v1:app_ingest:{tag}"),
            &AppIngestMetaPlain {
                os: "android".into(),
                app_key: KEY.into(),
                name: "メモ帳".into(),
                browser_family: None,
            },
        )
        .unwrap();
    let cloud = json!({"app_items": [{
        "record_id": "hot", "source_id": "phone", "os": "android",
        "app_tag": tag, "enc_app_meta": encrypted, "title_tag": null,
        "enc_window_title": null, "start_at": 2_000_000, "end_at": 2_070_000,
        "active_ms": 10_000
    }]})
    .to_string();
    let archives = [encode_psta_v1(&[PstaRawRecord {
        kind: "app_session".into(),
        source_id: "phone".into(),
        os: "android".into(),
        source_browser_tag: None,
        record_id: "cold".into(),
        start_at: 1_000,
        end_at: 11_000,
        quality: 0,
        is_continued: 0,
        origin_kind: 0,
        origin_visit_id: None,
        app_tag: Some(hex::decode(&tag).unwrap().try_into().unwrap()),
        app_browser_tag: None,
        enc_app_meta: Some(URL_SAFE_NO_PAD.decode(&encrypted).unwrap()),
        name_priority: 1,
        title_tag: None,
        enc_window_title: None,
        title_bf: None,
        url_tag: None,
        domain_tag: None,
        enc_url: None,
        page_enc_title: None,
        override_enc_title: None,
        page_bf: None,
        text_a: None,
        text_b: None,
    }])];
    store
        .enqueue_and_cache_batch(
            "phone",
            "android",
            None,
            &[
                app("hot", KEY, None, 2_000_000),
                app("new", KEY, None, 4_000_000),
            ],
        )
        .unwrap();
    let search_from = |from_ms, origin, query| {
        SansIoSync::merge_and_enrich_cloud_history_with_psta(
            &store,
            Some(&ring),
            Some(&cloud),
            &archives,
            from_ms,
            5_000_000,
            "app",
            query,
            None,
            origin,
            Tokyo,
            4,
            20,
        )
        .unwrap()
        .items
    };
    let search = |origin, query| search_from(0, origin, query);
    let hits = search(Some(1), None);
    assert_eq!(
        hits.iter()
            .map(|h| h.record_id.as_str())
            .collect::<Vec<_>>(),
        ["new", "hot", "cold"]
    );
    assert!(
        hits.iter()
            .all(|h| h.origin_kind == 1 && h.active_sec == 10)
    );
    assert_eq!(hits[1].gap_sec, Some(60));
    let clipped = search_from(6_000, Some(1), None);
    assert_eq!(clipped[2].record_id, "cold");
    assert_eq!(clipped[2].start_at, 6_000);
    assert_eq!(clipped[2].active_sec, 5);
    assert_eq!(search(None, Some("メモ帳")).len(), 2);
    assert!(search(Some(0), None).is_empty());
    assert!(search(None, Some("unrelated")).is_empty());
    store
        .set_app_custom_name(KEY, Some("買い物リスト"), 6_000_000)
        .unwrap();
    assert_eq!(search(Some(1), Some("買い物")).len(), 3);
}
