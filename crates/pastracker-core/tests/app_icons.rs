use pastracker_core::analytics::{parse_tz, search_unified_history};
use pastracker_core::sync::SansIoSync;
use pastracker_core::{E2eeKeyring, IngestRecord, LocalStore};
use serde_json::{Value, json};
use std::collections::HashMap;

const NOW: i64 = 1_797_307_200_000;
const DAY: i64 = 86_400_000;
const WINDOWS: &str = "windows:exe:<pf>/example/editor.exe";
const ANDROID: &str = "android:dev.example.reader";

fn session(key: &str) -> IngestRecord {
    IngestRecord::AppSession {
        record_id: format!("record-{key}"),
        app_key: key.into(),
        app_name: Some("Example".into()),
        browser_family: None,
        window_title: key.starts_with("windows:").then(|| "Past document".into()),
        start_at: NOW - 14 * DAY,
        end_at: NOW - 14 * DAY + 120_000,
        quality: 0,
        is_continued: 0,
    }
}

fn png() -> Vec<u8> {
    include_bytes!("../../../apps/browser-extension/src/icons/icon32.png").to_vec()
}

#[test]
fn both_platforms_receive_images_for_preexisting_history_without_resending_sessions() {
    let ring = E2eeKeyring::from_secret("test-icon-sync").unwrap();
    for (os, key) in [
        ("windows", WINDOWS),
        ("windows", "windows:aumid:Example.Editor_123456789abcd!App"),
        ("android", ANDROID),
    ] {
        let origin = LocalStore::open_in_memory().unwrap();
        let viewer = LocalStore::open_in_memory().unwrap();
        let record = session(key);
        origin
            .enqueue_and_cache("origin", os, None, &record)
            .unwrap();
        let encrypted = SansIoSync::encrypt_ingest_record(
            &ring,
            os,
            None,
            &record,
            &mut Default::default(),
            &mut Default::default(),
        )
        .unwrap();
        let history = json!({
            "latest_batch_seq": 12, "latest_meta_seq": 42,
            "records": [{"source_id":"origin", "os":os, "record": encrypted}]
        });
        SansIoSync::apply_pull_delta(&viewer, &ring, &history.to_string(), NOW).unwrap();
        let read_history = || {
            search_unified_history(
                &viewer,
                NOW - 15 * DAY,
                NOW,
                None,
                None,
                "app",
                None,
                parse_tz("Asia/Tokyo"),
                4,
                50,
            )
            .unwrap()
        };
        let before = read_history();
        assert_eq!(before.len(), 1);
        assert_eq!(before[0].app_key.as_deref(), Some(key));
        assert!(viewer.load_app_icon(key).unwrap().is_none());
        assert!(viewer.app_icons_due("viewer", os, NOW).unwrap().is_empty());

        // Even after local retention expires we still know this app from local labels.
        origin.prune_old_cache(NOW + 20 * DAY).unwrap();
        assert_eq!(origin.app_icons_due("origin", os, NOW).unwrap(), [key]);
        let icons = HashMap::from([(key.to_string(), png())]);
        assert_eq!(origin.remember_app_icons(os, &icons, NOW).unwrap(), 1);
        let push = SansIoSync::prepare_meta_push(&origin, &ring)
            .unwrap()
            .unwrap();
        assert!(!push.body_json.contains(key));
        let body: Value = serde_json::from_str(&push.body_json).unwrap();
        assert_eq!(body["apps_meta"][0]["app_tag"], ring.app_tag_hex(os, key));
        assert_eq!(push.synced_icons.len(), 1);
        let ack = r#"{"ok":true,"latest_meta_seq":43,"icons_applied_count":1}"#;
        SansIoSync::apply_meta_push_ack_with_icons(&origin, &[], &push.synced_icons, ack).unwrap();
        origin
            .remember_app_icons(os, &icons, NOW + 8 * DAY)
            .unwrap();
        assert!(
            SansIoSync::prepare_meta_push(&origin, &ring)
                .unwrap()
                .is_none()
        );
        assert!(
            origin
                .app_icons_due("origin", os, NOW + 8 * DAY)
                .unwrap()
                .is_empty()
        );

        viewer.set_kv("replay_icon_meta", "1").unwrap();
        let url = || SansIoSync::build_pull_url(&viewer, "https://example.org", None).unwrap();
        assert!(url().contains("since_batch_seq=12&since_meta_seq=0"));
        let delta = json!({
            "latest_batch_seq":12, "latest_meta_seq":43, "apps_meta":body["apps_meta"]
        })
        .to_string();
        let other = E2eeKeyring::from_secret("wrong-key").unwrap();
        assert!(SansIoSync::apply_pull_delta(&viewer, &other, &delta, NOW).is_err());
        assert!(url().contains("since_meta_seq=0"));
        assert_eq!(
            viewer.get_kv("last_pull_meta_seq").unwrap().as_deref(),
            Some("42")
        );
        SansIoSync::apply_pull_delta(&viewer, &ring, &delta, NOW).unwrap();
        assert!(url().contains("since_batch_seq=12&since_meta_seq=43"));
        let after = read_history();
        assert_eq!(after.len(), 1);
        assert_eq!(after[0].record_id, before[0].record_id);
        let history_key = after[0].app_key.as_deref().unwrap();
        assert_eq!(viewer.load_app_icon(history_key).unwrap().unwrap().1, png());
        assert_eq!(viewer.app_icon_status(key).unwrap(), "同期済み");
        assert!(
            SansIoSync::prepare_meta_push(&viewer, &ring)
                .unwrap()
                .is_none()
        );
        viewer
            .prepare_for_paired_cloud("https://new.example.org", "new", None)
            .unwrap();
        assert!(
            SansIoSync::prepare_meta_push(&viewer, &ring)
                .unwrap()
                .is_none()
        );
        origin
            .prepare_for_paired_cloud("https://new.example.org", "new", None)
            .unwrap();
        assert!(
            SansIoSync::prepare_meta_push(&origin, &ring)
                .unwrap()
                .is_some()
        );
    }
}

