use chrono::NaiveDate;
use chrono_tz::Asia::Tokyo;
use pastracker_core::analytics::{compute_apps_sites_view, logical_day_bounds};
use pastracker_core::timeline_blocks::{compute_timeline_day_view, compute_week_timeline_view};
use pastracker_core::{
    CategoryDef, CategoryRole, DeviceScope, IngestRecord, LocalStore, TimelineBlockKind,
};

const WIN_SRC: &str = "0193a000-1111-7000-8000-000000000001";
const EDGE_SRC: &str = "0193a000-1111-7000-8000-000000000002";

#[test]
fn custom_category_deletion_reassigns_apps_to_other() {
    let store = LocalStore::open_in_memory().unwrap();
    let cats = store.list_categories().unwrap();
    assert!(cats.len() >= 5);
    assert!(cats.iter().any(|c| c.id == "work" && c.role == CategoryRole::Focus));
    assert!(cats.iter().any(|c| c.id == "research" && c.role == CategoryRole::Focus));
    assert!(cats.iter().any(|c| c.id == "entertainment" && c.role == CategoryRole::Distraction));

    // Add custom category and assign an app to it
    store
        .upsert_category(
            &CategoryDef {
                id: "design".into(),
                name: "デザイン".into(),
                subtitle: "UI/UX 設計".into(),
                color_hex: "#EC4899".into(),
                role: CategoryRole::Focus,
                sort_order: 2,
                is_system: false,
            },
            1000,
        )
        .unwrap();
    store
        .upsert_entity_meta(
            "app",
            "windows:exe:figma.exe",
            Some("windows"),
            Some("Figma"),
            1,
            Some("design"),
            None,
            1000,
        )
        .unwrap();
    let meta = store.load_apps_meta_map().unwrap();
    assert_eq!(meta["windows:exe:figma.exe"].category_id, "design");

    // Deleting custom category reassigns entity back to "other"
    assert!(store.delete_category("design", 2000).unwrap());
    let meta_after = store.load_apps_meta_map().unwrap();
    assert_eq!(meta_after["windows:exe:figma.exe"].category_id, "other");
}

#[test]
fn timeline_synthesizes_blocks_and_merges_brief_detour() {
    let store = LocalStore::open_in_memory().unwrap();
    let date = NaiveDate::from_ymd_opt(2026, 12, 9).unwrap();
    let (day_start, day_end) = logical_day_bounds(date, Tokyo, 4);
    let m = |mins: i64| day_start + mins * 60_000;

    // 09:00-09:20 VS Code (work), 09:20-09:21 YouTube brief detour (1m <= 90s), 09:21-09:50 VS Code (work)
    // => Should synthesize into ONE coherent work block (09:00-09:50) with both items listed transparently.
    store
        .enqueue_and_cache_batch(
            WIN_SRC,
            "windows",
            None,
            &[
                IngestRecord::AppSession {
                    record_id: "s1".into(),
                    app_key: "windows:exe:code.exe".into(),
                    app_name: Some("Visual Studio Code".into()),
                    browser_family: None,
                    window_title: Some("timeline_blocks.rs".into()),
                    start_at: m(300),
                    end_at: m(320),
                    quality: 0,
                    is_continued: 0,
                },
                IngestRecord::AppSession {
                    record_id: "s2".into(),
                    app_key: "windows:exe:msedge.exe".into(),
                    app_name: Some("Microsoft Edge".into()),
                    browser_family: Some("edge".into()),
                    window_title: None,
                    start_at: m(320),
                    end_at: m(321),
                    quality: 0,
                    is_continued: 0,
                },
                IngestRecord::AppSession {
                    record_id: "s3".into(),
                    app_key: "windows:exe:code.exe".into(),
                    app_name: Some("Visual Studio Code".into()),
                    browser_family: None,
                    window_title: Some("timeline_blocks.rs".into()),
                    start_at: m(321),
                    end_at: m(350),
                    quality: 0,
                    is_continued: 0,
                },
            ],
        )
        .unwrap();

    store
        .enqueue_and_cache(
            EDGE_SRC,
            "windows",
            Some("edge"),
            &IngestRecord::WebSession {
                record_id: "w1".into(),
                browser_family: Some("edge".into()),
                url: "https://www.youtube.com/watch?v=short".into(),
                domain: "youtube.com".into(),
                title: Some("Quick clip".into()),
                start_at: m(320),
                end_at: m(321),
                quality: 0,
                is_continued: 0,
            },
        )
        .unwrap();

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

    let act_blocks: Vec<_> = day_vm
        .blocks
        .iter()
        .filter(|b| b.kind == TimelineBlockKind::Activity)
        .collect();
    assert_eq!(act_blocks.len(), 1);
    let blk = act_blocks[0];
    assert_eq!(blk.category_id, "work");
    assert_eq!(blk.duration_sec, 50 * 60);
    assert!(
        blk.items
            .iter()
            .any(|i| i.display_name == "Visual Studio Code" && i.session_count == 2)
    );
    assert_eq!(blk.steps.len(), 3);
    assert_eq!(blk.steps[0].display_name, "Visual Studio Code");
    assert_eq!(blk.steps[1].display_name, "YouTube");
    assert_eq!(blk.steps[2].display_name, "Visual Studio Code");
    assert_eq!(day_vm.summary.total_tracked_sec, 50 * 60);
    assert_eq!(day_vm.summary.active_block_count, 1);
    assert_eq!(day_vm.summary.start_label.as_deref(), Some("09:00"));
    assert_eq!(day_vm.summary.end_label.as_deref(), Some("09:50"));
    assert!(day_vm.summary.top_entities.iter().any(|e| e.display_name == "Visual Studio Code"));

    let apps_vm = compute_apps_sites_view(&store, date, "today", Tokyo, 4, DeviceScope::All).unwrap();
    assert!(apps_vm.total_items >= 2);
    assert!(apps_vm.items.iter().any(|i| i.display_name == "Visual Studio Code"));
}

