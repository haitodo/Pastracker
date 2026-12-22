use chrono::NaiveDate;
use chrono_tz::Asia::Tokyo;
use pastracker_core::analytics::{
    compute_activity_timeline, compute_apps_sites_view_with_live, logical_day_bounds,
};
use pastracker_core::timeline_blocks::compute_timeline_day_view;
use pastracker_core::{
    ActivityTimelineEntryKind, ActivityTimelineLive, AppSessionRecord, DeviceScope, DeviceStateRecord,
    IngestRecord, LocalStore, TimelineBlockKind,
};

const CUTOFF: u8 = 4;
const MINUTE: i64 = 60_000;
const WINDOWS: &str = "4ec7861d-324b-4cf1-98f2-efcd07b2055b";
const ANDROID: &str = "507ad7cc-c4ac-41ac-9988-b675d1ea4ae1";
const BROWSER: &str = "782dcf51-3156-4ac2-bc60-72d5b505f343";
const EDGE_KEY: &str = "windows:exe:<pf>/microsoft/edge/application/msedge.exe";

fn date() -> NaiveDate {
    NaiveDate::from_ymd_opt(2026, 12, 9).unwrap()
}

fn app(
    record_id: &str,
    app_key: &str,
    app_name: &str,
    browser_family: Option<&str>,
    window_title: Option<&str>,
    (start_at, end_at): (i64, i64),
) -> IngestRecord {
    IngestRecord::AppSession {
        record_id: record_id.into(),
        app_key: app_key.into(),
        app_name: Some(app_name.into()),
        browser_family: browser_family.map(str::to_owned),
        window_title: window_title.map(str::to_owned),
        start_at,
        end_at,
        quality: 0,
        is_continued: 0,
    }
}

fn visit(record_id: &str, domain: &str, path: &str, title: &str, visited_at: i64) -> IngestRecord {
    IngestRecord::WebVisit {
        record_id: record_id.into(),
        url: format!("https://{domain}/{path}"),
        domain: domain.into(),
        title: Some(title.into()),
        visited_at,
        origin_kind: 0,
        origin_visit_id: None,
    }
}

#[test]
fn a_live_idle_interval_extends_its_checkpoint_in_every_view() {
    let store = LocalStore::open_in_memory().unwrap();
    let (start, _) = logical_day_bounds(date(), Tokyo, CUTOFF);
    let now = start + 10 * MINUTE;
    let idle_start = start + 2 * MINUTE;
    store
        .enqueue_and_cache_batch(
            WINDOWS,
            "windows",
            None,
            &[
                app("editor", "windows:exe:editor.exe", "Editor", None, None, (start, now)),
                IngestRecord::DeviceState {
                    record_id: "checkpoint".into(),
                    state_kind: "presence".into(),
                    state: "away".into(),
                    start_at: idle_start,
                    end_at: idle_start + MINUTE,
                    quality: 0,
                    is_continued: 0,
                },
            ],
        )
        .unwrap();
    let live = ActivityTimelineLive {
        foreground: None,
        states: vec![DeviceStateRecord {
            record_id: "live".into(),
            source_id: WINDOWS.into(),
            state_kind: "presence".into(),
            state: "away".into(),
            start_at: idle_start,
            end_at: now,
            quality: 0,
            is_continued: 0,
        }],
    };
    let scope = DeviceScope::Windows;
    let apps = compute_apps_sites_view_with_live(
        &store, date(), "today", Tokyo, CUTOFF, scope, Some(&live),
    )
    .unwrap();
    let timeline = compute_activity_timeline(
        &store, date(), Tokyo, CUTOFF, scope, scope, now, Some(live.clone()),
    )
    .unwrap();
    let day = compute_timeline_day_view(
        &store, date(), Tokyo, CUTOFF, scope, scope, now, Some(live),
    )
    .unwrap();

    assert_eq!(apps.total_sec, 120);
    assert_eq!(timeline.active_sec, apps.total_sec);
    assert_eq!(day.active_sec, apps.total_sec);
    let mut idle = timeline.entries.iter().filter(|e| e.kind == ActivityTimelineEntryKind::Idle);
    let entry = idle.next().unwrap();
    assert_eq!((entry.start_at, entry.end_at), (idle_start, now));
    assert!(entry.is_current && idle.next().is_none());
    let block = day.blocks.iter().find(|b| b.kind == TimelineBlockKind::Idle).unwrap();
    assert_eq!((block.start_at, block.end_at), (idle_start, now));
    assert!(block.is_current);
}