#[test]
fn per_app_backoff_is_fair_and_a_failed_refresh_keeps_the_previous_image() {
    let store = LocalStore::open_in_memory().unwrap();
    for n in 0..43 {
        let key = format!("android:dev.example.p{n:02}");
        store
            .enqueue_and_cache("phone", "android", None, &session(&key))
            .unwrap();
        if n < 40 {
            store
                .record_icon_failure("android", &key, "package", NOW)
                .unwrap();
        }
    }
    let due = |at| store.app_icons_due("phone", "android", at).unwrap();
    let next = due(NOW + 1);
    assert_eq!(next.len(), 3);
    assert_eq!(next[0], "android:dev.example.p40");
    assert_eq!(&due(NOW + DAY)[..3], next.as_slice());
    let key = &next[0];
    let images = HashMap::from([(key.clone(), png())]);
    store.remember_app_icons("android", &images, NOW).unwrap();
    store
        .record_icon_failure("android", key, "render", NOW + 1)
        .unwrap();
    assert!(store.app_icon_status(key).unwrap().contains("変換"));
    assert_eq!(store.load_app_icon(key).unwrap().unwrap().1, png());
    assert!(!due(NOW + 60_000).contains(key));
    assert!(
        !store
            .can_extract_missing_icon("android", key, NOW + 60_000)
            .unwrap()
    );
    assert!(
        store
            .can_extract_missing_icon("android", key, NOW + 3_600_001)
            .unwrap()
    );
    assert!(due(NOW + 3_600_001).contains(key));
    store
        .remember_app_icons("android", &images, NOW + 3_600_002)
        .unwrap();
    assert!(!store.app_icon_status(key).unwrap().contains("変換"));
    assert!(!due(NOW + DAY).contains(key));
}

#[test]
fn excluded_invalid_and_cross_os_keys_cannot_be_queued_by_manual_refresh() {
    let store = LocalStore::open_in_memory().unwrap();
    for (os, key) in [
        ("windows", "windows:exe:<pf>/security/keepassxc.exe"),
        ("android", "android:com.x8bit.bitwarden"),
        ("windows", ANDROID),
        ("android", WINDOWS),
        ("windows", "windows:system:protected"),
        ("windows", &format!("windows:exe:{}.exe", "a".repeat(512))),
    ] {
        let images = HashMap::from([(key.to_owned(), png())]);
        assert_eq!(store.remember_app_icons(os, &images, NOW).unwrap(), 0);
        store.record_icon_failure(os, key, "missing", NOW).unwrap();
    }
    assert!(store.list_unsynced_app_icons(None, 12).unwrap().is_empty());
    assert_eq!(
        store
            .conn()
            .query_row("SELECT COUNT(*) FROM app_icon_checks", [], |r| r
                .get::<_, i64>(0))
            .unwrap(),
        0
    );
}