#[test]
fn week_timeline_sums_daily_activity_from_seeded_data() {
    let store = LocalStore::open_in_memory().unwrap();
    let anchor = NaiveDate::from_ymd_opt(2026, 12, 10).unwrap();
    let (_, day_end) = logical_day_bounds(anchor, Tokyo, 4);
    let now_ms = day_end - 3_600_000;

    assert!(store.seed_sample_data_if_empty(now_ms).unwrap());

    let week_tl = compute_week_timeline_view(
        &store,
        anchor,
        Tokyo,
        4,
        DeviceScope::All,
        DeviceScope::Windows,
        now_ms,
        None,
    )
    .unwrap();
    assert_eq!(week_tl.days.len(), 7);
    assert!(week_tl.week_total_sec > 0);
    assert!(week_tl.days.iter().any(|d| !d.blocks.is_empty()));
    assert_eq!(
        week_tl.week_total_sec,
        week_tl.days.iter().map(|day| day.active_sec).sum::<u32>()
    );
}

#[test]
fn timeline_absorbs_multi_span_detour_and_leading_flash_while_keeping_long_switches_distinct() {
    let store = LocalStore::open_in_memory().unwrap();
    let date = NaiveDate::from_ymd_opt(2026, 12, 11).unwrap();
    let (day_start, day_end) = logical_day_bounds(date, Tokyo, 4);
    let s = |secs: i64| day_start + 5 * 3_600_000 + secs * 1000; // base 09:00:00

    // 09:00:00-09:00:20 Explorer (20s leading flash, other)
    // 09:00:20-09:15:00 VS Code (work)
    // 09:15:00-09:15:20 Explorer (20s, other)
    // 09:15:20-09:16:10 Slack (50s, social)
    // 09:16:10-09:16:45 Notion (35s, research)   -> total multi-span detour = 105s <= 150s
    // 09:16:45-09:30:00 VS Code (work)
    // 09:30:00-09:50:00 YouTube (20m, entertainment) -> genuine long session, must stay separate!
    store
        .enqueue_and_cache_batch(
            WIN_SRC,
            "windows",
            None,
            &[
                IngestRecord::AppSession {
                    record_id: "f0".into(),
                    app_key: "windows:exe:explorer.exe".into(),
                    app_name: Some("エクスプローラー".into()),
                    browser_family: None,
                    window_title: Some("Pastracker".into()),
                    start_at: s(0),
                    end_at: s(20),
                    quality: 0,
                    is_continued: 0,
                },
                IngestRecord::AppSession {
                    record_id: "w1".into(),
                    app_key: "windows:exe:code.exe".into(),
                    app_name: Some("Visual Studio Code".into()),
                    browser_family: None,
                    window_title: Some("App.tsx".into()),
                    start_at: s(20),
                    end_at: s(900),
                    quality: 0,
                    is_continued: 0,
                },
                IngestRecord::AppSession {
                    record_id: "d1".into(),
                    app_key: "windows:exe:explorer.exe".into(),
                    app_name: Some("エクスプローラー".into()),
                    browser_family: None,
                    window_title: Some("Downloads".into()),
                    start_at: s(900),
                    end_at: s(920),
                    quality: 0,
                    is_continued: 0,
                },
                IngestRecord::AppSession {
                    record_id: "d2".into(),
                    app_key: "windows:exe:slack.exe".into(),
                    app_name: Some("Slack".into()),
                    browser_family: None,
                    window_title: Some("#general".into()),
                    start_at: s(920),
                    end_at: s(970),
                    quality: 0,
                    is_continued: 0,
                },
                IngestRecord::AppSession {
                    record_id: "d3".into(),
                    app_key: "windows:exe:notion.exe".into(),
                    app_name: Some("Notion".into()),
                    browser_family: None,
                    window_title: Some("Design Spec".into()),
                    start_at: s(970),
                    end_at: s(1005),
                    quality: 0,
                    is_continued: 0,
                },
                IngestRecord::AppSession {
                    record_id: "w2".into(),
                    app_key: "windows:exe:code.exe".into(),
                    app_name: Some("Visual Studio Code".into()),
                    browser_family: None,
                    window_title: Some("timelineLayout.ts".into()),
                    start_at: s(1005),
                    end_at: s(1800),
                    quality: 0,
                    is_continued: 0,
                },
                IngestRecord::AppSession {
                    record_id: "e1".into(),
                    app_key: "windows:exe:msedge.exe".into(),
                    app_name: Some("Microsoft Edge".into()),
                    browser_family: Some("edge".into()),
                    window_title: None,
                    start_at: s(1800),
                    end_at: s(3000),
                    quality: 0,
                    is_continued: 0,
                },
            ],
        )
        .unwrap();

    store
        .enqueue_and_cache(
            EDGE_SRC,
            "windows",
            Some("edge"),
            &IngestRecord::WebSession {
                record_id: "yt1".into(),
                browser_family: Some("edge".into()),
                url: "https://www.youtube.com/watch?v=longvideo".into(),
                domain: "youtube.com".into(),
                title: Some("Tech Talk".into()),
                start_at: s(1800),
                end_at: s(3000),
                quality: 0,
                is_continued: 0,
            },
        )
        .unwrap();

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

    let act_blocks: Vec<_> = day_vm
        .blocks
        .iter()
        .filter(|b| b.kind == TimelineBlockKind::Activity)
        .collect();

    assert_eq!(act_blocks.len(), 2, "expected 1 merged work block + 1 distinct entertainment block");
    assert_eq!(act_blocks[0].category_id, "work");
    assert_eq!(act_blocks[0].duration_sec, 1800);
    assert!(act_blocks[0].items.iter().any(|i| i.display_name == "Visual Studio Code"));
    assert!(act_blocks[0].items.iter().any(|i| i.display_name == "Slack"));
    assert!(act_blocks[0].items.iter().any(|i| i.display_name == "Notion"));
    assert!(act_blocks[0].items.iter().any(|i| i.display_name == "エクスプローラー"));
    assert_eq!(act_blocks[0].steps.first().unwrap().display_name, "エクスプローラー");

    assert_eq!(act_blocks[1].category_id, "entertainment");
    assert_eq!(act_blocks[1].duration_sec, 1200);
}