#[test]
fn timeline_clips_browser_and_device_activity_to_the_logical_day() {
    let store = LocalStore::open_in_memory().unwrap();
    let (start, end) = logical_day_bounds(date(), Tokyo, CUTOFF);

    store
        .enqueue_and_cache_batch(
            WINDOWS,
            "windows",
            None,
            &[
                app(
                    "edge",
                    EDGE_KEY,
                    "Microsoft Edge",
                    Some("edge"),
                    None,
                    (start - MINUTE, start + 3 * MINUTE),
                ),
                IngestRecord::DeviceState {
                    record_id: "idle".into(),
                    state_kind: "presence".into(),
                    state: "away".into(),
                    start_at: start + MINUTE,
                    end_at: start + 2 * MINUTE,
                    quality: 0,
                    is_continued: 0,
                },
            ],
        )
        .unwrap();
    store
        .enqueue_and_cache_batch(
            BROWSER,
            "windows",
            Some("edge"),
            &[
                IngestRecord::WebSession {
                    record_id: "docs-session".into(),
                    browser_family: Some("edge".into()),
                    url: "https://example.org/docs".into(),
                    domain: "example.org".into(),
                    title: Some("Documentation".into()),
                    start_at: start - 2 * MINUTE,
                    end_at: start + 4 * MINUTE,
                    quality: 0,
                    is_continued: 0,
                },
                visit("included", "example.net", "read", "Reading", start),
                visit("exclusive-end", "example.net", "next", "Next day", end),
            ],
        )
        .unwrap();
    store
        .enqueue_and_cache_batch(
            ANDROID,
            "android",
            None,
            &[
                app(
                    "reader",
                    "android:org.example.reader",
                    "Reader",
                    None,
                    None,
                    (start, start + 2 * MINUTE),
                ),
                app(
                    "maps",
                    "android:org.example.maps",
                    "Maps",
                    None,
                    None,
                    (end - MINUTE, end + MINUTE),
                ),
            ],
        )
        .unwrap();

    let for_scope = |scope| {
        compute_activity_timeline(
            &store,
            date(),
            Tokyo,
            CUTOFF,
            scope,
            DeviceScope::Windows,
            end,
            None,
        )
        .unwrap()
    };
    let all = for_scope(DeviceScope::All);
    let windows = for_scope(DeviceScope::Windows);
    let android = for_scope(DeviceScope::Android);

    assert_eq!(all.active_sec, 240);
    assert_eq!(all.windows_sec, 120);
    assert_eq!(all.android_sec, 180);
    assert_eq!(windows.active_sec, 120);
    assert_eq!(android.active_sec, 180);
    assert!(
        all.entries
            .windows(2)
            .all(|pair| pair[0].start_at >= pair[1].start_at)
    );
    let spans = |kind| {
        windows
            .entries
            .iter()
            .filter(move |entry| entry.kind == kind)
            .map(|entry| (entry.start_at, entry.end_at))
            .collect::<Vec<_>>()
    };
    assert_eq!(
        spans(ActivityTimelineEntryKind::Website),
        vec![
            (start + 2 * MINUTE, start + 3 * MINUTE),
            (start, start + MINUTE)
        ]
    );
    assert_eq!(
        spans(ActivityTimelineEntryKind::Visit),
        vec![(start, start)]
    );
    assert_eq!(
        spans(ActivityTimelineEntryKind::Idle),
        vec![(start + MINUTE, start + 2 * MINUTE)]
    );
    assert!(spans(ActivityTimelineEntryKind::App).is_empty());
    assert!(
        android
            .entries
            .iter()
            .all(|entry| entry.kind == ActivityTimelineEntryKind::App)
    );
    assert_eq!(
        (android.entries[0].start_at, android.entries[0].end_at),
        (end - MINUTE, end)
    );
}

