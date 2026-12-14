use chrono::NaiveDate;
use chrono_tz::Asia::Tokyo;
use pastracker_core::analytics::{
    compute_apps_sites_view, compute_entity_detail, logical_day_bounds,
};
use pastracker_core::app_names::{AppNameResolver, valid_name};
use pastracker_core::sync::SansIoSync;
use pastracker_core::timeline_blocks::compute_timeline_day_view;
use pastracker_core::{DeviceScope, E2eeKeyring, IngestRecord, LocalStore};
use serde_json::json;

const EDGE: &str = "windows:exe:<pf86>/microsoft/edge/application/msedge.exe";
const RDP: &str = "windows:exe:<windir>/system32/mstsc.exe";
const TOOL: &str = "windows:exe:<localappdata>/vendor/mytool.exe";

fn date() -> NaiveDate {
    NaiveDate::from_ymd_opt(2026, 12, 12).unwrap()
}

fn start() -> i64 {
    logical_day_bounds(date(), Tokyo, 4).0 + 60_000
}

fn record(key: &str, name: Option<&str>, offset: i64) -> IngestRecord {
    IngestRecord::AppSession {
        record_id: format!("app-{offset}"),
        app_key: key.into(),
        app_name: name.map(str::to_owned),
        browser_family: None,
        window_title: None,
        start_at: start() + offset,
        end_at: start() + offset + 300_000,
        quality: 0,
        is_continued: 0,
    }
}

fn check_views(store: &LocalStore, key: &str, expected: &str) {
    let apps = compute_apps_sites_view(store, date(), "today", Tokyo, 4, DeviceScope::All).unwrap();
    for items in [&apps.items, &apps.app_grouped_items] {
        assert_eq!(
            items.iter().find(|it| it.key == key).unwrap().display_name,
            expected
        );
    }
    let detail = compute_entity_detail(store, key, date(), Tokyo, 4, DeviceScope::All)
        .unwrap()
        .unwrap();
    assert_eq!(detail.display_name, expected);
    let day = compute_timeline_day_view(
        store,
        date(),
        Tokyo,
        4,
        DeviceScope::All,
        DeviceScope::Windows,
        start() + 3_600_000,
        None,
    )
    .unwrap();
    assert_eq!(day.summary.top_entities[0].display_name, expected);
    assert_eq!(
        day.blocks
            .iter()
            .flat_map(|b| &b.steps)
            .next()
            .unwrap()
            .display_name,
        expected
    );
}

fn ring() -> E2eeKeyring {
    E2eeKeyring::from_secret(&E2eeKeyring::generate_master_key()).unwrap()
}

fn pull(store: &LocalStore, ring: &E2eeKeyring, apps: serde_json::Value) {
    let delta = json!({"latest_batch_seq":1, "latest_meta_seq":2, "apps_meta":apps});
    SansIoSync::apply_pull_delta(store, ring, &delta.to_string(), start() + 900_000).unwrap();
}

#[test]
fn never_uses_a_key_path_or_package_as_a_label() {
    let names = AppNameResolver::default();
    for bad in [
        "",
        "  ",
        TOOL,
        EDGE,
        " WINDOWS:EXE:BAD ",
        r"C:\Tools\Thing.exe",
        "c:/private/a",
        "<windir>/foo.exe",
        "android:com.example.app",
        "windows:aumid:Foo!Bar",
        "browser:edge",
        r"\\server\tool.exe",
    ] {
        assert!(valid_name(TOOL, bad).is_none(), "{bad}");
        assert_eq!(names.resolve(TOOL, Some(bad), None), "mytool");
    }
    for (key, label) in [
        ("windows:aumid:Contoso.Photo_1234!App", "Photo"),
        ("android:org.example.editor", "editor"),
        ("browser:edge", "Microsoft Edge"),
        ("windows:exe:<pf>/barcode.exe", "barcode"),
        ("windows:exe:<pf>/notmsedge.exe", "notmsedge"),
        ("windows:exe:<windir>/explorer.exe", "エクスプローラー"),
        ("windows:exe:windows:exe:bad.exe", "不明なアプリ"),
        ("windows:exe:", "不明なアプリ"),
        ("android:", "不明なアプリ"),
    ] {
        assert_eq!(names.resolve(key, Some(key), None), label);
    }
    assert_eq!(
        names.resolve(
            "android:org.example.editor",
            Some("org.example.editor"),
            None
        ),
        "editor"
    );
}

