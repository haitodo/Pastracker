//! Thin zero-GC JNI + Direct ByteBuffer bridge exposing pastracker-core to Android OS 17 (API 37).
//! Compiled as libpastracker_ffi.so (arm64-v8a) with 16KB ELF PT_LOAD page alignment.

use chrono::{NaiveDate, Utc};
use jni::objects::{JByteArray, JByteBuffer, JClass, JString};
use jni::sys::{jboolean, jbyteArray, jint, jlong, jlongArray, jstring};
use jni::JNIEnv;

use pastracker_core::analytics::{
    compute_activity_timeline, compute_apps_sites_view, compute_entity_detail,
    compute_entity_detail_for_period, history_bounds_ms, logical_date_for_utc, parse_tz,
    search_unified_history,
};
use pastracker_core::android_events::AndroidUsageStateMachine;
use pastracker_core::cf_analytics::{
    build_graphql_usage_request_body, load_cached_cloud_storage, load_cached_usage_report,
    load_monitor_config, parse_graphql_usage_response, save_cached_usage_report,
    save_monitor_config, should_refresh_usage_cache, CF_USAGE_UI_CACHE_TTL_MS,
};
use pastracker_core::id::{deterministic_record_id, new_uuid_v4};
use pastracker_core::models::{
    CategoryDef, CategoryRole, CoverageUpdate, DeviceScope, IngestRecord,
    UnifiedHistorySearchResponse,
};
use pastracker_core::pairing::{
    build_invite_uri, compute_confirmation_code, create_approval_request,
    create_invite_join_session, decrypt_approval_bundle, encrypt_approval_bundle,
    generate_qr_matrix, parse_pairing_uri, PairingSecretBundle,
};
use pastracker_core::psta::verify_psta_sha256;
use pastracker_core::sync::{normalize_cloud_base_url, SansIoSync};
use pastracker_core::timeline_blocks::{compute_timeline_day_view, compute_week_timeline_view};
use pastracker_core::{E2eeKeyring, LocalStore};

const ANDROID_FOREGROUND_SLOT: &str = "android_foreground";
const MAX_CHECKPOINT_CARRY_MS: i64 = 2 * 3_600_000; // 2h safety guard against missing screen-off events

fn read_jstr(env: &mut JNIEnv, s: &JString) -> String {
    env.get_string(s).map(|js| js.into()).unwrap_or_default()
}

fn read_opt_jstr(env: &mut JNIEnv, s: &JString) -> Option<String> {
    if s.is_null() {
        None
    } else {
        let v = read_jstr(env, s);
        if v.is_empty() {
            None
        } else {
            Some(v)
        }
    }
}

fn to_jstring(env: &mut JNIEnv, s: &str) -> jstring {
    env.new_string(s)
        .map(|js| js.into_raw())
        .unwrap_or(core::ptr::null_mut())
}

fn parse_scope(scope: &str) -> DeviceScope {
    match scope {
        "windows" => DeviceScope::Windows,
        "android" => DeviceScope::Android,
        _ => DeviceScope::All,
    }
}

