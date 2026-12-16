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
    assert_eq!(run.gap_sec, None);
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
        visit("reload", "article", 603_000, "4", 0),
        visit("reload-again", "article", 1_203_000, "5", 0),
        visit("later", "article", 2_103_001, "6", 0),
    ];
    store
        .enqueue_and_cache_batch("edge-1", "windows", Some("edge"), &records)
        .unwrap();
    for (id, time, origin) in [("copy-1", 3000, "3"), ("copy-2", 603_000, "4")] {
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
            .export_local_ndjson(0, 3_000_000)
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

#[test]
fn interleaved_browsers_and_mobile_do_not_break_reload_or_pagination_chains() {
    let store = LocalStore::open_in_memory().unwrap();
    let m = |mins: i64| mins * 60_000;
    store
        .enqueue_and_cache_batch(
            "edge-pc",
            "windows",
            Some("edge"),
            &[
                IngestRecord::WebVisit {
                    record_id: "p1".into(),
                    url: "https://example.org/catalog?sort=asc&q=desk&page=1".into(),
                    domain: "example.org".into(),
                    title: Some("検索結果 - Example".into()),
                    visited_at: m(10),
                    origin_kind: 0,
                    origin_visit_id: Some("10".into()),
                },
                IngestRecord::WebVisit {
                    record_id: "p2".into(),
                    url: "https://example.org/catalog?page=2&q=desk&sort=asc".into(),
                    domain: "example.org".into(),
                    title: Some("検索結果 (2ページ目) - Example".into()),
                    visited_at: m(14),
                    origin_kind: 0,
                    origin_visit_id: Some("11".into()),
                },
                IngestRecord::WebVisit {
                    record_id: "p3".into(),
                    url: "https://example.org/catalog?q=desk&page=3&sort=asc".into(),
                    domain: "example.org".into(),
                    title: Some("検索結果 - 3ページ目 - Example".into()),
                    visited_at: m(18),
                    origin_kind: 0,
                    origin_visit_id: Some("12".into()),
                },
            ],
        )
        .unwrap();
    // Interleaved Chrome PC visit and synced mobile visit between Edge's paginated pages
    store
        .enqueue_and_cache(
            "chrome-pc",
            "windows",
            Some("chrome"),
            &visit("chrome-other", "news", m(12), "1", 0),
        )
        .unwrap();
    store
        .enqueue_and_cache(
            "edge-pc",
            "windows",
            Some("edge"),
            &visit("mobile-sync", "mobile", m(16), "99", 1),
        )
        .unwrap();

    let items = search_unified_history(
        &store, 0, m(30), None, None, "web", None, Tokyo, 4, 2,
    )
    .unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(items[0].record_id, "p3");
    assert_eq!(items[0].pages.len(), 3);
    assert_eq!(
        items[0]
            .pages
            .iter()
            .map(|p| p.record_id.as_str())
            .collect::<Vec<_>>(),
        ["p3", "p2", "p1"]
    );
    assert_eq!(items[1].record_id, "mobile-sync");
}

#[test]
fn path_pagination_and_bing_paging_fold_within_ten_minutes_only() {
    let store = LocalStore::open_in_memory().unwrap();
    let m = |mins: i64| mins * 60_000;
    store
        .enqueue_and_cache_batch(
            "edge-pc",
            "windows",
            Some("edge"),
            &[
                IngestRecord::WebVisit {
                    record_id: "b1".into(),
                    url: "https://example.org/blog".into(),
                    domain: "example.org".into(),
                    title: Some("Tech Blog".into()),
                    visited_at: m(1),
                    origin_kind: 0,
                    origin_visit_id: Some("1".into()),
                },
                IngestRecord::WebVisit {
                    record_id: "b2".into(),
                    url: "https://example.org/blog/page/2".into(),
                    domain: "example.org".into(),
                    title: Some("Tech Blog · Page 2".into()),
                    visited_at: m(6),
                    origin_kind: 0,
                    origin_visit_id: Some("2".into()),
                },
                IngestRecord::WebVisit {
                    record_id: "b3".into(),
                    url: "https://example.org/blog/page/3".into(),
                    domain: "example.org".into(),
                    title: Some("Tech Blog · Page 3".into()),
                    visited_at: m(17), // 11m gap (> 10m pagination limit)
                    origin_kind: 0,
                    origin_visit_id: Some("3".into()),
                },
                IngestRecord::WebVisit {
                    record_id: "bing1".into(),
                    url: "https://www.bing.com/search?q=rust".into(),
                    domain: "www.bing.com".into(),
                    title: Some("rust - Bing".into()),
                    visited_at: m(20),
                    origin_kind: 0,
                    origin_visit_id: Some("4".into()),
                },
                IngestRecord::WebVisit {
                    record_id: "bing2".into(),
                    url: "https://www.bing.com/search?q=rust&first=11".into(),
                    domain: "www.bing.com".into(),
                    title: Some("rust - Bing".into()),
                    visited_at: m(24),
                    origin_kind: 0,
                    origin_visit_id: Some("5".into()),
                },
            ],
        )
        .unwrap();

    let items = search_unified_history(
        &store, 0, m(30), None, None, "web", None, Tokyo, 4, 10,
    )
    .unwrap();
    assert_eq!(items.len(), 3);
    assert_eq!(items[0].record_id, "bing2");
    assert_eq!(items[0].pages.len(), 2);
    assert_eq!(items[1].record_id, "b3");
    assert!(items[1].pages.is_empty());
    assert_eq!(items[2].record_id, "b2");
    assert_eq!(items[2].pages.len(), 2);
}

#[test]
fn entity_detail_and_timeline_deduplicate_dynamic_titles_reloads_and_reinstall_copies() {
    use chrono::NaiveDate;
    use pastracker_core::analytics::{
        compute_activity_timeline, compute_entity_detail_for_period, logical_day_bounds,
    };
    use pastracker_core::models::{ActivityTimelineEntryKind, DeviceScope, TimelineBlockKind};
    use pastracker_core::timeline_blocks::compute_timeline_day_view;

    let store = LocalStore::open_in_memory().unwrap();
    let date = NaiveDate::from_ymd_opt(2026, 12, 15).unwrap();
    let (day_start, day_end) = logical_day_bounds(date, Tokyo, 4);
    let m = |mins: i64| day_start + mins * 60_000;
    let edge_key = "windows:exe:<pf>/microsoft/edge/application/msedge.exe";

    store
        .enqueue_and_cache(
            "win-1",
            "windows",
            None,
            &IngestRecord::AppSession {
                record_id: "edge-fg".into(),
                app_key: edge_key.into(),
                app_name: Some("Microsoft Edge".into()),
                browser_family: Some("edge".into()),
                window_title: None,
                start_at: m(60),
                end_at: m(90),
                quality: 0,
                is_continued: 0,
            },
        )
        .unwrap();

    // Same X URL across dynamic unread-badge titles and a missing-title loading session
    store
        .enqueue_and_cache_batch(
            "edge-1",
            "windows",
            Some("edge"),
            &[
                IngestRecord::WebSession {
                    record_id: "ws-1".into(),
                    browser_family: Some("edge".into()),
                    url: "https://x.com/home".into(),
                    domain: "x.com".into(),
                    title: None,
                    start_at: m(60),
                    end_at: m(61),
                    quality: 0,
                    is_continued: 0,
                },
                IngestRecord::WebSession {
                    record_id: "ws-2".into(),
                    browser_family: Some("edge".into()),
                    url: "https://x.com/home".into(),
                    domain: "x.com".into(),
                    title: Some("(3) ホーム / X".into()),
                    start_at: m(61),
                    end_at: m(66),
                    quality: 0,
                    is_continued: 0,
                },
                IngestRecord::WebSession {
                    record_id: "ws-3".into(),
                    browser_family: Some("edge".into()),
                    url: "https://x.com/home".into(),
                    domain: "x.com".into(),
                    title: Some("ホーム / X".into()),
                    start_at: m(66),
                    end_at: m(70),
                    quality: 0,
                    is_continued: 0,
                },
                IngestRecord::WebVisit {
                    record_id: "v-1".into(),
                    url: "https://amazon.co.jp/gp/product/B012345678?pf_rd_r=1".into(),
                    domain: "amazon.co.jp".into(),
                    title: Some("Widget".into()),
                    visited_at: m(62),
                    origin_kind: 0,
                    origin_visit_id: Some("50".into()),
                },
                IngestRecord::WebVisit {
                    record_id: "v-2".into(),
                    url: "https://www.amazon.co.jp/dp/B012345678?th=1".into(),
                    domain: "www.amazon.co.jp".into(),
                    title: Some("Widget".into()),
                    visited_at: m(68), // 6m reload -> must collapse
                    origin_kind: 0,
                    origin_visit_id: Some("51".into()),
                },
            ],
        )
        .unwrap();
    // Reinstall copy at the exact same timestamp from another Edge profile
    store
        .enqueue_and_cache(
            "edge-reinstall",
            "windows",
            Some("edge"),
            &IngestRecord::WebVisit {
                record_id: "v-copy".into(),
                url: "https://www.amazon.co.jp/dp/B012345678".into(),
                domain: "www.amazon.co.jp".into(),
                title: Some("Widget".into()),
                visited_at: m(62),
                origin_kind: 0,
                origin_visit_id: Some("50".into()),
            },
        )
        .unwrap();

    // 1. Site detail merges all 3 sessions of https://x.com/home into 1 row with clean title
    let x_det = compute_entity_detail_for_period(
        &store, "x.com", date, "today", Tokyo, 4, DeviceScope::All,
    )
    .unwrap()
    .unwrap();
    assert_eq!(x_det.page_usages.len(), 1);
    assert_eq!(x_det.page_usages[0].title, "ホーム / X");
    assert_eq!(x_det.page_usages[0].duration_sec, 10 * 60);

    // 2. Browser detail also merges into 1 page under x.com
    let edge_det = compute_entity_detail_for_period(
        &store, edge_key, date, "today", Tokyo, 4, DeviceScope::All,
    )
    .unwrap()
    .unwrap();
    let x_group = edge_det
        .site_groups
        .iter()
        .find(|g| g.domain.as_deref() == Some("x.com"))
        .unwrap();
    assert_eq!(x_group.pages.len(), 1);
    assert_eq!(x_group.pages[0].title, "ホーム / X");
    assert_eq!(x_group.pages[0].duration_sec, 10 * 60);

    // 3. Timeline block visits and steps both deduplicate cleanly
    let day_vm = compute_timeline_day_view(
        &store,
        date,
        Tokyo,
        4,
        DeviceScope::All,
        DeviceScope::Windows,
        day_end,
        None,
    )
    .unwrap();
    let act = day_vm
        .blocks
        .iter()
        .find(|b| b.kind == TimelineBlockKind::Activity)
        .unwrap();
    assert_eq!(act.visits.len(), 1);
    assert_eq!(act.visits[0].url, "https://www.amazon.co.jp/dp/B012345678");
    let x_steps: Vec<_> = act.steps.iter().filter(|s| s.entity_key == "x.com").collect();
    assert_eq!(x_steps.len(), 1);
    assert_eq!(x_steps[0].detail_title.as_deref(), Some("ホーム / X"));

    // 4. Activity timeline also deduplicates point visits
    let tl = compute_activity_timeline(
        &store,
        date,
        Tokyo,
        4,
        DeviceScope::All,
        DeviceScope::Windows,
        day_end,
        None,
    )
    .unwrap();
    let visit_entries: Vec<_> = tl
        .entries
        .iter()
        .filter(|e| e.kind == ActivityTimelineEntryKind::Visit)
        .collect();
    assert_eq!(visit_entries.len(), 1);

    // 5. Domain filter matches legacy bare amazon.co.jp when filtering by www.amazon.co.jp
    let filtered = search_unified_history(
        &store,
        day_start,
        day_end,
        None,
        Some("www.amazon.co.jp"),
        "web",
        None,
        Tokyo,
        4,
        10,
    )
    .unwrap();
    assert_eq!(filtered.len(), 1);
}