#[test]
fn timeline_reapplies_builtin_exclusions_and_shields_paused_intervals() {
    let store = LocalStore::open_in_memory().unwrap();
    store.set_kv("windows_source_id", WINDOWS).unwrap();
    let (start, _) = logical_day_bounds(date(), Tokyo, CUTOFF);
    let editor_app = "windows:exe:<pf>/example/editor.exe";
    let keepass_app = "windows:exe:<pf>/keepassxc/keepassxc.exe";
    store
        .enqueue_and_cache_batch(
            WINDOWS,
            "windows",
            None,
            &[
                app(
                    "editor",
                    editor_app,
                    "Editor",
                    None,
                    Some("notes — user@example.com — Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature0123456789"),
                    (start, start + 4 * MINUTE),
                ),
                app(
                    "keepass",
                    keepass_app,
                    "KeePassXC",
                    None,
                    Some("Master Vault"),
                    (start, start + MINUTE),
                ),
            ],
        )
        .unwrap();
    store
        .enqueue_and_cache_batch(
            BROWSER,
            "windows",
            None,
            &[
                visit(
                    "normal",
                    "example.org",
                    "docs?access_token=supersecret123",
                    "Guide for user@example.com",
                    start,
                ),
                visit(
                    "paused",
                    "example.net",
                    "during-pause",
                    "No collection",
                    start + MINUTE,
                ),
                visit(
                    "dropped",
                    "vault.bitwarden.com",
                    "dropped-path",
                    "dropped-title",
                    start,
                ),
            ],
        )
        .unwrap();
    store.set_pause(start + MINUTE, Some(MINUTE)).unwrap();
    store
        .resume_if_due_or_manual(WINDOWS, "windows", start + 2 * MINUTE, false)
        .unwrap();
    store.set_pause(start + 3 * MINUTE, None).unwrap();

    let result = compute_activity_timeline(
        &store,
        date(),
        Tokyo,
        CUTOFF,
        DeviceScope::Windows,
        DeviceScope::Windows,
        start + 4 * MINUTE,
        None,
    )
    .unwrap();

    assert_eq!(result.active_sec, 120);
    assert_eq!(
        result
            .entries
            .iter()
            .filter(|entry| entry.kind == ActivityTimelineEntryKind::Gap)
            .count(),
        2
    );
    assert_eq!(
        result
            .entries
            .iter()
            .filter(|entry| entry.kind == ActivityTimelineEntryKind::Visit)
            .count(),
        1
    );
    let payload = serde_json::to_string(&result).unwrap();
    for secret in [
        "supersecret123",
        "user@example.com",
        "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
        "during-pause",
        "vault.bitwarden.com",
        "dropped-path",
        "dropped-title",
        "keepassxc.exe",
        "Master Vault",
    ] {
        assert!(
            !payload.contains(secret),
            "timeline exposed excluded/sanitized detail: {secret}"
        );
    }
}

#[test]
fn timeline_marks_live_foreground_until_collection_pauses() {
    let store = LocalStore::open_in_memory().unwrap();
    store.set_kv("windows_source_id", WINDOWS).unwrap();
    let (start, _) = logical_day_bounds(date(), Tokyo, CUTOFF);
    let now = start + 3 * MINUTE;
    store
        .enqueue_and_cache(
            BROWSER,
            "windows",
            Some("edge"),
            &IngestRecord::WebSession {
                record_id: "background-browser".into(),
                browser_family: Some("edge".into()),
                url: "https://example.org/reading".into(),
                domain: "example.org".into(),
                title: Some("Background page".into()),
                start_at: start,
                end_at: now,
                quality: 0,
                is_continued: 0,
            },
        )
        .unwrap();
    let live = |end_at| ActivityTimelineLive {
        foreground: Some(AppSessionRecord {
            record_id: "open-editor".into(),
            source_id: WINDOWS.into(),
            os: "windows".into(),
            app_key: "windows:exe:<pf>/example/editor.exe".into(),
            app_name: Some("Editor".into()),
            browser_family: None,
            window_title: Some("Working outline".into()),
            start_at: start - MINUTE,
            end_at,
            quality: 0,
            is_continued: 0,
        }),
        states: Vec::new(),
    };
    let read = |end_at| {
        compute_activity_timeline(
            &store,
            date(),
            Tokyo,
            CUTOFF,
            DeviceScope::Windows,
            DeviceScope::Windows,
            now,
            Some(live(end_at)),
        )
        .unwrap()
    };

    let active = read(now);
    assert_eq!(active.active_sec, 180);
    assert_eq!(active.entries.len(), 1);
    let foreground = &active.entries[0];
    assert_eq!(foreground.kind, ActivityTimelineEntryKind::App);
    assert_eq!((foreground.start_at, foreground.end_at), (start, now));
    assert!(foreground.is_current);

    let pause_started_at = start + 2 * MINUTE;
    store.set_pause(pause_started_at, None).unwrap();
    let paused = read(pause_started_at);
    assert_eq!(paused.active_sec, 120);
    assert_eq!(paused.entries.len(), 2);
    assert_eq!(paused.entries[0].kind, ActivityTimelineEntryKind::Gap);
    assert!(paused.entries[0].is_current);
    assert_eq!(paused.entries[1].kind, ActivityTimelineEntryKind::App);
    assert!(!paused.entries[1].is_current);
}