fn resolve_date(opt_iso: Option<String>, cutoff: u8, now_ms: i64) -> NaiveDate {
    let tz = parse_tz("Asia/Tokyo");
    opt_iso
        .and_then(|s| NaiveDate::parse_from_str(&s, "%Y-%m-%d").ok())
        .unwrap_or_else(|| logical_date_for_utc(now_ms, tz, cutoff))
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeInitDb(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    seed_demo: jboolean,
    now_ms: jlong,
) -> jboolean {
    let path = read_jstr(&mut env, &db_path);
    match LocalStore::open(&path) {
        Ok(store) => {
            if seed_demo != 0 {
                let _ = store.seed_sample_data_if_empty(now_ms);
            }
            1
        }
        Err(_) => 0,
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeAppNamesDue(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    source_id: JString,
    now_ms: jlong,
) -> jstring {
    let path = read_jstr(&mut env, &db_path);
    let source = read_jstr(&mut env, &source_id);
    let keys = LocalStore::open(path)
        .and_then(|store| store.app_names_due(&source, "android", now_ms))
        .unwrap_or_default();
    to_jstring(&mut env, &serde_json::json!(keys).to_string())
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeRememberAppNames(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    labels: JString,
    now_ms: jlong,
) {
    let path = read_jstr(&mut env, &db_path);
    let labels = read_jstr(&mut env, &labels);
    if let (Ok(store), Ok(names)) = (LocalStore::open(path), serde_json::from_str(&labels)) {
        let _ = store.remember_android_names(&names, now_ms);
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeAppIconsDue(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    source_id: JString,
    now_ms: jlong,
) -> jstring {
    let path = read_jstr(&mut env, &db_path);
    let source = read_jstr(&mut env, &source_id);
    let keys = LocalStore::open(path)
        .and_then(|store| store.app_icons_due(&source, "android", now_ms))
        .unwrap_or_default();
    to_jstring(&mut env, &serde_json::json!(keys).to_string())
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeRememberAppIcon(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    app_key: JString,
    png_bytes: JByteArray,
    now_ms: jlong,
) -> jboolean {
    let path = read_jstr(&mut env, &db_path);
    let key = read_jstr(&mut env, &app_key);
    let Ok(bytes) = env.convert_byte_array(&png_bytes) else {
        return 0;
    };
    let Ok(store) = LocalStore::open(path) else {
        return 0;
    };
    let mut map = std::collections::HashMap::with_capacity(1);
    map.insert(key, bytes);
    match store.remember_app_icons("android", &map, now_ms) {
        Ok(n) if n > 0 => 1,
        _ => 0,
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeCanExtractMissingIcon(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    app_key: JString,
    now_ms: jlong,
) -> jboolean {
    let path = read_jstr(&mut env, &db_path);
    let key = read_jstr(&mut env, &app_key);
    LocalStore::open(path)
        .and_then(|store| store.can_extract_missing_icon("android", &key, now_ms))
        .unwrap_or(false) as jboolean
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeRecordIconFailure(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    app_key: JString,
    reason: JString,
    now_ms: jlong,
) {
    let path = read_jstr(&mut env, &db_path);
    let key = read_jstr(&mut env, &app_key);
    let reason = read_jstr(&mut env, &reason);
    if let Ok(store) = LocalStore::open(path) {
        let _ = store.record_icon_failure("android", &key, &reason, now_ms);
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeAppIconStatus(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    app_key: JString,
) -> jstring {
    let path = read_jstr(&mut env, &db_path);
    let key = read_jstr(&mut env, &app_key);
    let status = LocalStore::open(path)
        .and_then(|store| store.app_icon_status(&key))
        .unwrap_or_else(|_| "画像の保存状態を確認できませんでした".into());
    to_jstring(&mut env, &status)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeGetAppIconPng(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    app_key: JString,
) -> jbyteArray {
    let path = read_jstr(&mut env, &db_path);
    let key = read_jstr(&mut env, &app_key);
    let Ok(store) = LocalStore::open(path) else {
        return core::ptr::null_mut();
    };
    let Ok(Some((_, png))) = store.load_app_icon(&key) else {
        return core::ptr::null_mut();
    };
    env.byte_array_from_slice(&png)
        .map(|arr| arr.into_raw())
        .unwrap_or(core::ptr::null_mut())
}

/// Zero-GC hot path: reads packed UsageEvents directly from Kotlin's Direct ByteBuffer,
/// restores & persists `active_states("android_foreground")` across 64KB chunks and 3h WorkManager runs,
/// runs the Rust state machine (1,000ms merge, screen-off closure, paused_intervals shield),
/// and commits in 250-record SQLite transactions.
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeIngestUsageChunk(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    source_id: JString,
    direct_buf: JByteBuffer,
    byte_len: jint,
    until_ms: jlong,
) -> jint {
    let path = read_jstr(&mut env, &db_path);
    let sid = read_jstr(&mut env, &source_id);
    if byte_len < 0 {
        return 0;
    }

    let Ok(store) = LocalStore::open(&path) else {
        return -2;
    };
    let _ = store.set_kv(&format!("source_os:{sid}"), "android");
    let _ = store.resume_if_due_or_manual(&sid, "android", until_ms, false);
    let paused = store
        .load_paused_intervals(until_ms - 14 * 86_400_000)
        .unwrap_or_default();
    let privacy = store.load_privacy_engine();

    let mut sm = AndroidUsageStateMachine::new(sid.clone(), paused);
    if let Ok(Some(cp)) = store.load_active_checkpoint(ANDROID_FOREGROUND_SLOT) {
        if cp.source_id == sid && until_ms - cp.last_checkpoint_at <= MAX_CHECKPOINT_CARRY_MS {
            sm.restore_open_checkpoint(&cp);
        } else {
            let _ = store.clear_active_checkpoint(ANDROID_FOREGROUND_SLOT);
        }
    }

    if byte_len > 0 {
        let Ok(ptr) = env.get_direct_buffer_address(&direct_buf) else {
            return -1;
        };
        let Ok(cap) = env.get_direct_buffer_capacity(&direct_buf) else {
            return -1;
        };
        let len = (byte_len as usize).min(cap);
        let bytes = unsafe { core::slice::from_raw_parts(ptr, len) };
        if sm.ingest_packed_chunk(bytes, &privacy).is_err() {
            return -3;
        }
    }

    let records = sm.drain_emitted(until_ms, &privacy);

    // Small 250-record SQLite chunk commits to keep MemoryLimiter footprint tiny
    let mut total_written = 0usize;
    for chunk in records.chunks(250) {
        match store.enqueue_and_cache_batch(&sid, "android", None, chunk) {
            Ok(n) => total_written += n,
            Err(_) => return -4,
        }
    }

    match sm.export_open_checkpoint(until_ms) {
        Some(cp) => {
            let _ = store.save_active_checkpoint(&cp);
        }
        None => {
            let _ = store.clear_active_checkpoint(ANDROID_FOREGROUND_SLOT);
        }
    }

    total_written as jint
}

/// F10 Share Intent lightweight URL capture (zero network, 1 local SQLite write).
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeRecordSharedUrl(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    source_id: JString,
    raw_url: JString,
    raw_title: JString,
    now_ms: jlong,
) -> jstring {
    let path = read_jstr(&mut env, &db_path);
    let sid = read_jstr(&mut env, &source_id);
    let url = read_jstr(&mut env, &raw_url);
    let title = read_opt_jstr(&mut env, &raw_title);

    let Ok(store) = LocalStore::open(&path) else {
        return to_jstring(&mut env, "");
    };
    let privacy = store.load_privacy_engine();
    let san = privacy.sanitize_web(&url, title.as_deref());
    if san.dropped {
        return to_jstring(&mut env, "");
    }
    let (Some(clean_url), Some(domain)) = (san.url, san.domain) else {
        return to_jstring(&mut env, "");
    };
    let rec_id = deterministic_record_id(&sid, &format!("android_share:{clean_url}:{now_ms}"));
    let rec = IngestRecord::WebVisit {
        record_id: rec_id,
        url: clean_url,
        domain: domain.clone(),
        title: san.title,
        visited_at: now_ms,
        origin_kind: 0,
        origin_visit_id: Some("android_share".to_string()),
    };
    let _ = store.enqueue_and_cache(&sid, "android", None, &rec);
    to_jstring(&mut env, &domain)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeGetActivityTimelineJson(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    logical_date: JString,
    day_cutoff_hour: jint,
    scope: JString,
    now_ms: jlong,
) -> jstring {
    let path = read_jstr(&mut env, &db_path);
    let date_opt = read_opt_jstr(&mut env, &logical_date);
    let scope = parse_scope(&read_jstr(&mut env, &scope));
    let cutoff = day_cutoff_hour.clamp(0, 12) as u8;
    let date = resolve_date(date_opt, cutoff, now_ms);
    let result = LocalStore::open(&path)
        .and_then(|store| {
            compute_activity_timeline(
                &store,
                date,
                parse_tz("Asia/Tokyo"),
                cutoff,
                scope,
                DeviceScope::Android,
                now_ms,
                None,
            )
        })
        .ok()
        .and_then(|view| serde_json::to_string(&view).ok())
        .unwrap_or_default();
    to_jstring(&mut env, &result)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeGetTimelineDayViewJson(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    logical_date: JString,
    day_cutoff_hour: jint,
    scope: JString,
    now_ms: jlong,
) -> jstring {
    let path = read_jstr(&mut env, &db_path);
    let date_opt = read_opt_jstr(&mut env, &logical_date);
    let scope = parse_scope(&read_jstr(&mut env, &scope));
    let cutoff = day_cutoff_hour.clamp(0, 12) as u8;
    let date = resolve_date(date_opt, cutoff, now_ms);
    let result = LocalStore::open(&path)
        .and_then(|store| {
            compute_timeline_day_view(
                &store,
                date,
                parse_tz("Asia/Tokyo"),
                cutoff,
                scope,
                DeviceScope::Android,
                now_ms,
                None,
            )
        })
        .ok()
        .and_then(|view| serde_json::to_string(&view).ok())
        .unwrap_or_else(|| "{}".to_string());
    to_jstring(&mut env, &result)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeGetWeekTimelineViewJson(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    anchor_date: JString,
    day_cutoff_hour: jint,
    scope: JString,
    now_ms: jlong,
) -> jstring {
    let path = read_jstr(&mut env, &db_path);
    let date_opt = read_opt_jstr(&mut env, &anchor_date);
    let scope = parse_scope(&read_jstr(&mut env, &scope));
    let cutoff = day_cutoff_hour.clamp(0, 12) as u8;
    let date = resolve_date(date_opt, cutoff, now_ms);
    let result = LocalStore::open(&path)
        .and_then(|store| {
            compute_week_timeline_view(
                &store,
                date,
                parse_tz("Asia/Tokyo"),
                cutoff,
                scope,
                DeviceScope::Android,
                now_ms,
                None,
            )
        })
        .ok()
        .and_then(|view| serde_json::to_string(&view).ok())
        .unwrap_or_else(|| "{}".to_string());
    to_jstring(&mut env, &result)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeListCategoriesJson(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
) -> jstring {
    let path = read_jstr(&mut env, &db_path);
    let out = LocalStore::open(&path)
        .and_then(|store| store.list_categories())
        .ok()
        .and_then(|v| serde_json::to_string(&v).ok())
        .unwrap_or_else(|| "[]".to_string());
    to_jstring(&mut env, &out)
}

#[allow(clippy::too_many_arguments)]
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeUpsertCategoryJson(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    id: JString,
    name: JString,
    subtitle: JString,
    color_hex: JString,
    role: JString,
    sort_order: jint,
    now_ms: jlong,
) -> jstring {
    let path = read_jstr(&mut env, &db_path);
    let id_opt = read_opt_jstr(&mut env, &id);
    let name_s = read_jstr(&mut env, &name);
    let subtitle_s = read_jstr(&mut env, &subtitle);
    let color_s = read_jstr(&mut env, &color_hex);
    let role_opt = read_opt_jstr(&mut env, &role);
    let Ok(store) = LocalStore::open(&path) else {
        return to_jstring(&mut env, "");
    };
    let Ok(existing) = store.list_categories() else {
        return to_jstring(&mut env, "");
    };
    let resolved_id = id_opt
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("cat_{}", &new_uuid_v4()[..8]));
    let existing_cat = existing.iter().find(|c| c.id == resolved_id);
    let next_order = if sort_order >= 0 {
        sort_order
    } else {
        existing_cat
            .map(|c| c.sort_order)
            .unwrap_or_else(|| existing.iter().map(|c| c.sort_order).max().unwrap_or(0) + 1)
    };
    let resolved_role = role_opt
        .as_deref()
        .map(CategoryRole::parse)
        .or_else(|| existing_cat.map(|c| c.role))
        .unwrap_or(CategoryRole::Neutral);
    let def = CategoryDef {
        id: resolved_id,
        name: name_s,
        subtitle: subtitle_s,
        color_hex: color_s,
        role: resolved_role,
        sort_order: next_order,
        is_system: existing_cat.map(|c| c.is_system).unwrap_or(false),
    };
    if store.upsert_category(&def, now_ms).is_err() {
        return to_jstring(&mut env, "");
    }
    let out = store
        .list_categories()
        .ok()
        .and_then(|v| serde_json::to_string(&v).ok())
        .unwrap_or_else(|| "[]".to_string());
    to_jstring(&mut env, &out)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeDeleteCategoryJson(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    category_id: JString,
    now_ms: jlong,
) -> jstring {
    let path = read_jstr(&mut env, &db_path);
    let cid = read_jstr(&mut env, &category_id);
    let Ok(store) = LocalStore::open(&path) else {
        return to_jstring(&mut env, "");
    };
    if store.delete_category(&cid, now_ms).is_err() {
        return to_jstring(&mut env, "");
    }
    let out = store
        .list_categories()
        .ok()
        .and_then(|v| serde_json::to_string(&v).ok())
        .unwrap_or_else(|| "[]".to_string());
    to_jstring(&mut env, &out)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeReorderCategoriesJson(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    ordered_ids_json: JString,
    now_ms: jlong,
) -> jstring {
    let path = read_jstr(&mut env, &db_path);
    let raw_ids = read_jstr(&mut env, &ordered_ids_json);
    let Ok(ids) = serde_json::from_str::<Vec<String>>(&raw_ids) else {
        return to_jstring(&mut env, "");
    };
    let Ok(store) = LocalStore::open(&path) else {
        return to_jstring(&mut env, "");
    };
    if store.reorder_categories(&ids, now_ms).is_err() {
        return to_jstring(&mut env, "");
    }
    let out = store
        .list_categories()
        .ok()
        .and_then(|v| serde_json::to_string(&v).ok())
        .unwrap_or_else(|| "[]".to_string());
    to_jstring(&mut env, &out)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeGetAppsSitesViewJson(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    anchor_date: JString,
    period: JString,
    day_cutoff_hour: jint,
    scope: JString,
    now_ms: jlong,
) -> jstring {
    let path = read_jstr(&mut env, &db_path);
    let date_opt = read_opt_jstr(&mut env, &anchor_date);
    let period_s = read_jstr(&mut env, &period);
    let scope_s = read_jstr(&mut env, &scope);
    let cutoff = day_cutoff_hour.clamp(0, 12) as u8;
    let tz = parse_tz("Asia/Tokyo");
    let date = resolve_date(date_opt, cutoff, now_ms);

    let out = LocalStore::open(&path)
        .and_then(|s| {
            compute_apps_sites_view(&s, date, &period_s, tz, cutoff, parse_scope(&scope_s))
        })
        .ok()
        .and_then(|vm| serde_json::to_string(&vm).ok())
        .unwrap_or_else(|| "{}".to_string());
    to_jstring(&mut env, &out)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeGetEntityDetailJson(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    entity_key: JString,
    anchor_date: JString,
    day_cutoff_hour: jint,
    scope: JString,
    now_ms: jlong,
) -> jstring {
    let path = read_jstr(&mut env, &db_path);
    let key = read_jstr(&mut env, &entity_key);
    let date_opt = read_opt_jstr(&mut env, &anchor_date);
    let scope_s = read_jstr(&mut env, &scope);
    let cutoff = day_cutoff_hour.clamp(0, 12) as u8;
    let tz = parse_tz("Asia/Tokyo");
    let date = resolve_date(date_opt, cutoff, now_ms);

    let out = LocalStore::open(&path)
        .and_then(|s| compute_entity_detail(&s, &key, date, tz, cutoff, parse_scope(&scope_s)))
        .ok()
        .flatten()
        .and_then(|vm| serde_json::to_string(&vm).ok())
        .unwrap_or_else(|| "null".to_string());
    to_jstring(&mut env, &out)
}

#[allow(clippy::too_many_arguments)]
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeGetEntityDetailForPeriodJson(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    entity_key: JString,
    anchor_date: JString,
    period: JString,
    day_cutoff_hour: jint,
    scope: JString,
    now_ms: jlong,
) -> jstring {
    let path = read_jstr(&mut env, &db_path);
    let key = read_jstr(&mut env, &entity_key);
    let date_opt = read_opt_jstr(&mut env, &anchor_date);
    let period_s = read_opt_jstr(&mut env, &period).unwrap_or_else(|| "all".to_string());
    let scope_s = read_jstr(&mut env, &scope);
    let cutoff = day_cutoff_hour.clamp(0, 12) as u8;
    let tz = parse_tz("Asia/Tokyo");
    let date = resolve_date(date_opt, cutoff, now_ms);

    let out = LocalStore::open(&path)
        .and_then(|s| {
            compute_entity_detail_for_period(
                &s,
                &key,
                date,
                &period_s,
                tz,
                cutoff,
                parse_scope(&scope_s),
            )
        })
        .ok()
        .flatten()
        .and_then(|vm| serde_json::to_string(&vm).ok())
        .unwrap_or_else(|| "null".to_string());
    to_jstring(&mut env, &out)
}

#[allow(clippy::too_many_arguments)]
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeUpdateEntityMeta(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    entity_type: JString,
    key: JString,
    display_name: JString,
    category: jint,
    category_id: JString,
    brand_color: JString,
    now_ms: jlong,
) -> jboolean {
    let path = read_jstr(&mut env, &db_path);
    let et = read_jstr(&mut env, &entity_type);
    let k = read_jstr(&mut env, &key);
    let name_opt = read_opt_jstr(&mut env, &display_name);
    let cat_id_opt = read_opt_jstr(&mut env, &category_id);
    let color_opt = read_opt_jstr(&mut env, &brand_color);
    let Ok(store) = LocalStore::open(&path) else {
        return 0;
    };
    if store
        .upsert_entity_meta(
            &et,
            &k,
            Some("android"),
            name_opt.as_deref(),
            category.clamp(0, 3) as u8,
            cat_id_opt.as_deref(),
            color_opt.as_deref(),
            now_ms,
        )
        .is_ok()
    {
        1
    } else {
        0
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeSetAppName(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    key: JString,
    name: JString,
    now_ms: jlong,
) -> jstring {
    let path = read_jstr(&mut env, &db_path);
    let k = read_jstr(&mut env, &key);
    let name_opt = read_opt_jstr(&mut env, &name);
    let Ok(store) = LocalStore::open(&path) else {
        return to_jstring(&mut env, "DB open error");
    };
    match store.set_app_custom_name(&k, name_opt.as_deref(), now_ms) {
        Ok(()) => to_jstring(&mut env, ""),
        Err(err) => to_jstring(&mut env, &err),
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeHistoryBoundsMs(
    env: JNIEnv,
    _class: JClass,
    now_ms: jlong,
    days: jint,
    day_cutoff_hour: jint,
) -> jlongArray {
    let (from, to) = history_bounds_ms(
        now_ms,
        i64::from(days),
        parse_tz("Asia/Tokyo"),
        day_cutoff_hour.clamp(0, 12) as u8,
    );
    env.new_long_array(2)
        .and_then(|bounds| {
            env.set_long_array_region(&bounds, 0, &[from, to])?;
            Ok(bounds.into_raw())
        })
        .unwrap_or(core::ptr::null_mut())
}

#[allow(clippy::too_many_arguments)]
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeSearchUnifiedHistoryLocalV2Json(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    query: JString,
    kind: JString,
    domain: JString,
    days: jint,
    origin_kind: jint,
    day_cutoff_hour: jint,
    now_ms: jlong,
) -> jstring {
    let path = read_jstr(&mut env, &db_path);
    let q = read_jstr(&mut env, &query);
    let k = read_jstr(&mut env, &kind);
    let dom = read_opt_jstr(&mut env, &domain);
    let origin = if origin_kind >= 0 {
        Some(origin_kind as u8)
    } else {
        None
    };
    let cutoff = day_cutoff_hour.clamp(0, 12) as u8;
    let tz = parse_tz("Asia/Tokyo");
    let (from_ms, to_ms) = history_bounds_ms(now_ms, i64::from(days), tz, cutoff);

    let out = LocalStore::open(&path)
        .and_then(|s| {
            search_unified_history(
                &s,
                from_ms,
                to_ms,
                Some(&q),
                dom.as_deref(),
                &k,
                origin,
                tz,
                cutoff,
                200,
            )
        })
        .ok()
        .map(|items| UnifiedHistorySearchResponse {
            items,
            r2_partitions_scanned: 0,
        })
        .and_then(|resp| serde_json::to_string(&resp).ok())
        .unwrap_or_else(|| "{\"items\":[],\"r2_partitions_scanned\":0}".to_string());
    to_jstring(&mut env, &out)
}

#[allow(clippy::too_many_arguments)]
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeBuildCloudHistorySearchUrlV2(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    master_key: JString,
    base_url: JString,
    from_ms: jlong,
    to_ms: jlong,
    kind: JString,
    query: JString,
    domain: JString,
    origin_kind: jint,
    limit: jint,
) -> jstring {
    let mk = read_jstr(&mut env, &master_key);
    let base = read_jstr(&mut env, &base_url);
    let k = read_jstr(&mut env, &kind);
    let q = read_jstr(&mut env, &query);
    let dom = read_opt_jstr(&mut env, &domain);
    let origin = if origin_kind >= 0 {
        Some(origin_kind as u8)
    } else {
        None
    };
    let Ok(keyring) = E2eeKeyring::from_secret(&mk) else {
        return to_jstring(&mut env, "");
    };
    let Some(norm_base) = normalize_cloud_base_url(&base) else {
        return to_jstring(&mut env, "");
    };
    let skip_r2 = q.trim().is_empty() && dom.is_none();
    let store = LocalStore::open(read_jstr(&mut env, &db_path)).ok();
    let url = SansIoSync::build_cloud_history_search_url_v2(
        &keyring,
        &norm_base,
        from_ms,
        to_ms,
        &k,
        Some(&q),
        dom.as_deref(),
        origin,
        limit.clamp(1, 250) as usize,
        true,
        skip_r2,
        store.as_ref(),
    );
    to_jstring(&mut env, &url)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeSearchUnifiedHistoryLocalJson(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    query: JString,
    kind: JString,
    days: jint,
    day_cutoff_hour: jint,
    now_ms: jlong,
) -> jstring {
    let path = read_jstr(&mut env, &db_path);
    let q = read_jstr(&mut env, &query);
    let k = read_jstr(&mut env, &kind);
    let cutoff = day_cutoff_hour.clamp(0, 12) as u8;
    let tz = parse_tz("Asia/Tokyo");
    let (from_ms, to_ms) = history_bounds_ms(now_ms, i64::from(days), tz, cutoff);

    let out = LocalStore::open(&path)
        .and_then(|s| {
            search_unified_history(
                &s,
                from_ms,
                to_ms,
                Some(&q),
                None,
                &k,
                None,
                tz,
                cutoff,
                160,
            )
        })
        .ok()
        .map(|items| UnifiedHistorySearchResponse {
            items,
            r2_partitions_scanned: 0,
        })
        .and_then(|resp| serde_json::to_string(&resp).ok())
        .unwrap_or_else(|| "{\"items\":[],\"r2_partitions_scanned\":0}".to_string());
    to_jstring(&mut env, &out)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeBuildCloudHistorySearchUrl(
    mut env: JNIEnv,
    _class: JClass,
    master_key: JString,
    base_url: JString,
    from_ms: jlong,
    to_ms: jlong,
    kind: JString,
    query: JString,
    limit: jint,
) -> jstring {
    let mk = read_jstr(&mut env, &master_key);
    let base = read_jstr(&mut env, &base_url);
    let k = read_jstr(&mut env, &kind);
    let q = read_jstr(&mut env, &query);
    let Ok(keyring) = E2eeKeyring::from_secret(&mk) else {
        return to_jstring(&mut env, "");
    };
    let Some(norm_base) = normalize_cloud_base_url(&base) else {
        return to_jstring(&mut env, "");
    };
    let skip_r2 = q.trim().is_empty();
    let url = SansIoSync::build_cloud_history_search_url_v2(
        &keyring,
        &norm_base,
        from_ms,
        to_ms,
        &k,
        Some(&q),
        None,
        None,
        limit.clamp(1, 250) as usize,
        true,
        skip_r2,
        None,
    );
    to_jstring(&mut env, &url)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeMergeCloudHistorySearchJson(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    master_key: JString,
    resp_json: JString,
    from_ms: jlong,
    to_ms: jlong,
    kind: JString,
    query: JString,
    day_cutoff_hour: jint,
    limit: jint,
) -> jstring {
    let path = read_jstr(&mut env, &db_path);
    let mk = read_jstr(&mut env, &master_key);
    let resp = read_jstr(&mut env, &resp_json);
    let k = read_jstr(&mut env, &kind);
    let q = read_jstr(&mut env, &query);
    let cutoff = day_cutoff_hour.clamp(0, 12) as u8;
    let tz = parse_tz("Asia/Tokyo");
    let Ok(store) = LocalStore::open(&path) else {
        return to_jstring(&mut env, "{\"items\":[],\"r2_partitions_scanned\":0}");
    };
    let keyring = E2eeKeyring::from_secret(&mk).ok();
    let out = SansIoSync::merge_and_enrich_cloud_history(
        &store,
        keyring.as_ref(),
        Some(&resp),
        from_ms,
        to_ms,
        &k,
        Some(&q),
        None,
        None,
        tz,
        cutoff,
        limit.clamp(1, 250) as usize,
    )
    .ok()
    .and_then(|r| serde_json::to_string(&r).ok())
    .unwrap_or_else(|| "{\"items\":[],\"r2_partitions_scanned\":0}".to_string());
    to_jstring(&mut env, &out)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeSetPause(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    now_ms: jlong,
    duration_minutes: jint,
) -> jstring {
    let path = read_jstr(&mut env, &db_path);
    let dur = if duration_minutes > 0 {
        Some((duration_minutes as i64) * 60_000)
    } else {
        None
    };
    let out = LocalStore::open(&path)
        .and_then(|s| {
            let _ = s.clear_active_checkpoint(ANDROID_FOREGROUND_SLOT);
            s.set_pause(now_ms, dur)
        })
        .ok()
        .and_then(|p| serde_json::to_string(&p).ok())
        .unwrap_or_else(|| "{}".to_string());
    to_jstring(&mut env, &out)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeResume(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    source_id: JString,
    now_ms: jlong,
) -> jstring {
    let path = read_jstr(&mut env, &db_path);
    let sid = read_jstr(&mut env, &source_id);
    let out = LocalStore::open(&path)
        .and_then(|s| s.resume_if_due_or_manual(&sid, "android", now_ms, true))
        .ok()
        .and_then(|p| serde_json::to_string(&p).ok())
        .unwrap_or_else(|| "{}".to_string());
    to_jstring(&mut env, &out)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeDryRunSanitizeWeb(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    url: JString,
    title: JString,
) -> jstring {
    let path = read_jstr(&mut env, &db_path);
    let u = read_jstr(&mut env, &url);
    let t = read_opt_jstr(&mut env, &title);
    let out = LocalStore::open(&path)
        .map(|s| s.load_privacy_engine().sanitize_web(&u, t.as_deref()))
        .ok()
        .and_then(|r| serde_json::to_string(&r).ok())
        .unwrap_or_else(|| "{}".to_string());
    to_jstring(&mut env, &out)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeNormalizeCloudBaseUrl(
    mut env: JNIEnv,
    _class: JClass,
    raw_url: JString,
) -> jstring {
    let raw = read_jstr(&mut env, &raw_url);
    let norm = normalize_cloud_base_url(&raw).unwrap_or_default();
    to_jstring(&mut env, &norm)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeGenerateMasterKey(
    mut env: JNIEnv,
    _class: JClass,
) -> jstring {
    let key = E2eeKeyring::generate_master_key();
    to_jstring(&mut env, &key)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeGetMasterKeyId(
    mut env: JNIEnv,
    _class: JClass,
    master_key: JString,
) -> jstring {
    let raw = read_jstr(&mut env, &master_key);
    let key_id = E2eeKeyring::from_secret(&raw)
        .map(|r| r.key_id_hex().to_string())
        .unwrap_or_default();
    to_jstring(&mut env, &key_id)
}

// Empty string means an empty queue. Null signals a preparation failure so
// the Android worker can retry while still pulling unrelated changes.
fn prepared_json<T: serde::Serialize>(
    env: &mut JNIEnv,
    result: Result<Option<T>, String>,
) -> jstring {
    match result {
        Ok(None) => to_jstring(env, ""),
        Ok(Some(req)) => serde_json::to_string(&req)
            .map(|json| to_jstring(env, &json))
            .unwrap_or(core::ptr::null_mut()),
        Err(_) => core::ptr::null_mut(),
    }
}

/// Sans-I/O zero-knowledge E2EE sync prepare: builds encrypted JSON batch for Kotlin OkHttp.
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativePrepareSyncBatchJson(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    source_id: JString,
    master_key: JString,
    now_ms: jlong,
) -> jstring {
    let path = read_jstr(&mut env, &db_path);
    let sid = read_jstr(&mut env, &source_id);
    let mk = read_jstr(&mut env, &master_key);
    let Ok(keyring) = E2eeKeyring::from_secret(&mk) else {
        return core::ptr::null_mut();
    };
    let Ok(store) = LocalStore::open(&path) else {
        return core::ptr::null_mut();
    };
    let status = if store
        .get_pause_state()
        .map(|p| p.is_paused)
        .unwrap_or(false)
    {
        "paused"
    } else {
        "ok"
    };
    let cov = vec![CoverageUpdate {
        stream_kind: "app".to_string(),
        through_at: now_ms,
        status: status.to_string(),
    }];
    let pending_total = store
        .pending_and_quarantine_counts()
        .map(|(p, _)| p)
        .unwrap_or(0);
    let mode = if pending_total > 1_000 {
        "backfill"
    } else {
        "normal"
    };
    prepared_json(
        &mut env,
        SansIoSync::prepare_ingest_batch(&store, &keyring, &sid, "android", mode, cov),
    )
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeCpuRetry(
    mut env: JNIEnv, _class: JClass, db_path: JString, batch_id: JString, response: JString,
) {
    let path = read_jstr(&mut env, &db_path);
    let bid = read_jstr(&mut env, &batch_id);
    let reply = read_jstr(&mut env, &response);
    if let Ok(store) = LocalStore::open(&path) {
        pastracker_core::sync::cpu_retry(&store, &bid, &reply);
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeApplySyncAck(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    batch_id: JString,
    sent_count: jint,
    response_json: JString,
    now_ms: jlong,
) -> jboolean {
    let path = read_jstr(&mut env, &db_path);
    let bid = read_jstr(&mut env, &batch_id);
    let resp = read_jstr(&mut env, &response_json);
    let Ok(store) = LocalStore::open(&path) else {
        return 0;
    };
    if SansIoSync::apply_ingest_ack(&store, &bid, sent_count.max(0) as usize, &resp, now_ms)
        .is_ok()
    {
        1
    } else {
        0
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativePrepareIconIngestBatchJson(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    source_id: JString,
    master_key: JString,
) -> jstring {
    let path = read_jstr(&mut env, &db_path);
    let sid = read_jstr(&mut env, &source_id);
    let mk = read_jstr(&mut env, &master_key);
    let Ok(keyring) = E2eeKeyring::from_secret(&mk) else {
        return to_jstring(&mut env, "");
    };
    let Ok(store) = LocalStore::open(&path) else {
        return to_jstring(&mut env, "");
    };
    let out = SansIoSync::prepare_icon_ingest_batch(&store, &keyring, &sid, "android")
        .ok()
        .flatten()
        .and_then(|req| serde_json::to_string(&req).ok())
        .unwrap_or_default();
    to_jstring(&mut env, &out)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeApplyIconIngestAck(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    batch_id: JString,
    synced_icons_json: JString,
    response_json: JString,
) -> jint {
    let path = read_jstr(&mut env, &db_path);
    let bid = read_jstr(&mut env, &batch_id);
    let icons_raw = read_jstr(&mut env, &synced_icons_json);
    let resp = read_jstr(&mut env, &response_json);
    let Ok(store) = LocalStore::open(&path) else {
        return -1;
    };
    let Ok(sent_icons) = serde_json::from_str::<Vec<(String, String)>>(&icons_raw) else {
        return -1;
    };
    match SansIoSync::apply_icon_ingest_ack(&store, &bid, &sent_icons, &resp) {
        Ok(n) => n as jint,
        Err(_) => -1,
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativePrepareMetaPushJson(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    master_key: JString,
) -> jstring {
    let path = read_jstr(&mut env, &db_path);
    let mk = read_jstr(&mut env, &master_key);
    let Ok(keyring) = E2eeKeyring::from_secret(&mk) else {
        return core::ptr::null_mut();
    };
    let Ok(store) = LocalStore::open(&path) else {
        return core::ptr::null_mut();
    };
    prepared_json(&mut env, SansIoSync::prepare_meta_push(&store, &keyring))
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeApplyMetaPushAck(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    mutation_keys_json: JString,
    response_json: JString,
) -> jboolean {
    let path = read_jstr(&mut env, &db_path);
    let keys_raw = read_jstr(&mut env, &mutation_keys_json);
    let resp_raw = read_jstr(&mut env, &response_json);
    let Ok(store) = LocalStore::open(&path) else {
        return 0;
    };
    let Ok(keys) = serde_json::from_str::<Vec<String>>(&keys_raw) else {
        return 0;
    };
    if SansIoSync::apply_meta_push_ack(&store, &keys, &resp_raw).is_ok() {
        1
    } else {
        0
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeApplyMetaPushAckWithIcons(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    mutation_keys_json: JString,
    synced_icons_json: JString,
    response_json: JString,
) -> jint {
    let path = read_jstr(&mut env, &db_path);
    let keys_raw = read_jstr(&mut env, &mutation_keys_json);
    let icons_raw = read_jstr(&mut env, &synced_icons_json);
    let resp_raw = read_jstr(&mut env, &response_json);
    let Ok(store) = LocalStore::open(&path) else {
        return -1;
    };
    let Ok(keys) = serde_json::from_str::<Vec<String>>(&keys_raw) else {
        return -1;
    };
    let icons = serde_json::from_str::<Vec<(String, String)>>(&icons_raw).unwrap_or_default();
    match SansIoSync::apply_meta_push_ack_with_icons(&store, &keys, &icons, &resp_raw) {
        Ok((_, icons_marked)) => (keys.len() + icons_marked) as jint,
        Err(_) => -1,
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeBuildPullUrl(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    base_url: JString,
    exclude_source_id: JString,
    replay_icons: jboolean,
    include_storage: jboolean,
) -> jstring {
    let path = read_jstr(&mut env, &db_path);
    let base = read_jstr(&mut env, &base_url);
    let excl = read_opt_jstr(&mut env, &exclude_source_id);
    let Ok(store) = LocalStore::open(&path) else {
        return to_jstring(&mut env, "");
    };
    if replay_icons != 0 && store.set_kv("replay_icon_meta", "1").is_err() {
        return to_jstring(&mut env, "");
    }
    let now_ms = Utc::now().timestamp_millis();
    let out = SansIoSync::build_pull_url_with_opts(
        &store,
        &base,
        excl.as_deref(),
        now_ms,
        include_storage != 0,
    )
    .unwrap_or_default();
    to_jstring(&mut env, &out)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeApplyPullDelta(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    master_key: JString,
    delta_json: JString,
    now_ms: jlong,
) -> jint {
    let path = read_jstr(&mut env, &db_path);
    let mk = read_jstr(&mut env, &master_key);
    let delta = read_jstr(&mut env, &delta_json);
    let Ok(keyring) = E2eeKeyring::from_secret(&mk) else {
        return -3;
    };
    let Ok(store) = LocalStore::open(&path) else {
        return -1;
    };
    match SansIoSync::apply_pull_delta(&store, &keyring, &delta, now_ms) {
        Ok(n) => n as jint,
        Err(_) => -2,
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeApplyPullDeltaJson(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    master_key: JString,
    delta_json: JString,
    now_ms: jlong,
) -> jstring {
    let path = read_jstr(&mut env, &db_path);
    let mk = read_jstr(&mut env, &master_key);
    let delta = read_jstr(&mut env, &delta_json);
    let Ok(keyring) = E2eeKeyring::from_secret(&mk) else {
        return to_jstring(&mut env, "");
    };
    let Ok(store) = LocalStore::open(&path) else {
        return to_jstring(&mut env, "");
    };
    let out = SansIoSync::apply_pull_delta_detailed(&store, &keyring, &delta, now_ms)
        .ok()
        .and_then(|summary| serde_json::to_string(&summary).ok())
        .unwrap_or_default();
    to_jstring(&mut env, &out)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeGetSyncStatusJson(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
) -> jstring {
    let path = read_jstr(&mut env, &db_path);
    let Ok(store) = LocalStore::open(&path) else {
        return to_jstring(&mut env, "{}");
    };
    let Ok((pending_logs, pending_meta, quarantine)) = store.queue_counts() else {
        return to_jstring(&mut env, "{}");
    };
    let last_push = store
        .get_kv("last_push_at")
        .ok()
        .flatten()
        .and_then(|s| s.parse::<i64>().ok());
    let last_pull = store
        .get_kv("last_pull_at")
        .ok()
        .flatten()
        .and_then(|s| s.parse::<i64>().ok());
    let batch_seq = store
        .get_kv("last_pull_batch_seq")
        .ok()
        .flatten()
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(0);

    let out = serde_json::json!({
        "pending_count": pending_logs + pending_meta,
        "pending_log_count": pending_logs,
        "quarantine_count": quarantine,
        "last_push_at": last_push,
        "last_pull_at": last_pull,
        "last_pull_batch_seq": batch_seq,
    })
    .to_string();
    to_jstring(&mut env, &out)
}

// ---------- Cold PSTA v1 Local LRU Cache & Streaming Search JNI ----------

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeHasCachedPstaBlob(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    manifest_id: JString,
    sha256_hex: JString,
    now_ms: jlong,
) -> jboolean {
    let path = read_jstr(&mut env, &db_path);
    let mid = read_jstr(&mut env, &manifest_id);
    let sha = read_jstr(&mut env, &sha256_hex);
    let Ok(store) = LocalStore::open(&path) else {
        return 0;
    };
    match store.get_cached_psta_blob(&mid, &sha, now_ms) {
        Ok(Some(_)) => 1,
        _ => 0,
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativePutCachedPstaBlob(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    manifest_id: JString,
    sha256_hex: JString,
    blob_bytes: JByteArray,
    now_ms: jlong,
) -> jboolean {
    let path = read_jstr(&mut env, &db_path);
    let mid = read_jstr(&mut env, &manifest_id);
    let sha = read_jstr(&mut env, &sha256_hex);
    let Ok(bytes) = env.convert_byte_array(&blob_bytes) else {
        return 0;
    };
    if verify_psta_sha256(&bytes, &sha).is_err() {
        return 0;
    }
    let Ok(store) = LocalStore::open(&path) else {
        return 0;
    };
    if store
        .put_cached_psta_blob(&mid, &sha, &bytes, now_ms)
        .is_ok()
    {
        1
    } else {
        0
    }
}

#[allow(clippy::too_many_arguments)]
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeMergeCloudHistoryWithCachedPstaV2Json(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    master_key: JString,
    resp_json: JString,
    from_ms: jlong,
    to_ms: jlong,
    kind: JString,
    query: JString,
    domain: JString,
    origin_kind: jint,
    day_cutoff_hour: jint,
    limit: jint,
    now_ms: jlong,
) -> jstring {
    let path = read_jstr(&mut env, &db_path);
    let mk = read_jstr(&mut env, &master_key);
    let resp = read_jstr(&mut env, &resp_json);
    let k = read_jstr(&mut env, &kind);
    let q = read_jstr(&mut env, &query);
    let dom = read_opt_jstr(&mut env, &domain);
    let origin = if origin_kind >= 0 {
        Some(origin_kind as u8)
    } else {
        None
    };
    let cutoff = day_cutoff_hour.clamp(0, 12) as u8;
    let tz = parse_tz("Asia/Tokyo");
    let Ok(store) = LocalStore::open(&path) else {
        return to_jstring(&mut env, "{\"items\":[],\"r2_partitions_scanned\":0}");
    };
    let keyring = E2eeKeyring::from_secret(&mk).ok();
    let manifests = SansIoSync::extract_matched_manifests_from_search_response(&resp);
    let mut cold_blobs = Vec::with_capacity(manifests.len());
    for m in &manifests {
        if let Ok(Some(blob)) = store.get_cached_psta_blob(&m.manifest_id, &m.sha256_hex, now_ms) {
            cold_blobs.push(blob);
        }
    }
    let out = SansIoSync::merge_and_enrich_cloud_history_with_psta(
        &store,
        keyring.as_ref(),
        Some(&resp),
        &cold_blobs,
        from_ms,
        to_ms,
        &k,
        Some(&q),
        dom.as_deref(),
        origin,
        tz,
        cutoff,
        limit.clamp(1, 250) as usize,
    )
    .ok()
    .and_then(|r| serde_json::to_string(&r).ok())
    .unwrap_or_else(|| "{\"items\":[],\"r2_partitions_scanned\":0}".to_string());
    to_jstring(&mut env, &out)
}

#[allow(clippy::too_many_arguments)]
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeMergeCloudHistoryWithCachedPstaJson(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    master_key: JString,
    resp_json: JString,
    from_ms: jlong,
    to_ms: jlong,
    kind: JString,
    query: JString,
    day_cutoff_hour: jint,
    limit: jint,
    now_ms: jlong,
) -> jstring {
    let path = read_jstr(&mut env, &db_path);
    let mk = read_jstr(&mut env, &master_key);
    let resp = read_jstr(&mut env, &resp_json);
    let k = read_jstr(&mut env, &kind);
    let q = read_jstr(&mut env, &query);
    let cutoff = day_cutoff_hour.clamp(0, 12) as u8;
    let tz = parse_tz("Asia/Tokyo");
    let Ok(store) = LocalStore::open(&path) else {
        return to_jstring(&mut env, "{\"items\":[],\"r2_partitions_scanned\":0}");
    };
    let keyring = E2eeKeyring::from_secret(&mk).ok();
    let manifests = SansIoSync::extract_matched_manifests_from_search_response(&resp);
    let mut cold_blobs = Vec::with_capacity(manifests.len());
    for m in &manifests {
        if let Ok(Some(blob)) = store.get_cached_psta_blob(&m.manifest_id, &m.sha256_hex, now_ms) {
            cold_blobs.push(blob);
        }
    }
    let out = SansIoSync::merge_and_enrich_cloud_history_with_psta(
        &store,
        keyring.as_ref(),
        Some(&resp),
        &cold_blobs,
        from_ms,
        to_ms,
        &k,
        Some(&q),
        None,
        None,
        tz,
        cutoff,
        limit.clamp(1, 250) as usize,
    )
    .ok()
    .and_then(|r| serde_json::to_string(&r).ok())
    .unwrap_or_else(|| "{\"items\":[],\"r2_partitions_scanned\":0}".to_string());
    to_jstring(&mut env, &out)
}

// ---------- Cloudflare Official GraphQL Free Tier Usage Monitor JNI ----------

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeGetCfMonitorConfigJson(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    has_api_token: jboolean,
) -> jstring {
    let path = read_jstr(&mut env, &db_path);
    let Ok(store) = LocalStore::open(&path) else {
        return to_jstring(&mut env, "{}");
    };
    let cfg = load_monitor_config(&store, has_api_token != 0);
    let out = serde_json::to_string(&cfg).unwrap_or_else(|_| "{}".to_string());
    to_jstring(&mut env, &out)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeSaveCfMonitorConfig(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    account_id: JString,
    d1_db_id: JString,
    r2_bucket_name: JString,
    worker_script_name: JString,
) -> jstring {
    let path = read_jstr(&mut env, &db_path);
    let acct = read_jstr(&mut env, &account_id);
    let d1_id = read_opt_jstr(&mut env, &d1_db_id);
    let r2_b = read_opt_jstr(&mut env, &r2_bucket_name);
    let w_s = read_opt_jstr(&mut env, &worker_script_name);
    let Ok(store) = LocalStore::open(&path) else {
        return to_jstring(&mut env, "DB open error");
    };
    match save_monitor_config(
        &store,
        &acct,
        d1_id.as_deref(),
        r2_b.as_deref(),
        w_s.as_deref(),
        false,
    ) {
        Ok(()) => to_jstring(&mut env, ""),
        Err(err) => to_jstring(&mut env, &err),
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeShouldRefreshCfUsage(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    now_ms: jlong,
) -> jboolean {
    let path = read_jstr(&mut env, &db_path);
    let Ok(store) = LocalStore::open(&path) else {
        return 0;
    };
    if should_refresh_usage_cache(&store, now_ms, CF_USAGE_UI_CACHE_TTL_MS) {
        1
    } else {
        0
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeBuildCfGraphqlRequestJson(
    mut env: JNIEnv,
    _class: JClass,
    account_id: JString,
    now_ms: jlong,
) -> jstring {
    let acct = read_jstr(&mut env, &account_id);
    let out = build_graphql_usage_request_body(&acct, now_ms).unwrap_or_default();
    to_jstring(&mut env, &out)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeApplyCfGraphqlResponseJson(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    resp_json: JString,
    has_api_token: jboolean,
    now_ms: jlong,
) -> jstring {
    let path = read_jstr(&mut env, &db_path);
    let resp = read_jstr(&mut env, &resp_json);
    let Ok(store) = LocalStore::open(&path) else {
        return to_jstring(&mut env, "");
    };
    let cfg = load_monitor_config(&store, has_api_token != 0);
    let cloud_storage = load_cached_cloud_storage(&store);
    match parse_graphql_usage_response(&resp, &cfg, now_ms, None, cloud_storage) {
        Ok(mut report) => {
            save_cached_usage_report(&store, &mut report, now_ms);
            let json = serde_json::to_string(&report).unwrap_or_default();
            to_jstring(&mut env, &json)
        }
        Err(_) => to_jstring(&mut env, ""),
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeGetCachedCfUsageReportJson(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    has_api_token: jboolean,
    now_ms: jlong,
) -> jstring {
    let path = read_jstr(&mut env, &db_path);
    let Ok(store) = LocalStore::open(&path) else {
        return to_jstring(&mut env, "{}");
    };
    let cfg = load_monitor_config(&store, has_api_token != 0);
    let rep = load_cached_usage_report(&store, &cfg, now_ms);
    let out = serde_json::to_string(&rep).unwrap_or_else(|_| "{}".to_string());
    to_jstring(&mut env, &out)
}

// =========================================================================
// Zero-Knowledge Multi-Pattern Device Pairing JNI Bridge
// =========================================================================

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeParsePairingUriJson(
    mut env: JNIEnv,
    _class: JClass,
    raw_uri: JString,
) -> jstring {
    let raw = read_jstr(&mut env, &raw_uri);
    let out = match parse_pairing_uri(&raw) {
        Ok(parsed) => serde_json::json!({ "ok": true, "parsed": parsed }).to_string(),
        Err(err) => serde_json::json!({ "ok": false, "error": err }).to_string(),
    };
    to_jstring(&mut env, &out)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeGenerateQrMatrixJson(
    mut env: JNIEnv,
    _class: JClass,
    content: JString,
) -> jstring {
    let raw = read_jstr(&mut env, &content);
    let out = match generate_qr_matrix(&raw) {
        Ok(mat) => serde_json::json!({
            "ok": true,
            "width": mat.width,
            "modules": mat.modules,
        })
        .to_string(),
        Err(err) => serde_json::json!({ "ok": false, "error": err }).to_string(),
    };
    to_jstring(&mut env, &out)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeComputeConfirmationCode(
    mut env: JNIEnv,
    _class: JClass,
    session_id: JString,
    peer_pk_b64: JString,
) -> jstring {
    let sid = read_jstr(&mut env, &session_id);
    let pk = read_jstr(&mut env, &peer_pk_b64);
    to_jstring(&mut env, &compute_confirmation_code(&sid, &pk))
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeBuildInviteUriJson(
    mut env: JNIEnv,
    _class: JClass,
    base_url: JString,
    session_id: JString,
    claim_secret: JString,
) -> jstring {
    let bu = read_jstr(&mut env, &base_url);
    let sid = read_jstr(&mut env, &session_id);
    let cs = read_jstr(&mut env, &claim_secret);
    let out = match build_invite_uri(&bu, &sid, &cs)
        .and_then(|uri| generate_qr_matrix(&uri).map(|mat| (uri, mat)))
    {
        Ok((uri, mat)) => serde_json::json!({
            "ok": true,
            "pairing_uri": uri,
            "qr_width": mat.width,
            "qr_modules": mat.modules,
        })
        .to_string(),
        Err(err) => serde_json::json!({ "ok": false, "error": err }).to_string(),
    };
    to_jstring(&mut env, &out)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeCreateInviteJoinSessionJson(
    mut env: JNIEnv,
    _class: JClass,
    session_id: JString,
) -> jstring {
    let sid = read_jstr(&mut env, &session_id);
    let out = match create_invite_join_session(&sid) {
        Ok(sess) => serde_json::json!({
            "ok": true,
            "session_id": sess.session_id,
            "poll_secret": sess.poll_secret,
            "poll_hash": sess.poll_hash,
            "secret_key_b64": sess.secret_key_b64,
            "public_key_b64": sess.public_key_b64,
            "confirmation_code": sess.confirmation_code,
        })
        .to_string(),
        Err(err) => serde_json::json!({ "ok": false, "error": err }).to_string(),
    };
    to_jstring(&mut env, &out)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeCreateApprovalSessionJson(
    mut env: JNIEnv,
    _class: JClass,
    source_id: JString,
    os: JString,
    device_name: JString,
) -> jstring {
    let sid = read_jstr(&mut env, &source_id);
    let os_str = read_jstr(&mut env, &os);
    let name = read_jstr(&mut env, &device_name);
    let out = match create_approval_request(&sid, &os_str, &name) {
        Ok(sess) => serde_json::json!({
            "ok": true,
            "session_id": sess.session_id,
            "poll_secret": sess.poll_secret,
            "poll_hash": sess.poll_hash,
            "secret_key_b64": sess.secret_key_b64,
            "public_key_b64": sess.public_key_b64,
            "confirmation_code": sess.confirmation_code,
            "qr_uri": sess.qr_uri,
            "qr_width": sess.qr_matrix.width,
            "qr_modules": sess.qr_matrix.modules,
        })
        .to_string(),
        Err(err) => serde_json::json!({ "ok": false, "error": err }).to_string(),
    };
    to_jstring(&mut env, &out)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeEncryptApprovalBundleJson(
    mut env: JNIEnv,
    _class: JClass,
    session_id: JString,
    target_pk_b64: JString,
    bundle_json: JString,
) -> jstring {
    let sid = read_jstr(&mut env, &session_id);
    let target_pk = read_jstr(&mut env, &target_pk_b64);
    let raw = read_jstr(&mut env, &bundle_json);
    let out = match serde_json::from_str::<PairingSecretBundle>(&raw)
        .map_err(|e| format!("バンドル解析失敗: {e}"))
        .and_then(|bundle| encrypt_approval_bundle(&sid, &target_pk, &bundle))
    {
        Ok(enc) => serde_json::json!({
            "ok": true,
            "peer_public_key": enc.peer_public_key,
            "enc_bundle": enc.enc_bundle,
        })
        .to_string(),
        Err(err) => serde_json::json!({ "ok": false, "error": err }).to_string(),
    };
    to_jstring(&mut env, &out)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativeDecryptApprovalBundleJson(
    mut env: JNIEnv,
    _class: JClass,
    session_id: JString,
    own_sk_b64: JString,
    peer_pk_b64: JString,
    enc_bundle: JString,
) -> jstring {
    let sid = read_jstr(&mut env, &session_id);
    let own_sk = read_jstr(&mut env, &own_sk_b64);
    let peer_pk = read_jstr(&mut env, &peer_pk_b64);
    let enc = read_jstr(&mut env, &enc_bundle);
    let out = match decrypt_approval_bundle(&sid, &own_sk, &peer_pk, &enc) {
        Ok(bundle) => serde_json::json!({ "ok": true, "bundle": bundle }).to_string(),
        Err(err) => serde_json::json!({ "ok": false, "error": err }).to_string(),
    };
    to_jstring(&mut env, &out)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_pastracker_android_core_NativeBridge_nativePrepareForPairedCloud(
    mut env: JNIEnv,
    _class: JClass,
    db_path: JString,
    new_endpoint: JString,
    new_key_id: JString,
    previous_key_id: JString,
) -> jboolean {
    let path = read_jstr(&mut env, &db_path);
    let endpoint = read_jstr(&mut env, &new_endpoint);
    let next_kid = read_jstr(&mut env, &new_key_id);
    let prev_kid = read_opt_jstr(&mut env, &previous_key_id);
    let Ok(store) = LocalStore::open(&path) else {
        return 0;
    };
    match store.prepare_for_paired_cloud(&endpoint, &next_kid, prev_kid.as_deref()) {
        Ok(_) => 1,
        Err(_) => 0,
    }
}

