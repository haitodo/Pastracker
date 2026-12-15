use chrono_tz::Asia::Tokyo;
use pastracker_core::analytics::search_unified_history;
use pastracker_core::sync::SansIoSync;
use pastracker_core::{E2eeKeyring, IngestRecord, LocalStore};
use serde_json::json;

fn visit(id: &str, path: &str, at: i64, origin_id: &str, origin: u8) -> IngestRecord {
    IngestRecord::WebVisit {
        record_id: id.into(),
        url: format!("https://example.org/{path}"),
        domain: "example.org".into(),
        title: None,
        visited_at: at,
        origin_kind: origin,
        origin_visit_id: Some(origin_id.into()),
    }
}

fn history(store: &LocalStore, query: Option<&str>, limit: usize) -> Vec<String> {
    search_unified_history(
        store, 0, 86_400_000, query, None, "web", None, Tokyo, 4, limit,
    )
    .unwrap()
    .into_iter()
    .map(|v| v.record_id)
    .collect()
}

#[test]
fn page_runs_are_expandable_before_limit_and_respect_search_meaning_and_elapsed_time() {
    let store = LocalStore::open_in_memory().unwrap();
    let mut records = Vec::new();
    for (index, path) in [
        "catalog?page=1&q=desk", "catalog?page=2&q=desk", "catalog?page=3&q=desk",
        "catalog?page=4&q=chair", "catalog?page=5&q=chair&id=1", "catalog?page=6&q=chair&id=2",
    ].iter().enumerate() {
        let n = index + 1;
        let at = n as i64 * 10_000;
        let mut item = visit(&format!("v{n}"), path, at, &n.to_string(), 0);
        if let IngestRecord::WebVisit { title, .. } = &mut item {
            *title = Some("Catalog".into());
        }
        records.push(item);
        records.push(IngestRecord::WebSession {
            record_id: format!("s{n}"), browser_family: Some("edge".into()),
            url: format!("https://example.org/{path}"), domain: "example.org".into(),
            title: None, start_at: at + 20, end_at: at + 5020, quality: 0, is_continued: 0,
        });
    }
    store.enqueue_and_cache_batch("edge", "windows", Some("edge"), &records).unwrap();
    let items = search_unified_history(
        &store, 0, 100_000, None, None, "web", None, Tokyo, 4, 4,
    ).unwrap();
    assert_eq!(items.len(), 4);
    let run = &items[3];
    assert_eq!((run.start_at, run.end_at, run.active_sec), (10_000, 30_000, 15));
    assert_eq!(run.pages.len(), 3);
    assert!(run.url.as_deref().unwrap().ends_with("page=3&q=desk"));
    assert!(run.pages[2].url.ends_with("page=1&q=desk"));
    assert_eq!(history(&store, Some("page=2"), 1), ["v2"]);
    assert_eq!(store.queue_counts().unwrap().0, 12);
}

#[test]
fn replay_sorted_before_original_does_not_break_a_reload_chain_or_merge_google_modes() {
    let store = LocalStore::open_in_memory().unwrap();
    let add = |src: &str, record: &str, at, id: &str, params: &str| {
        store.enqueue_and_cache(src, "windows", Some("edge"), &IngestRecord::WebVisit {
            record_id: record.into(), url: format!("https://www.google.com/search?q=chair{params}"),
            domain: "www.google.com".into(), title: Some("Search".into()),
            visited_at: at, origin_kind: 0, origin_visit_id: Some(id.into()),
        }).unwrap();
    };
    add("z-original", "search", 1000, "11", "&biw=100");
    add("a-reinstall", "copy", 5000, "12", "&udm=2&biw=100");
    add("z-original", "image", 5000, "12", "&udm=2&biw=100");
    add("z-original", "reload", 14418, "13", "&udm=2&biw=500");
    assert_eq!(history(&store, None, 1), ["image"]);
    assert_eq!(history(&store, None, 20), ["image", "search"]);
}