#[test]
fn category_edits_do_not_rename_apps_and_explicit_reset_restores_auto_name() {
    for (key, input, expected) in [
        (
            RDP,
            "Remote Desktop Connection",
            "リモート デスクトップ接続",
        ),
        (EDGE, EDGE, "Microsoft Edge"),
        (TOOL, "社内ツール", "社内ツール"),
    ] {
        let store = LocalStore::open_in_memory().unwrap();
        store
            .enqueue_and_cache("pc", "windows", None, &record(key, Some(input), 0))
            .unwrap();
        let category = || {
            store
                .upsert_entity_meta("app", key, None, None, 1, Some("work"), None, start())
                .unwrap()
        };
        category();
        check_views(&store, key, expected);
        assert!(store.load_app_names().unwrap().custom_name(key).is_none());
        store
            .set_app_custom_name(key, Some(" My PC "), start())
            .unwrap();
        category();
        assert!(store.set_app_custom_name(key, Some(EDGE), start()).is_err());
        check_views(&store, key, "My PC");
        store.set_app_custom_name(key, None, start()).unwrap();
        check_views(&store, key, expected);
        assert_eq!(store.load_apps_meta_map().unwrap()[key].category_id, "work");
    }
}

#[test]
fn android_labels_are_scoped_cached_and_only_added_before_batch_assignment() {
    let store = LocalStore::open_in_memory().unwrap();
    let key = "android:org.example.editor";
    store
        .enqueue_and_cache("phone", "android", None, &record(key, None, 0))
        .unwrap();
    store
        .enqueue_and_cache("phone", "android", None, &record(key, None, 600_000))
        .unwrap();
    store.assign_batch_id("sending", &["app-0".into()]).unwrap();
    assert_eq!(
        store.app_names_due("phone", "android", start()).unwrap(),
        [key]
    );
    assert!(
        store
            .app_names_due("other", "android", start())
            .unwrap()
            .is_empty()
    );
    store
        .remember_android_names(&[(key.into(), "メモ帳".into())].into(), start())
        .unwrap();
    assert!(
        store
            .app_names_due("phone", "android", start())
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        store
            .app_names_due("phone", "android", start() + 8 * 86_400_000)
            .unwrap(),
        [key]
    );
    store
        .enqueue_and_cache("phone", "android", None, &record(key, None, 1_200_000))
        .unwrap();
    let (_, _, records) = store
        .take_unassigned_pending_for_next_source("phone", 20)
        .unwrap()
        .unwrap();
    assert_eq!(records.len(), 2);
    for record in records {
        assert!(
            matches!(record, IngestRecord::AppSession { app_name: Some(name), .. } if name == "メモ帳")
        );
    }
    let (_, _, _, inflight) = store
        .load_inflight_batch_with_source("phone")
        .unwrap()
        .unwrap();
    assert!(matches!(
        inflight[0],
        IngestRecord::AppSession { app_name: None, .. }
    ));
    check_views(&store, key, "メモ帳");
}

#[test]
fn registration_repair_skips_exclusions_and_respects_a_live_checkpoint() {
    let store = LocalStore::open_in_memory().unwrap();
    store
        .enqueue_and_cache(
            "pc",
            "windows",
            None,
            &record("windows:exe:<pf>/keepassxc/keepassxc.exe", None, 0),
        )
        .unwrap();
    store
        .save_active_checkpoint(&pastracker_core::ActiveSessionCheckpoint {
            state_slot: "foreground".into(),
            source_id: "pc".into(),
            os: "windows".into(),
            kind: "app_session".into(),
            key: TOOL.into(),
            display_name: Some("Runtime".into()),
            browser_family: None,
            window_title: None,
            start_at: start(),
            last_checkpoint_at: start() + 10_000,
            quality: 0,
            is_continued: 0,
        })
        .unwrap();
    store
        .repair_windows_registrations("pc", start() + 20_000, |key| {
            assert_eq!(key, TOOL, "excluded apps should never reach the lookup");
            Some("Registered Tool".into())
        })
        .unwrap();
    assert_eq!(
        store.load_app_names().unwrap().resolve(TOOL, None, None),
        "Registered Tool"
    );
}

