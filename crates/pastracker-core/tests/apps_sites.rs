use chrono::NaiveDate;
use chrono_tz::Asia::Tokyo;
use pastracker_core::analytics::{
    compute_apps_sites_view, compute_entity_detail_for_period, logical_day_bounds,
};
use pastracker_core::sync::SansIoSync;
use pastracker_core::{DeviceScope, E2eeKeyring, IngestRecord, LocalStore};
use serde_json::{Value, json};

const TRACKER: &str = "windows:exe:<localappdata>/programs/pastracker/pastracker.exe";
const EDGE: &str = "windows:exe:msedge.exe";
const CHROME: &str = "windows:exe:chrome.exe";

fn app(key: &str, family: Option<&str>, start: i64, end: i64) -> IngestRecord {
    IngestRecord::AppSession {
        record_id: format!("app-{start}"),
        app_key: key.into(),
        app_name: (key == TRACKER).then(|| "Pastracker".into()),
        browser_family: family.map(str::to_owned),
        window_title: None,
        start_at: start,
        end_at: end,
        quality: 0,
        is_continued: 0,
    }
}

#[test]
fn synced_browser_time_stays_with_each_browser_in_the_android_apps_list() {
    let date = NaiveDate::from_ymd_opt(2026, 12, 17).unwrap();
    let (midnight, _) = logical_day_bounds(date, Tokyo, 0);
    let at = |minutes: i64| midnight + minutes * 60_000;
    let pc = LocalStore::open_in_memory().unwrap();
    let phone = LocalStore::open_in_memory().unwrap();
    let key = E2eeKeyring::from_secret("apps-sync").unwrap();
    for (name, family, start, end) in [
        (TRACKER, None, 0, 1),
        (EDGE, Some("edge"), 1, 11),
        (CHROME, Some("chrome"), 11, 16),
    ] {
        pc.enqueue_and_cache(
            "pc",
            "windows",
            family,
            &app(name, family, at(start), at(end)),
        )
        .unwrap();
    }
    for (family, start, end) in [("edge", 0, 11), ("chrome", 11, 16)] {
        let web = IngestRecord::WebSession {
            record_id: format!("web-{family}"),
            browser_family: None,
            url: format!("https://{family}.example.org/"),
            domain: format!("{family}.example.org"),
            title: None,
            start_at: at(start),
            end_at: at(end),
            quality: 0,
            is_continued: 0,
        };
        pc.enqueue_and_cache(family, "windows", Some(family), &web)
            .unwrap();
    }
    let mut records = Vec::new();
    while let Some(req) =
        SansIoSync::prepare_multi_ingest_batch(&pc, &key, "pc", "windows", "normal", vec![])
            .unwrap()
    {
        let body: Value = serde_json::from_str(&req.body_json).unwrap();
        for batch in body["batches"].as_array().unwrap() {
            for record in batch["records"].as_array().unwrap() {
                records.push(
                    json!({"source_id": batch["source_id"], "os": "windows", "record": record}),
                );
            }
        }
        for item in req.items {
            pc.finalize_committed_batch(&item.batch_id, &[], at(17))
                .unwrap();
        }
    }
    let delta = json!({"latest_batch_seq": 3, "records": records});
    SansIoSync::apply_pull_delta(&phone, &key, &delta.to_string(), at(17)).unwrap();
    let check = || {
        let view =
            compute_apps_sites_view(&phone, date, "week", Tokyo, 0, DeviceScope::All).unwrap();
        let rows = &view.app_grouped_items;
        assert_eq!(rows[0].display_name, "Microsoft Edge");
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0].key, EDGE);
        assert_eq!(rows[0].duration_sec, 600);
        assert_eq!(rows[0].grouped_top_sites, ["edge.example.org"]);
        assert_eq!(rows[1].key, CHROME);
        assert_eq!(rows[1].duration_sec, 300);
        assert_eq!(rows[1].grouped_top_sites, ["chrome.example.org"]);
        assert_eq!(rows[2].key, TRACKER);
        assert_eq!(rows[2].display_name, "Pastracker");
        assert_eq!(rows[2].duration_sec, 60);
        assert!(!rows[2].is_browser);
        assert_eq!(rows[2].grouped_site_count, 0);
        assert_eq!(view.total_sec, 960);
    };
    check();
    assert!(records[0]["record"]["browser_tag"].is_null());
    assert_eq!(
        phone.query_web_sessions(at(0), at(17)).unwrap()[1]
            .browser_family
            .as_deref(),
        Some("chrome")
    );

    // Older clients cached the batch's family on unrelated apps and dropped web tags.
    phone
        .conn()
        .execute(
            "UPDATE cached_app_sessions SET browser_family='edge' WHERE app_key=?1",
            [TRACKER],
        )
        .unwrap();
    phone
        .conn()
        .execute("UPDATE cached_web_sessions SET browser_family=NULL", [])
        .unwrap();
    check();
}

#[test]
fn the_header_category_and_app_row_keep_fractional_seconds_until_summed() {
    let date = NaiveDate::from_ymd_opt(2026, 12, 17).unwrap();
    let (midnight, _) = logical_day_bounds(date, Tokyo, 0);
    let db = LocalStore::open_in_memory().unwrap();
    for start in [midnight, midnight + 2_000] {
        db.enqueue_and_cache(
            "pc",
            "windows",
            None,
            &app(TRACKER, None, start, start + 1_750),
        )
        .unwrap();
    }
    let view = compute_apps_sites_view(&db, date, "today", Tokyo, 0, DeviceScope::All).unwrap();
    assert_eq!(view.total_sec, 3);
    let row = &view.app_grouped_items[0];
    let category = view
        .category_totals
        .iter()
        .find(|category| category.category_id == row.category_id)
        .unwrap();
    assert_eq!(category.duration_sec, 3);
    assert_eq!(row.duration_sec, 3);
    assert_eq!(row.sparkline_14d[13], 3);
    assert_eq!(row.share_pct, 100.0);
}

#[test]
fn changing_the_cutoff_splits_daily_totals_and_charts_at_the_selected_hour() {
    let date = NaiveDate::from_ymd_opt(2026, 12, 17).unwrap();
    let (midnight, _) = logical_day_bounds(date, Tokyo, 0);
    let db = LocalStore::open_in_memory().unwrap();
    let key = "android:dev.pastracker.android";
    for boundary in [midnight, midnight + 4 * 3_600_000] {
        let record = app(key, None, boundary - 60_000, boundary + 120_000);
        db.enqueue_and_cache("phone", "android", None, &record)
            .unwrap();
    }
    for (cutoff, yesterday, today) in [(4, 240, 120), (0, 60, 300)] {
        let view = compute_apps_sites_view(&db, date, "today", Tokyo, cutoff, DeviceScope::Android)
            .unwrap();
        assert_eq!(view.total_sec, today);
        for row in [&view.items[0], &view.app_grouped_items[0]] {
            assert_eq!(row.duration_sec, today);
            assert_eq!(&row.sparkline_14d[12..], &[yesterday, today]);
        }
        let detail = compute_entity_detail_for_period(
            &db,
            key,
            date,
            "today",
            Tokyo,
            cutoff,
            DeviceScope::Android,
        )
        .unwrap()
        .unwrap();
        assert_eq!(detail.today_sec, today);
        assert_eq!(&detail.last_30d_sec[28..], &[yesterday, today]);
        assert_eq!(detail.all_time_sec, yesterday + today);
    }
}