#[test]
fn legacy_reloads_fold_before_limit_without_losing_revisits_or_changing_exports() {
    let store = LocalStore::open_in_memory().unwrap();
    let records = [
        visit("initial", "article", 1000, "1", 0),
        visit("other", "other", 2000, "2", 0),
        visit("return", "article", 3000, "3", 0),
        visit("reload", "article", 63_000, "4", 0),
        visit("reload-again", "article", 110_000, "5", 0),
        visit("later", "article", 170_001, "6", 0),
    ];
    store
        .enqueue_and_cache_batch("edge-1", "windows", Some("edge"), &records)
        .unwrap();
    for (id, time, origin) in [("copy-1", 3000, "3"), ("copy-2", 63_000, "4")] {
        store
            .enqueue_and_cache(
                "edge-2",
                "windows",
                Some("edge"),
                &visit(id, "article", time, origin, 0),
            )
            .unwrap();
    }
    assert_eq!(history(&store, None, 3), ["later", "return", "other"]);
    assert_eq!(
        history(&store, Some("article"), 20),
        ["later", "return", "initial"]
    );
    assert_eq!(
        store
            .export_local_ndjson(0, 200_000)
            .unwrap()
            .lines()
            .count(),
        8
    );
    assert_eq!(store.queue_counts().unwrap().0, 8);
}

#[test]
fn preserve_sources_origins_explicit_shares_pauses_and_day_boundaries() {
    let store = LocalStore::open_in_memory().unwrap();
    store.set_pause(2000, None).unwrap();
    store
        .resume_if_due_or_manual("host", "windows", 3000, true)
        .unwrap();
    let cutoff = 19 * 3_600_000; // 04:00 JST the next day
    let records = [
        visit("before", "a", 1000, "1", 0),
        visit("after", "a", 4000, "2", 0),
        visit("remote", "a", 5000, "3", 1),
        visit("mobile-1", "a", 6000, "android_share", 1),
        visit("mobile-2", "a", 7000, "android_share", 1),
        visit("yesterday", "a", cutoff - 1, "4", 0),
        visit("today", "a", cutoff, "5", 0),
    ];
    store
        .enqueue_and_cache_batch("edge-1", "windows", Some("edge"), &records)
        .unwrap();
    store
        .enqueue_and_cache(
            "edge-2",
            "windows",
            Some("edge"),
            &visit("independent", "a", 4000, "42", 0),
        )
        .unwrap();
    assert_eq!(history(&store, None, 20).len(), 8);
}

#[test]
fn merge_local_and_encrypted_cloud_before_grouping_and_respect_the_last_result() {
    let store = LocalStore::open_in_memory().unwrap();
    let ring = E2eeKeyring::from_secret("history-search-test").unwrap();
    let cloud = |id: &str, source: &str, path: &str, at: i64, origin: Option<&str>| {
        let url = format!("https://example.org/{path}");
        let tag = ring.url_tag_hex(&url);
        json!({
            "record_id": id, "source_id": source, "url_tag": tag,
            "enc_url": ring.encrypt_str_b64(&format!("v1:page_url:{tag}"), &url).unwrap(),
            "visited_at": at, "origin_kind": 0, "origin_visit_id": origin,
        })
    };
    let response = |local_origin: Option<&str>| {
        json!({ "web_items": [
            cloud("reload", "edge-1", "a", 8000, Some("8")),
            cloud("copy", "edge-2", "a", 7000, Some("7")),
            cloud("local", "edge-1", "a", 7000, local_origin),
            cloud("earlier", "edge-1", "a", 5000, Some("5")),
            cloud("oldest", "edge-1", "a", 1000, Some("1")),
        ]})
        .to_string()
    };
    let local = [
        visit("local", "a", 7000, "7", 0),
        visit("detour", "b", 6000, "6", 0),
        visit("next-detour", "b", 4000, "4", 0),
    ];
    store
        .enqueue_and_cache_batch("edge-1", "windows", Some("edge"), &local)
        .unwrap();
    let search = |limit| {
        SansIoSync::merge_and_enrich_cloud_history(
            &store,
            Some(&ring),
            Some(&response(None)),
            0,
            10_000,
            "web",
            None,
            None,
            None,
            Tokyo,
            4,
            limit,
        )
        .unwrap()
        .items
        .into_iter()
        .map(|item| item.record_id)
        .collect::<Vec<_>>()
    };
    assert_eq!(
        search(10),
        ["local", "detour", "earlier", "next-detour", "oldest"]
    );
    assert_eq!(search(2), ["local", "detour"]);

    // A cloud-only query returns just the matches, without the intervening
    // visits 4 and 6. Only 7 and 8 are demonstrably consecutive.
    let cloud_only = SansIoSync::merge_and_enrich_cloud_history(
        &LocalStore::open_in_memory().unwrap(),
        Some(&ring),
        Some(&response(Some("7"))),
        0,
        10_000,
        "web",
        Some("example.org/a"),
        None,
        None,
        Tokyo,
        4,
        10,
    )
    .unwrap();
    assert_eq!(
        cloud_only
            .items
            .iter()
            .map(|v| v.start_at)
            .collect::<Vec<_>>(),
        [7000, 5000, 1000]
    );
}