#[test]
fn shell_repairs_local_history_even_when_the_file_description_is_fresh() {
    for (key, old, registered) in [
        (
            "windows:exe:<pf86>/lionfx_c2/jre/bin/javaw.exe",
            Some("Java(TM) Platform SE binary"),
            "LION FX C2",
        ),
        (
            "windows:aumid:OpenAI.Codex_2p2nqsd0c76g0!App",
            None,
            "ChatGPT",
        ),
    ] {
        let store = LocalStore::open_in_memory().unwrap();
        for offset in [0, 400_000] {
            store
                .enqueue_and_cache("pc", "windows", None, &record(key, old, offset))
                .unwrap();
        }
        store
            .assign_batch_id("inflight", &["app-0".into()])
            .unwrap();
        store
            .repair_windows_registrations("another", start(), |_| panic!("wrong device"))
            .unwrap();
        for _ in 0..2 {
            store
                .repair_windows_registrations("pc", start() + 800_000, |k| {
                    assert_eq!(k, key);
                    Some(registered.into())
                })
                .unwrap();
        }
        store
            .enqueue_and_cache("pc", "windows", None, &record(key, old, 900_000))
            .unwrap();
        store
            .remember_local_app_name(key, "windows", "Generic host", start() + 1_500_000)
            .unwrap();
        check_views(&store, key, registered);
        store
            .set_app_custom_name(key, Some("手動の表示名"), start())
            .unwrap();
        store
            .repair_windows_registrations("pc", start() + 1_600_000, |_| Some(registered.into()))
            .unwrap();
        check_views(&store, key, "手動の表示名");
        store
            .set_app_custom_name(key, None, start() + 1000)
            .unwrap();
        check_views(&store, key, registered);
        let (_, _, pending) = store
            .take_unassigned_pending_for_next_source("pc", 20)
            .unwrap()
            .unwrap();
        assert_eq!(pending.len(), 2);
        for row in pending {
            assert!(
                matches!(row, IngestRecord::AppSession { app_name: Some(name), app_key, .. } if name == registered && app_key == key)
            );
        }
        let (_, _, _, inflight) = store
            .load_inflight_batch_with_source("pc")
            .unwrap()
            .unwrap();
        assert!(
            matches!(&inflight[0], IngestRecord::AppSession { app_name, .. } if app_name.as_deref() == old)
        );
    }
}

#[test]
fn missing_or_corrupt_names_survive_encryption_as_absent() {
    let ring = ring();
    for (key, value) in [
        (EDGE, None),
        (EDGE, Some(EDGE)),
        (RDP, Some("  ")),
        (TOOL, Some("mytool")),
    ] {
        let rec = record(key, value, 0);
        let enc = SansIoSync::encrypt_ingest_record(
            &ring,
            "windows",
            None,
            &rec,
            &mut Default::default(),
            &mut Default::default(),
        )
        .unwrap();
        assert_eq!(serde_json::to_value(&enc).unwrap()["name_priority"], 0);
        let (_, _, plain) = SansIoSync::decrypt_ingest_record(&ring, "windows", &enc).unwrap();
        assert!(matches!(
            &plain,
            IngestRecord::AppSession { app_name: None, .. }
        ));
        let store = LocalStore::open_in_memory().unwrap();
        store
            .enqueue_and_cache("pc", "windows", None, &plain)
            .unwrap();
        check_views(
            &store,
            key,
            match key {
                EDGE => "Microsoft Edge",
                RDP => "リモート デスクトップ接続",
                _ => "mytool",
            },
        );
    }
}

#[test]
fn late_acknowledgement_cannot_lose_a_newer_rename() {
    let ring = ring();
    let store = LocalStore::open_in_memory().unwrap();
    store.set_app_custom_name(EDGE, Some("初回"), 100).unwrap();
    let first = SansIoSync::prepare_meta_push(&store, &ring)
        .unwrap()
        .unwrap();
    store
        .set_app_custom_name(EDGE, Some("変更後"), 101)
        .unwrap();
    SansIoSync::apply_meta_push_ack(&store, &first.mutation_keys, r#"{"ok":true}"#).unwrap();
    let queued = store.list_pending_meta_mutations().unwrap();
    assert_eq!(queued.len(), 1);
    assert_eq!(queued[0].updated_at, 101);
}

#[test]
fn browser_name_applies_even_when_web_activity_covers_the_entire_session() {
    let store = LocalStore::open_in_memory().unwrap();
    store
        .enqueue_and_cache("pc", "windows", None, &record(EDGE, Some(EDGE), 0))
        .unwrap();
    store
        .enqueue_and_cache(
            "ext",
            "windows",
            Some("edge"),
            &IngestRecord::WebSession {
                record_id: "web".into(),
                browser_family: Some("edge".into()),
                url: "https://example.org/".into(),
                domain: "example.org".into(),
                title: None,
                start_at: start(),
                end_at: start() + 300_000,
                quality: 0,
                is_continued: 0,
            },
        )
        .unwrap();
    store
        .set_app_custom_name(EDGE, Some("仕事のブラウザ"), start())
        .unwrap();
    let apps =
        compute_apps_sites_view(&store, date(), "today", Tokyo, 4, DeviceScope::All).unwrap();
    assert_eq!(apps.app_grouped_items[0].display_name, "仕事のブラウザ");
    assert_eq!(apps.items[0].key, "example.org");
    let detail = compute_entity_detail(&store, EDGE, date(), Tokyo, 4, DeviceScope::All)
        .unwrap()
        .unwrap();
    assert_eq!(detail.display_name, "仕事のブラウザ");
    assert_eq!(detail.key, EDGE);
}

#[test]
fn name_changes_and_resets_sync_independently_of_category_clock() {
    let ring = ring();
    let source = LocalStore::open_in_memory().unwrap();
    let target = LocalStore::open_in_memory().unwrap();
    let push = || {
        let batch = SansIoSync::prepare_meta_push(&source, &ring)
            .unwrap()
            .unwrap();
        assert!(!batch.body_json.contains(TOOL));
        assert!(!batch.body_json.contains("作業用"));
        SansIoSync::apply_meta_push_ack(&source, &batch.mutation_keys, r#"{"ok":true}"#).unwrap();
        serde_json::from_str::<serde_json::Value>(&batch.body_json).unwrap()["apps_meta"].clone()
    };
    source
        .set_app_custom_name(TOOL, Some("作業用"), 10)
        .unwrap();
    let rename = push();
    source.set_app_custom_name(TOOL, None, 20).unwrap();
    let reset = push();
    source
        .upsert_entity_meta("app", TOOL, None, None, 1, Some("work"), None, 30)
        .unwrap();
    let category = push();
    assert_eq!(category[0]["name_priority"], 0);
    pull(&target, &ring, category);
    pull(&target, &ring, rename.clone());
    assert_eq!(
        target.load_apps_meta_map().unwrap()[TOOL].display_name,
        "作業用"
    );
    pull(&target, &ring, reset);
    pull(&target, &ring, rename);
    let meta = target.load_apps_meta_map().unwrap();
    assert_eq!(meta[TOOL].display_name, "mytool");
    assert_eq!(meta[TOOL].category_id, "work");
    assert_eq!(target.list_pending_meta_mutations().unwrap().len(), 0);
}

#[test]
fn category_sync_does_not_hide_valid_ingest_or_local_names() {
    let ring = ring();
    let store = LocalStore::open_in_memory().unwrap();
    let tag = ring.app_tag_hex("windows", TOOL);
    let ing = ring
        .encrypt_json_b64(
            &format!("v1:app_ingest:{tag}"),
            &json!({"app_key":TOOL,"os":"windows","name":"Other PC"}),
        )
        .unwrap();
    let settings = ring
        .encrypt_json_b64(
            &format!("v1:app_meta:{tag}:123"),
            &json!({"app_key":TOOL,"os":"windows","category":1,"category_id":"work"}),
        )
        .unwrap();
    let delta = json!([{"app_tag":tag,"enc_ingest_meta":ing,"enc_user_meta":settings,
        "name_priority":1,"category_source":1,"updated_at":123}]);
    pull(&store, &ring, delta.clone());
    store
        .enqueue_and_cache("pc", "windows", None, &record(TOOL, None, 0))
        .unwrap();
    check_views(&store, TOOL, "Other PC");
    store
        .remember_local_app_name(TOOL, "windows", "Local", 50)
        .unwrap();
    store
        .enqueue_and_cache("pc", "windows", None, &record(TOOL, Some(TOOL), 400_000))
        .unwrap();
    pull(&store, &ring, delta.clone());
    check_views(&store, TOOL, "Local");
    store
        .set_app_custom_name(TOOL, Some("Custom"), 200)
        .unwrap();
    pull(&store, &ring, delta);
    check_views(&store, TOOL, "Custom");
    store.prune_old_cache(start() + 40 * 86_400_000).unwrap();
    store.set_app_custom_name(TOOL, None, 300).unwrap();
    assert_eq!(
        store.load_app_names().unwrap().resolve(TOOL, None, None),
        "Local"
    );
}
