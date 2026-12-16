use std::cmp::Reverse;
use std::collections::{BTreeMap, HashMap, HashSet};

use chrono::{Datelike, Duration, NaiveDate, TimeZone, Timelike};
use chrono_tz::Tz;

use crate::app_names::matches_app_query;
use crate::db::LocalStore;
use crate::models::*;
use crate::presets::{
    app_preset, browser_family_preset, detect_browser_family, deterministic_brand_color,
    domain_preset, synthetic_browser_key,
};
use crate::web_history::{
    canonical_url, compatible_listing_titles, has_unread_count_prefix, same_listing, url_host,
    PAGINATION_GAP_MS, SAME_URL_GAP_MS,
};

#[derive(Debug, Clone)]
pub(crate) struct EffectiveSpan {
    pub(crate) record_id: String,
    pub(crate) source_id: String,
    pub(crate) start_at: i64,
    pub(crate) end_at: i64,
    pub(crate) entity_key: String,
    pub(crate) display_name: String,
    pub(crate) entity_type: String, // "app" | "website"
    pub(crate) browser_family: Option<String>,
    pub(crate) browser_app_key: Option<String>,
    pub(crate) category: Category,
    pub(crate) category_id: String,
    pub(crate) category_name: String,
    pub(crate) category_color: String,
    pub(crate) category_role: CategoryRole,
    pub(crate) device: String, // "windows" | "android"
    pub(crate) brand_color: String,
    pub(crate) detail_title: Option<String>,
    pub(crate) url: Option<String>,
    pub(crate) is_continued: u8,
}

pub(crate) fn resolve_category_meta<'a>(
    cat_id: &str,
    categories: &'a HashMap<String, CategoryDef>,
) -> (String, String, String, CategoryRole, Category) {
    if let Some(def) = categories.get(cat_id) {
        return (
            def.id.clone(),
            def.name.clone(),
            def.color_hex.clone(),
            def.role,
            def.role.legacy_category(),
        );
    }
    let fallback_legacy = Category::from_category_id(cat_id);
    let fallback_id = fallback_legacy.default_category_id();
    if let Some(def) = categories.get(fallback_id) {
        return (
            def.id.clone(),
            def.name.clone(),
            def.color_hex.clone(),
            def.role,
            def.role.legacy_category(),
        );
    }
    (
        "other".to_string(),
        "その他".to_string(),
        "#64748B".to_string(),
        CategoryRole::Neutral,
        Category::Other,
    )
}

/// Resolve `[T_start, T_end)` in UTC milliseconds for a logical date `YYYY-MM-DD` with `day_cutoff_hour`.
pub fn logical_day_bounds(logical_date: NaiveDate, tz: Tz, day_cutoff_hour: u8) -> (i64, i64) {
    let cutoff = u32::from(day_cutoff_hour.min(12));
    let start_naive = logical_date
        .and_hms_opt(cutoff, 0, 0)
        .expect("valid logical day start");
    let next_day = logical_date + Duration::days(1);
    let end_naive = next_day
        .and_hms_opt(cutoff, 0, 0)
        .expect("valid logical day end");

    let start_utc = tz
        .from_local_datetime(&start_naive)
        .earliest()
        .map(|dt| dt.timestamp_millis())
        .unwrap_or_else(|| start_naive.and_utc().timestamp_millis());
    let end_utc = tz
        .from_local_datetime(&end_naive)
        .earliest()
        .map(|dt| dt.timestamp_millis())
        .unwrap_or_else(|| end_naive.and_utc().timestamp_millis());

    (start_utc, end_utc)
}

/// Determine which logical date a UTC timestamp belongs to.
pub fn logical_date_for_utc(utc_ms: i64, tz: Tz, day_cutoff_hour: u8) -> NaiveDate {
    let dt = chrono::DateTime::from_timestamp_millis(utc_ms)
        .unwrap_or_else(chrono::Utc::now)
        .with_timezone(&tz);
    if dt.hour() < u32::from(day_cutoff_hour.min(12)) {
        dt.date_naive() - Duration::days(1)
    } else {
        dt.date_naive()
    }
}

pub fn parse_tz(tz_name: &str) -> Tz {
    tz_name.parse::<Tz>().unwrap_or(chrono_tz::Asia::Tokyo)
}

/// Sweep-line union of half-open intervals `[start, end)`.
pub fn union_intervals(mut spans: Vec<(i64, i64)>) -> Vec<(i64, i64)> {
    spans.retain(|(s, e)| e > s);
    if spans.is_empty() {
        return Vec::new();
    }
    spans.sort_unstable_by_key(|&(s, e)| (s, e));
    let mut merged = Vec::with_capacity(spans.len());
    let mut cur = spans[0];
    for &(s, e) in &spans[1..] {
        if s <= cur.1 {
            cur.1 = cur.1.max(e);
        } else {
            merged.push(cur);
            cur = (s, e);
        }
    }
    merged.push(cur);
    merged
}

pub fn subtract_interval_set(base: &[(i64, i64)], cuts: &[(i64, i64)]) -> Vec<(i64, i64)> {
    if base.is_empty() || cuts.is_empty() {
        return base.to_vec();
    }
    let cuts = union_intervals(cuts.to_vec());
    let mut out = Vec::new();
    for &(mut bs, be) in base {
        if be <= bs {
            continue;
        }
        for &(cs, ce) in &cuts {
            if ce <= bs {
                continue;
            }
            if cs >= be {
                break;
            }
            if cs > bs {
                out.push((bs, cs));
            }
            bs = ce.min(be);
            if bs >= be {
                break;
            }
        }
        if bs < be {
            out.push((bs, be));
        }
    }
    out
}

pub fn intersect_interval_sets(a: &[(i64, i64)], b: &[(i64, i64)]) -> Vec<(i64, i64)> {
    let a = union_intervals(a.to_vec());
    let b = union_intervals(b.to_vec());
    let mut out = Vec::new();
    let (mut i, mut j) = (0usize, 0usize);
    while i < a.len() && j < b.len() {
        let s = a[i].0.max(b[j].0);
        let e = a[i].1.min(b[j].1);
        if e > s {
            out.push((s, e));
        }
        if a[i].1 < b[j].1 {
            i += 1;
        } else {
            j += 1;
        }
    }
    out
}

pub fn total_duration_ms(spans: &[(i64, i64)]) -> i64 {
    spans.iter().map(|(s, e)| (e - s).max(0)).sum()
}

/// Build effective spans within `[from_ms, to_ms)` by clipping browser `web_sessions`
/// against OS browser `app_sessions` and subtracting inactive/away `device_states`.
pub(crate) fn build_effective_spans(
    store: &LocalStore,
    from_ms: i64,
    to_ms: i64,
    scope: DeviceScope,
) -> rusqlite::Result<Vec<EffectiveSpan>> {
    build_effective_spans_with_live(store, from_ms, to_ms, scope, None)
}

pub(crate) fn merge_live_web_sessions(
    web_rows: &mut Vec<WebSessionRecord>,
    store: &LocalStore,
    from_ms: i64,
    to_ms: i64,
    as_of_ms: i64,
) -> rusqlite::Result<()> {
    for live_ws in store.load_live_web_sessions(from_ms, to_ms, as_of_ms)? {
        if !web_rows.iter().any(|r| {
            r.source_id == live_ws.source_id
                && r.start_at == live_ws.start_at
                && r.end_at >= live_ws.end_at
        }) {
            web_rows.retain(|r| !(r.source_id == live_ws.source_id && r.start_at == live_ws.start_at));
            web_rows.push(live_ws);
        }
    }
    Ok(())
}

pub(crate) fn build_effective_spans_with_live(
    store: &LocalStore,
    from_ms: i64,
    to_ms: i64,
    scope: DeviceScope,
    live: Option<&ActivityTimelineLive>,
) -> rusqlite::Result<Vec<EffectiveSpan>> {
    let mut app_rows = store.query_app_sessions(from_ms, to_ms)?;
    let mut web_rows = store.query_web_sessions(from_ms, to_ms)?;
    let mut state_rows = store.query_device_states(from_ms, to_ms)?;
    let mut devices = store.load_activity_source_os()?;

    if let Some(live) = live {
        let live_end = live
            .foreground
            .as_ref()
            .map(|f| f.end_at)
            .or_else(|| live.states.iter().map(|s| s.end_at).max());
        if let Some(as_of) = live_end {
            merge_live_web_sessions(&mut web_rows, store, from_ms, to_ms, as_of)?;
        }
        if let Some(ref open) = live.foreground {
            if open.end_at > from_ms
                && open.start_at < to_ms
                && !app_rows
                    .iter()
                    .any(|row| row.source_id == open.source_id && row.start_at == open.start_at && row.end_at >= open.end_at)
            {
                app_rows.retain(|row| !(row.source_id == open.source_id && row.start_at == open.start_at));
                devices.insert(open.source_id.clone(), open.os.clone());
                app_rows.push(open.clone());
            }
        }
        for state in &live.states {
            if state.end_at > from_ms
                && state.start_at < to_ms
                && !state_rows.iter().any(|row| {
                    row.source_id == state.source_id
                        && row.state_kind == state.state_kind
                        && row.start_at == state.start_at
                        && row.end_at >= state.end_at
                })
            {
                state_rows.retain(|row| {
                    !(row.source_id == state.source_id
                        && row.state_kind == state.state_kind
                        && row.start_at == state.start_at)
                });
                state_rows.push(state.clone());
            }
        }
    }

    build_effective_spans_from_rows(
        store,
        from_ms,
        to_ms,
        scope,
        &app_rows,
        &web_rows,
        &state_rows,
        Some(&devices),
    )
}

/// Combine recorded browser and operating-system activity using the same rules in each view.
#[allow(clippy::too_many_arguments)]
pub(crate) fn build_effective_spans_from_rows(
    store: &LocalStore,
    from_ms: i64,
    to_ms: i64,
    scope: DeviceScope,
    app_rows: &[AppSessionRecord],
    web_rows: &[WebSessionRecord],
    state_rows: &[DeviceStateRecord],
    state_sources: Option<&HashMap<String, String>>,
) -> rusqlite::Result<Vec<EffectiveSpan>> {
    let names = store.load_app_names()?;
    let apps_meta = store.load_app_categories(&names)?;
    let domains_meta = store.load_domains_meta_map()?;
    let categories_map = store.load_categories_map()?;
    let privacy = store.load_privacy_engine();

    // App activity can only be cut by inactivity on the same device.
    let mut inactive_windows = Vec::new();
    let mut inactive_by_source: HashMap<&str, Vec<(i64, i64)>> = HashMap::new();
    let app_os_by_source: HashMap<_, _> = app_rows
        .iter()
        .map(|row| (row.source_id.as_str(), row.os.as_str()))
        .collect();
    for st in state_rows {
        let s = st.start_at.max(from_ms);
        let e = st.end_at.min(to_ms);
        if e <= s {
            continue;
        }
        if inactive_state_label(st).is_some() {
            inactive_by_source
                .entry(&st.source_id)
                .or_default()
                .push((s, e));
            let os = app_os_by_source
                .get(st.source_id.as_str())
                .copied()
                .or_else(|| {
                    state_sources
                        .and_then(|sources| sources.get(&st.source_id))
                        .map(String::as_str)
                });
            if os == Some("windows") {
                inactive_windows.push((s, e));
            }
        }
    }
    for intervals in inactive_by_source.values_mut() {
        *intervals = union_intervals(std::mem::take(intervals));
    }

    // Collect browser foreground intervals per browser_family on Windows for EffectiveWeb clipping
    let mut browser_fg_by_family: HashMap<String, Vec<(i64, i64)>> = HashMap::new();
    let mut browser_app_key_by_family: HashMap<String, String> = HashMap::new();
    let mut effective_app_pieces: Vec<(&AppSessionRecord, i64, i64)> = Vec::new();
    let mut known_windows = inactive_windows;

    for row in app_rows {
        let dev = if row.os == "android" {
            "android"
        } else {
            "windows"
        };
        if (scope == DeviceScope::Windows && dev != "windows")
            || (scope == DeviceScope::Android && dev != "android")
        {
            continue;
        }
        let clipped = (row.start_at.max(from_ms), row.end_at.min(to_ms));
        if clipped.1 <= clipped.0 {
            continue;
        }
        if dev == "windows" {
            known_windows.push(clipped);
        }
        let mask = inactive_by_source
            .get(row.source_id.as_str())
            .map_or(&[][..], Vec::as_slice);
        for (s, e) in subtract_interval_set(&[clipped], mask) {
            if dev == "windows" {
                if let Some(bf) = row
                    .browser_family
                    .as_deref()
                    .or_else(|| detect_browser_family(&row.app_key))
                {
                    browser_fg_by_family
                        .entry(bf.to_string())
                        .or_default()
                        .push((s, e));
                    browser_app_key_by_family
                        .entry(bf.to_string())
                        .or_insert_with(|| row.app_key.clone());
                }
            }
            effective_app_pieces.push((row, s, e));
        }
    }

    // Build EffectiveWeb spans clipped by OS browser foreground intervals (Windows scope)
    let mut effective_spans: Vec<EffectiveSpan> = Vec::new();
    let mut web_covered_by_family: HashMap<String, Vec<(i64, i64)>> = HashMap::new();

    if scope != DeviceScope::Android {
        let mut seen_web_ranges: Vec<(i64, i64)> = Vec::new();
        for w in web_rows {
            let clipped = (w.start_at.max(from_ms), w.end_at.min(to_ms));
            if clipped.1 <= clipped.0 {
                continue;
            }
            let bf = w.browser_family.as_deref().unwrap_or("edge");
            let allowed = if let Some(b_fg) = browser_fg_by_family.get(bf) {
                intersect_interval_sets(&[clipped], b_fg)
            } else if browser_fg_by_family.is_empty() {
                // A tab can stand in for Windows activity only where the OS has no record.
                let cap_e = clipped.1.min(clipped.0 + 30 * 60 * 1000);
                subtract_interval_set(&[(clipped.0, cap_e)], &known_windows)
            } else {
                Vec::new()
            };

            // Enforce multi-profile exclusivity invariant
            let exclusive = subtract_interval_set(&allowed, &seen_web_ranges);
            let dom_norm = w.domain.to_ascii_lowercase();
            let dmeta = domains_meta.get(&dom_norm);
            let dpreset = domain_preset(&dom_norm);
            let display_name = dmeta
                .map(|m| m.display_name.clone())
                .or_else(|| dpreset.as_ref().map(|p| p.display_name.to_string()))
                .unwrap_or_else(|| dom_norm.clone());
            let raw_cat_id = dmeta
                .map(|m| m.category_id.as_str())
                .or_else(|| dpreset.as_ref().map(|p| p.category_id))
                .unwrap_or("other");
            let (category_id, category_name, category_color, category_role, category) =
                resolve_category_meta(raw_cat_id, &categories_map);
            let brand_color = dmeta
                .map(|m| m.brand_color.clone())
                .or_else(|| dpreset.as_ref().map(|p| p.brand_color.to_string()))
                .unwrap_or_else(|| deterministic_brand_color(&dom_norm));
            let is_excluded_dom = privacy.is_domain_excluded(&dom_norm);

            let browser_app_key = browser_app_key_by_family
                .get(bf)
                .cloned()
                .unwrap_or_else(|| synthetic_browser_key(bf));

            for (s, e) in exclusive {
                seen_web_ranges.push((s, e));
                web_covered_by_family
                    .entry(bf.to_string())
                    .or_default()
                    .push((s, e));
                if is_excluded_dom {
                    continue;
                }
                effective_spans.push(EffectiveSpan {
                    record_id: w.record_id.clone(),
                    source_id: w.source_id.clone(),
                    start_at: s,
                    end_at: e,
                    entity_key: dom_norm.clone(),
                    display_name: display_name.clone(),
                    entity_type: "website".to_string(),
                    browser_family: Some(bf.to_string()),
                    browser_app_key: Some(browser_app_key.clone()),
                    category,
                    category_id: category_id.clone(),
                    category_name: category_name.clone(),
                    category_color: category_color.clone(),
                    category_role,
                    device: "windows".to_string(),
                    brand_color: brand_color.clone(),
                    detail_title: w.title.clone(),
                    url: Some(w.url.clone()),
                    is_continued: w.is_continued,
                });
            }
        }
    }

    // Add app spans, subtracting EffectiveWeb overlay from browser app intervals so browser time is never double-counted
    for (row, s, e) in effective_app_pieces {
        let dev = if row.os == "android" {
            "android"
        } else {
            "windows"
        };
        if privacy.is_app_excluded(dev, &row.app_key) {
            continue;
        }
        let residual = if dev == "windows" {
            if let Some(bf) = row
                .browser_family
                .as_deref()
                .or_else(|| detect_browser_family(&row.app_key))
            {
                if let Some(covered) = web_covered_by_family.get(bf) {
                    subtract_interval_set(&[(s, e)], covered)
                } else {
                    vec![(s, e)]
                }
            } else {
                vec![(s, e)]
            }
        } else {
            vec![(s, e)]
        };

        let ameta = apps_meta.get(&row.app_key);
        let apreset = app_preset(&row.app_key);
        let display_name = names.resolve(&row.app_key, row.app_name.as_deref(), row.browser_family.as_deref());
        let raw_cat_id = ameta
            .map(|m| m.category_id.as_str())
            .or_else(|| apreset.as_ref().map(|p| p.category_id))
            .unwrap_or("other");
        let (category_id, category_name, category_color, category_role, category) =
            resolve_category_meta(raw_cat_id, &categories_map);
        let brand_color = ameta
            .map(|m| m.brand_color.clone())
            .or_else(|| apreset.as_ref().map(|p| p.brand_color.to_string()))
            .unwrap_or_else(|| deterministic_brand_color(&row.app_key));

        let app_bf = row
            .browser_family
            .as_deref()
            .or_else(|| detect_browser_family(&row.app_key))
            .map(str::to_string);

        for (rs, re) in residual {
            effective_spans.push(EffectiveSpan {
                record_id: row.record_id.clone(),
                source_id: row.source_id.clone(),
                start_at: rs,
                end_at: re,
                entity_key: row.app_key.clone(),
                display_name: display_name.clone(),
                entity_type: "app".to_string(),
                browser_family: app_bf.clone(),
                browser_app_key: app_bf.as_ref().map(|_| row.app_key.clone()),
                category,
                category_id: category_id.clone(),
                category_name: category_name.clone(),
                category_color: category_color.clone(),
                category_role,
                device: dev.to_string(),
                brand_color: brand_color.clone(),
                detail_title: row.window_title.clone(),
                url: None,
                is_continued: row.is_continued,
            });
        }
    }

    effective_spans.sort_by_key(|s| (s.start_at, s.end_at));
    Ok(effective_spans)
}

pub(crate) fn inactive_state_label(state: &DeviceStateRecord) -> Option<&'static str> {
    match (state.state_kind.as_str(), state.state.as_str()) {
        ("power", "sleep" | "hibernate") => Some("スリープ"),
        ("power", "off") => Some("電源オフ"),
        ("lock", "locked") => Some("画面ロック"),
        ("display", "off") => Some("画面オフ"),
        ("presence", "away" | "idle") => Some("離席"),
        _ => None,
    }
}

pub(crate) fn format_hhmm(utc_ms: i64, tz: Tz) -> String {
    let dt = chrono::DateTime::from_timestamp_millis(utc_ms)
        .unwrap_or_else(chrono::Utc::now)
        .with_timezone(&tz);
    format!("{:02}:{:02}", dt.hour(), dt.minute())
}

pub(crate) fn weekday_ja(wd: chrono::Weekday) -> &'static str {
    match wd {
        chrono::Weekday::Mon => "月",
        chrono::Weekday::Tue => "火",
        chrono::Weekday::Wed => "水",
        chrono::Weekday::Thu => "木",
        chrono::Weekday::Fri => "金",
        chrono::Weekday::Sat => "土",
        chrono::Weekday::Sun => "日",
    }
}

pub(crate) fn format_date_subtitle_ja(d: NaiveDate) -> String {
    format!(
        "{}年{}月{}日（{}）",
        d.year(),
        d.month(),
        d.day(),
        weekday_ja(d.weekday())
    )
}

pub(crate) fn format_month_day_ja(d: NaiveDate) -> String {
    format!("{}月{}日（{}）", d.month(), d.day(), weekday_ja(d.weekday()))
}

pub(crate) fn timeline_device_matches(scope: DeviceScope, device: Option<&str>) -> bool {
    match scope {
        DeviceScope::All => true,
        DeviceScope::Windows => device == Some("windows"),
        DeviceScope::Android => device == Some("android"),
    }
}

pub(crate) fn gap_label(reason: &str) -> &str {
    match reason {
        "user_paused" => "記録の一時停止",
        "sleep" => "スリープ",
        "unexpected_shutdown" => "予期しないシャットダウン",
        "uipi_elevated_unobservable" => "管理者権限のウィンドウを記録できませんでした",
        _ => "記録中断",
    }
}

/// Read one logical day with the effective intervals, point visits and recorded interruptions.
#[allow(clippy::too_many_arguments)]
pub fn compute_activity_timeline(
    store: &LocalStore,
    logical_date: NaiveDate,
    tz: Tz,
    day_cutoff_hour: u8,
    scope: DeviceScope,
    local_device: DeviceScope,
    now_ms: i64,
    live: Option<ActivityTimelineLive>,
) -> rusqlite::Result<ActivityTimelineViewModel> {
    let transaction = store.conn().unchecked_transaction()?;
    let (start_at, end_at) = logical_day_bounds(logical_date, tz, day_cutoff_hour);
    let observed_end = end_at.min(now_ms);
    let mut model = ActivityTimelineViewModel {
        logical_date: logical_date.to_string(),
        time_zone: tz.name().to_string(),
        start_at,
        end_at,
        as_of_ms: now_ms,
        active_sec: 0,
        windows_sec: 0,
        android_sec: 0,
        pause_state: store.get_pause_state()?,
        entries: Vec::new(),
    };
    if observed_end <= start_at {
        return Ok(model);
    }

    let mut app_rows = store.query_app_sessions(start_at, observed_end)?;
    let mut web_rows = store.query_web_sessions(start_at, observed_end)?;
    let mut state_rows = store.query_device_states(start_at, observed_end)?;
    let gaps = store.query_collection_gaps(start_at, observed_end)?;
    let mut devices = store.load_activity_source_os()?;
    let local_os = match local_device {
        DeviceScope::Windows => Some("windows"),
        DeviceScope::Android => Some("android"),
        DeviceScope::All => None,
    };
    let active_pause = model
        .pause_state
        .pause_started_at
        .filter(|_| model.pause_state.is_paused)
        .map(|since| (since, model.pause_state.pause_until.unwrap_or(now_ms)));
    let mut pauses: HashMap<String, Vec<(i64, i64)>> = HashMap::new();
    for gap in gaps.iter().filter(|gap| gap.reason == "user_paused") {
        if let Some(os) = devices.get(&gap.source_id) {
            pauses
                .entry(os.clone())
                .or_default()
                .push((gap.start_at, gap.end_at));
        }
    }
    if let Some(os) = local_os {
        let bounds = pauses.entry(os.to_string()).or_default();
        bounds.extend(store.load_paused_intervals(start_at)?);
        bounds.extend(active_pause);
    }

    let day_is_current = now_ms < end_at;
    let mut live_app = None;
    let mut live_states = HashSet::new();
    if let Some(live) = live {
        merge_live_web_sessions(&mut web_rows, store, start_at, observed_end, observed_end)?;
        if let Some(open) = live.foreground.filter(|open| {
            !app_rows
                .iter()
                .any(|row| row.source_id == open.source_id && row.start_at == open.start_at && row.end_at >= open.end_at)
        }) {
            app_rows.retain(|row| !(row.source_id == open.source_id && row.start_at == open.start_at));
            devices.insert(open.source_id.clone(), open.os.clone());
            live_app = Some((open.source_id.clone(), open.record_id.clone(), open.end_at));
            app_rows.push(open);
        }
        for state in live.states {
            if !state_rows.iter().any(|row| {
                row.source_id == state.source_id
                    && row.state_kind == state.state_kind
                    && row.start_at == state.start_at
            }) {
                live_states.insert(state.record_id.clone());
                state_rows.push(state);
            }
        }
    }
    let pause_bounds = |device: Option<&str>| {
        device
            .and_then(|os| pauses.get(os))
            .map_or(&[][..], Vec::as_slice)
    };

    let privacy = store.load_privacy_engine();
    let spans = build_effective_spans_from_rows(
        store,
        start_at,
        observed_end,
        scope,
        &app_rows,
        &web_rows,
        &state_rows,
        Some(&devices),
    )?;
    let mut windows = Vec::new();
    let mut android = Vec::new();
    for span in spans {
        let (kind, detail_title, url) = if let Some(url) = &span.url {
            let result = privacy.sanitize_web(url, span.detail_title.as_deref());
            if result.dropped {
                continue;
            }
            (ActivityTimelineEntryKind::Website, result.title, result.url)
        } else {
            let result = privacy.sanitize_app(
                &span.device,
                &span.entity_key,
                span.detail_title.as_deref(),
                detect_browser_family(&span.entity_key).is_some(),
            );
            if result.dropped {
                continue;
            }
            (ActivityTimelineEntryKind::App, result.window_title, None)
        };
        let unpaused = subtract_interval_set(
            &[(span.start_at, span.end_at)],
            pause_bounds(Some(&span.device)),
        );
        for (start, end) in unpaused {
            if span.device == "android" {
                android.push((start, end));
            } else {
                windows.push((start, end));
            }
            let is_current = day_is_current
                && !model.pause_state.is_paused
                && live_app.as_ref().is_some_and(|(source_id, id, live_end)| {
                    span.source_id == *source_id && span.record_id == *id && end == *live_end
                });
            model.entries.push(ActivityTimelineEntry {
                id: format!("span:{}:{}:{}", span.source_id, span.record_id, start),
                kind,
                start_at: start,
                end_at: end,
                device: Some(span.device.clone()),
                entity_key: Some(span.entity_key.clone()),
                display_name: span.display_name.clone(),
                detail_title: detail_title.clone(),
                url: url.clone(),
                brand_color: span.brand_color.clone(),
                category_id: Some(span.category_id.clone()),
                category_name: Some(span.category_name.clone()),
                category_color: Some(span.category_color.clone()),
                is_current,
            });
        }
    }
    let windows = union_intervals(windows);
    let android = union_intervals(android);
    model.windows_sec = (total_duration_ms(&windows) / 1000) as u32;
    model.android_sec = (total_duration_ms(&android) / 1000) as u32;
    model.active_sec =
        (total_duration_ms(&union_intervals([windows, android].concat())) / 1000) as u32;

    let domains = store.load_domains_meta_map()?;
    let visit_groups = history_visits(
        store,
        start_at,
        observed_end,
        None,
        None,
        None,
        tz,
        day_cutoff_hour,
        usize::MAX,
        vec![],
    )?;
    for group in visit_groups {
        let Some(visit) = group.into_iter().next() else {
            continue;
        };
        let device = devices
            .get(&visit.source_id)
            .map(String::as_str)
            .or_else(|| {
                (visit.origin_visit_id.as_deref() == Some("android_share")).then_some("android")
            })
            .or(Some("windows"));
        if !timeline_device_matches(scope, device)
            || pause_bounds(device)
                .iter()
                .any(|&(start, end)| (start..end).contains(&visit.visited_at))
        {
            continue;
        }
        let record = privacy.sanitize_web(&visit.url, visit.title.as_deref());
        let (Some(domain), Some(url)) = (record.domain, record.url) else {
            continue;
        };
        let meta = domains.get(&domain);
        let preset = domain_preset(&domain);
        let display_name = meta
            .map(|item| item.display_name.clone())
            .or_else(|| preset.as_ref().map(|item| item.display_name.to_string()))
            .unwrap_or_else(|| domain.clone());
        let brand_color = meta
            .map(|item| item.brand_color.clone())
            .or_else(|| preset.as_ref().map(|item| item.brand_color.to_string()))
            .unwrap_or_else(|| deterministic_brand_color(&domain));
        model.entries.push(ActivityTimelineEntry {
            id: format!("visit:{}:{}", visit.source_id, visit.record_id),
            kind: ActivityTimelineEntryKind::Visit,
            start_at: visit.visited_at,
            end_at: visit.visited_at,
            device: device.map(str::to_string),
            entity_key: Some(domain),
            display_name,
            detail_title: record.title,
            url: Some(url),
            brand_color,
            category_id: None,
            category_name: None,
            category_color: None,
            is_current: false,
        });
    }

    for state in state_rows {
        let Some(label) = inactive_state_label(&state) else {
            continue;
        };
        let live = live_states.contains(&state.record_id);
        let device = devices
            .get(&state.source_id)
            .map(String::as_str)
            .or_else(|| if live { local_os } else { None });
        let start = state.start_at.max(start_at);
        let end = state.end_at.min(observed_end);
        if end > start && timeline_device_matches(scope, device) {
            for (piece_start, piece_end) in
                subtract_interval_set(&[(start, end)], pause_bounds(device))
            {
                model.entries.push(timeline_interruption(
                    format!(
                        "state:{}:{}:{piece_start}",
                        state.source_id, state.record_id
                    ),
                    ActivityTimelineEntryKind::Idle,
                    piece_start,
                    piece_end,
                    device,
                    label,
                    day_is_current && live && piece_end == end && !model.pause_state.is_paused,
                ));
            }
        }
    }
    for gap in gaps {
        let device = devices.get(&gap.source_id).map(String::as_str);
        let start = gap.start_at.max(start_at);
        let end = gap.end_at.min(observed_end);
        if end > start && timeline_device_matches(scope, device) {
            model.entries.push(timeline_interruption(
                format!("gap:{}:{}", gap.source_id, gap.record_id),
                ActivityTimelineEntryKind::Gap,
                start,
                end,
                device,
                gap_label(&gap.reason),
                false,
            ));
        }
    }
    if let Some((paused_since, paused_until)) = active_pause {
        let start = paused_since.max(start_at);
        let end = paused_until.min(observed_end);
        if end > start && timeline_device_matches(scope, local_os) {
            model.entries.push(timeline_interruption(
                format!("pause:{paused_since}"),
                ActivityTimelineEntryKind::Gap,
                start,
                end,
                local_os,
                gap_label("user_paused"),
                day_is_current && end == now_ms,
            ));
        }
    }

    model.entries.sort_by(|a, b| {
        (Reverse(a.start_at), Reverse(a.end_at), &a.id).cmp(&(
            Reverse(b.start_at),
            Reverse(b.end_at),
            &b.id,
        ))
    });
    transaction.commit()?;
    Ok(model)
}

fn timeline_interruption(
    id: String,
    kind: ActivityTimelineEntryKind,
    start_at: i64,
    end_at: i64,
    device: Option<&str>,
    label: &str,
    is_current: bool,
) -> ActivityTimelineEntry {
    ActivityTimelineEntry {
        id,
        kind,
        start_at,
        end_at,
        device: device.map(str::to_string),
        entity_key: None,
        display_name: label.to_string(),
        detail_title: None,
        url: None,
        brand_color: "#B9B9C2".to_string(),
        category_id: None,
        category_name: None,
        category_color: None,
        is_current,
    }
}

pub fn compute_apps_sites_view(
    store: &LocalStore,
    anchor_date: NaiveDate,
    period: &str, // "today" | "week" | "all"
    tz: Tz,
    day_cutoff_hour: u8,
    scope: DeviceScope,
) -> rusqlite::Result<AppsSitesViewModel> {
    compute_apps_sites_view_with_live(store, anchor_date, period, tz, day_cutoff_hour, scope, None)
}

pub fn compute_apps_sites_view_with_live(
    store: &LocalStore,
    anchor_date: NaiveDate,
    period: &str, // "today" | "week" | "all"
    tz: Tz,
    day_cutoff_hour: u8,
    scope: DeviceScope,
    live: Option<&ActivityTimelineLive>,
) -> rusqlite::Result<AppsSitesViewModel> {
    let (start_date, end_date, label) = match period {
        "today" => (anchor_date, anchor_date, "今日"),
        "all" => (anchor_date - Duration::days(29), anchor_date, "過去30日間"),
        _ => {
            let off = anchor_date.weekday().num_days_from_monday() as i64;
            let mon = anchor_date - Duration::days(off);
            (mon, mon + Duration::days(6), "今週")
        }
    };

    let (from_ms, _) = logical_day_bounds(start_date, tz, day_cutoff_hour);
    let (_, to_ms) = logical_day_bounds(end_date, tz, day_cutoff_hour);
    let spans = build_effective_spans_with_live(store, from_ms, to_ms, scope, live)?;

    let mut prod_sec = 0u32;
    let mut soc_sec = 0u32;
    let mut ent_sec = 0u32;
    let mut oth_sec = 0u32;
    let mut by_cat_id: HashMap<String, u32> = HashMap::new();
    for sp in &spans {
        let s = ((sp.end_at - sp.start_at) / 1000).max(0) as u32;
        *by_cat_id.entry(sp.category_id.clone()).or_insert(0) += s;
        match sp.category_role {
            CategoryRole::Focus => prod_sec += s,
            CategoryRole::Communication => soc_sec += s,
            CategoryRole::Distraction => ent_sec += s,
            CategoryRole::Neutral => oth_sec += s,
        }
    }
    let total_sec = prod_sec + soc_sec + ent_sec + oth_sec;
    let all_cats = store.list_categories()?;
    let category_totals: Vec<CategoryDurationSlice> = all_cats
        .into_iter()
        .filter_map(|c| {
            let sec = by_cat_id.get(&c.id).copied().unwrap_or(0);
            if sec == 0 && c.is_system {
                return None;
            }
            Some(CategoryDurationSlice {
                category_id: c.id,
                name: c.name,
                color_hex: c.color_hex,
                role: c.role,
                duration_sec: sec,
                share_pct: (sec as f32 / total_sec.max(1) as f32 * 100.0).round(),
            })
        })
        .collect();
    let mut items = aggregate_ranked_entities(&spans, total_sec.max(1));
    let mut app_grouped_items =
        aggregate_app_grouped_entities(store, &spans, total_sec.max(1))?;

    // Attach 14-day sparkline per entity (both flat and browser-grouped views)
    let spark_start = anchor_date - Duration::days(13);
    let (sf_ms, _) = logical_day_bounds(spark_start, tz, day_cutoff_hour);
    let (_, st_ms) = logical_day_bounds(anchor_date, tz, day_cutoff_hour);
    let spark_spans = build_effective_spans_with_live(store, sf_ms, st_ms, scope, live)?;
    let mut spark_map: HashMap<String, Vec<u32>> = HashMap::new();
    let mut grouped_spark_map: HashMap<String, Vec<u32>> = HashMap::new();
    for sp in &spark_spans {
        let ld = logical_date_for_utc(sp.start_at, tz, day_cutoff_hour);
        let idx = (ld - spark_start).num_days();
        if (0..14).contains(&idx) {
            let dur = ((sp.end_at - sp.start_at) / 1000).max(0) as u32;
            let arr = spark_map
                .entry(sp.entity_key.clone())
                .or_insert_with(|| vec![0u32; 14]);
            arr[idx as usize] += dur;

            let gkey = app_grouped_key_for_span(sp);
            let garr = grouped_spark_map
                .entry(gkey)
                .or_insert_with(|| vec![0u32; 14]);
            garr[idx as usize] += dur;
        }
    }
    for item in &mut items {
        item.sparkline_14d = spark_map
            .remove(&item.key)
            .unwrap_or_else(|| vec![0u32; 14]);
    }
    for item in &mut app_grouped_items {
        item.sparkline_14d = grouped_spark_map
            .remove(&item.key)
            .unwrap_or_else(|| vec![0u32; 14]);
    }

    let app_grouped_total_items = app_grouped_items.len();
    Ok(AppsSitesViewModel {
        period_label: label.to_string(),
        total_items: items.len(),
        total_sec,
        productivity_sec: prod_sec,
        social_sec: soc_sec,
        entertainment_sec: ent_sec,
        other_sec: oth_sec,
        category_totals,
        items,
        app_grouped_items,
        app_grouped_total_items,
    })
}

pub fn compute_entity_detail(
    store: &LocalStore,
    entity_key: &str,
    anchor_date: NaiveDate,
    tz: Tz,
    day_cutoff_hour: u8,
    scope: DeviceScope,
) -> rusqlite::Result<Option<EntityDetailViewModel>> {
    compute_entity_detail_for_period(store, entity_key, anchor_date, "all", tz, day_cutoff_hour, scope)
}

pub fn compute_entity_detail_for_period(
    store: &LocalStore,
    entity_key: &str,
    anchor_date: NaiveDate,
    period: &str, // "today" | "week" | "all"
    tz: Tz,
    day_cutoff_hour: u8,
    scope: DeviceScope,
) -> rusqlite::Result<Option<EntityDetailViewModel>> {
    let start_30 = anchor_date - Duration::days(29);
    let (from_30, _) = logical_day_bounds(start_30, tz, day_cutoff_hour);
    let (_, to_now) = logical_day_bounds(anchor_date, tz, day_cutoff_hour);
    let spans = build_effective_spans(store, from_30, to_now, scope)?;

    let bf_opt = detect_browser_family(entity_key);
    let is_android_key = entity_key.starts_with("android:");
    let is_windows_browser = bf_opt.is_some() && !is_android_key;
    let privacy = store.load_privacy_engine();

    let matching: Vec<&EffectiveSpan> = if let Some(bf) = bf_opt.filter(|_| is_windows_browser) {
        spans
            .iter()
            .filter(|s| {
                if s.entity_key == entity_key {
                    return true;
                }
                if s.device == "windows"
                    && s.entity_type == "website"
                    && s.browser_family.as_deref() == Some(bf)
                {
                    if let Some(url) = &s.url {
                        if privacy.sanitize_web(url, s.detail_title.as_deref()).dropped {
                            return false;
                        }
                    }
                    return true;
                }
                false
            })
            .collect()
    } else {
        spans
            .iter()
            .filter(|s| s.entity_key == entity_key)
            .collect()
    };

    if matching.is_empty() {
        return Ok(None);
    }

    let names = store.load_app_names()?;
    let apps_meta = store.load_app_categories(&names)?;
    let categories_map = store.load_categories_map()?;

    let (today_from, today_to) = logical_day_bounds(anchor_date, tz, day_cutoff_hour);
    let week_off = anchor_date.weekday().num_days_from_monday() as i64;
    let (week_from, _) =
        logical_day_bounds(anchor_date - Duration::days(week_off), tz, day_cutoff_hour);

    let mut today_ms = 0i64;
    let mut week_ms = 0i64;
    let mut all_ms = 0i64;
    let mut visits_total = 0u32;
    let mut last_30d_ms = vec![0i64; 30];

    for sp in &matching {
        let dur_ms = (sp.end_at - sp.start_at).max(0);
        all_ms += dur_ms;
        if sp.is_continued == 0 {
            visits_total += 1;
        }
        let t_overlap = (sp.end_at.min(today_to) - sp.start_at.max(today_from)).max(0);
        today_ms += t_overlap;
        let w_overlap = (sp.end_at.min(today_to) - sp.start_at.max(week_from)).max(0);
        week_ms += w_overlap;

        let ld = logical_date_for_utc(sp.start_at, tz, day_cutoff_hour);
        let idx = (ld - start_30).num_days();
        if (0..30).contains(&idx) {
            last_30d_ms[idx as usize] += dur_ms;
        }
    }

    let today_sec = (today_ms / 1000) as u32;
    let week_sec = (week_ms / 1000) as u32;
    let all_sec = (all_ms / 1000) as u32;
    let last_30d: Vec<u32> = last_30d_ms.into_iter().map(|ms| (ms / 1000) as u32).collect();

    let active_days_30d = last_30d.iter().filter(|&&v| v > 0).count() as u32;
    let avg_daily_30d_sec = if active_days_30d > 0 {
        all_sec / active_days_30d
    } else {
        0
    };

    // Resolve canonical header metadata
    let first = matching[0];
    let (
        canonical_key,
        display_name,
        entity_type,
        is_browser,
        browser_family,
        category,
        category_id,
        category_name,
        category_color,
        brand_color,
    ) = if let Some(bf) = bf_opt.filter(|_| is_windows_browser) {
        let resolved_key = matching
            .iter()
            .find(|s| s.entity_type == "app")
            .map(|s| s.entity_key.clone())
            .or_else(|| matching.iter().find_map(|s| s.browser_app_key.clone()))
            .unwrap_or_else(|| entity_key.to_string());
        let ameta = apps_meta.get(&resolved_key);
        let apreset = app_preset(&resolved_key);
        let bpreset = browser_family_preset(bf);
        let name = names.resolve(&resolved_key, None, Some(bf));
        let raw_cat_id = ameta
            .map(|m| m.category_id.as_str())
            .or_else(|| apreset.as_ref().map(|p| p.category_id))
            .unwrap_or(bpreset.category_id);
        let (cat_id, cat_name, cat_color, _cat_role, cat) =
            resolve_category_meta(raw_cat_id, &categories_map);
        let bcolor = ameta
            .map(|m| m.brand_color.clone())
            .or_else(|| apreset.as_ref().map(|p| p.brand_color.to_string()))
            .unwrap_or_else(|| bpreset.brand_color.to_string());
        (
            resolved_key,
            name,
            "app".to_string(),
            true,
            Some(bf.to_string()),
            cat.as_str().to_string(),
            cat_id,
            cat_name,
            cat_color,
            bcolor,
        )
    } else {
        (
            first.entity_key.clone(),
            first.display_name.clone(),
            first.entity_type.clone(),
            bf_opt.is_some(),
            bf_opt.map(str::to_string),
            first.category.as_str().to_string(),
            first.category_id.clone(),
            first.category_name.clone(),
            first.category_color.clone(),
            first.brand_color.clone(),
        )
    };

    // Breakdown scope bounds (aligned with caller's selected period)
    let (normalized_period, bd_from, bd_to) = match period {
        "today" => ("today", today_from, today_to),
        "week" => ("week", week_from, today_to),
        _ => ("all", from_30, to_now),
    };

    let mut breakdown_total_ms = 0i64;
    let mut site_groups = Vec::new();
    let mut page_usages = Vec::new();
    let mut window_titles = Vec::new();

    struct PageUsageAcc {
        duration_ms: i64,
        url: Option<String>,
        best_real_title: Option<(bool, i64, String)>,
        fallback_title: String,
    }

    fn accumulate_page_usage(
        pages: &mut HashMap<String, PageUsageAcc>,
        raw_title: Option<&str>,
        clean_url: Option<String>,
        domain: &str,
        browser_name: &str,
        dur_ms: i64,
    ) {
        let cleaned_real = raw_title
            .map(|t| strip_app_suffix(t, browser_name))
            .filter(|s| !s.is_empty());
        let fallback_title =
            format_page_title(None, clean_url.as_deref(), domain, browser_name);
        let key = clean_url
            .clone()
            .unwrap_or_else(|| format!("title:{}", cleaned_real.as_deref().unwrap_or(&fallback_title)));
        let entry = pages.entry(key).or_insert_with(|| PageUsageAcc {
            duration_ms: 0,
            url: clean_url,
            best_real_title: None,
            fallback_title,
        });
        entry.duration_ms += dur_ms;
        if let Some(t) = cleaned_real {
            let clean_no_badge = !has_unread_count_prefix(&t);
            let replace = entry
                .best_real_title
                .as_ref()
                .is_none_or(|(prev_clean, prev_ms, _)| (clean_no_badge, dur_ms) > (*prev_clean, *prev_ms));
            if replace {
                entry.best_real_title = Some((clean_no_badge, dur_ms, t));
            }
        }
    }

    if is_windows_browser {
        struct SiteGroupAcc {
            display_name: String,
            brand_color: String,
            category_id: String,
            category_name: String,
            category_color: String,
            duration_ms: i64,
            pages: HashMap<String, PageUsageAcc>,
        }

        let mut by_domain: HashMap<String, SiteGroupAcc> = HashMap::new();
        let mut unknown_ms = 0i64;

        for sp in &matching {
            let s = sp.start_at.max(bd_from);
            let e = sp.end_at.min(bd_to);
            if e <= s {
                continue;
            }
            let dur_ms = e - s;
            if sp.entity_type == "website" {
                let san = sp
                    .url
                    .as_deref()
                    .map(|u| privacy.sanitize_web(u, sp.detail_title.as_deref()));
                if let Some(ref res) = san {
                    if res.dropped {
                        continue;
                    }
                }
                breakdown_total_ms += dur_ms;
                let dom = san
                    .as_ref()
                    .and_then(|r| r.domain.as_deref())
                    .map(str::to_ascii_lowercase)
                    .unwrap_or_else(|| sp.entity_key.to_ascii_lowercase());
                let grp = by_domain.entry(dom.clone()).or_insert_with(|| SiteGroupAcc {
                    display_name: sp.display_name.clone(),
                    brand_color: sp.brand_color.clone(),
                    category_id: sp.category_id.clone(),
                    category_name: sp.category_name.clone(),
                    category_color: sp.category_color.clone(),
                    duration_ms: 0,
                    pages: HashMap::new(),
                });
                grp.duration_ms += dur_ms;

                let clean_url = san
                    .as_ref()
                    .and_then(|r| r.url.clone())
                    .or_else(|| sp.url.clone());
                let raw_title = san
                    .as_ref()
                    .and_then(|r| r.title.as_deref())
                    .or(sp.detail_title.as_deref());
                accumulate_page_usage(
                    &mut grp.pages,
                    raw_title,
                    clean_url,
                    &dom,
                    &display_name,
                    dur_ms,
                );
            } else {
                // Residual browser app time (new tab, settings, InPrivate, unsupported pages)
                breakdown_total_ms += dur_ms;
                unknown_ms += dur_ms;
            }
        }

        let denom = ((breakdown_total_ms / 1000).max(1)) as f32;
        for (dom, acc) in by_domain {
            let grp_sec = ((acc.duration_ms + 500) / 1000).max(1) as u32;
            let mut pages: Vec<SitePageUsage> = acc
                .pages
                .into_values()
                .map(|p| SitePageUsage {
                    title: p
                        .best_real_title
                        .map(|(_, _, t)| t)
                        .unwrap_or(p.fallback_title),
                    url: p.url,
                    duration_sec: ((p.duration_ms + 500) / 1000).max(1) as u32,
                })
                .collect();
            pages.sort_by(|a, b| {
                b.duration_sec
                    .cmp(&a.duration_sec)
                    .then_with(|| a.title.cmp(&b.title))
            });
            if pages.len() > 50 {
                pages.truncate(50);
            }
            site_groups.push(SiteUsageGroup {
                domain: Some(dom),
                display_name: acc.display_name,
                brand_color: acc.brand_color,
                category_id: acc.category_id,
                category_name: acc.category_name,
                category_color: acc.category_color,
                duration_sec: grp_sec,
                share_pct: (grp_sec as f32 / denom * 100.0).round(),
                pages,
            });
        }
        site_groups.sort_by(|a, b| {
            b.duration_sec
                .cmp(&a.duration_sec)
                .then_with(|| a.display_name.cmp(&b.display_name))
        });

        // Always pin unidentified / browser-internal residual time at the end (Backglance rule)
        if unknown_ms >= 500 {
            let unk_sec = ((unknown_ms + 500) / 1000).max(1) as u32;
            site_groups.push(SiteUsageGroup {
                domain: None,
                display_name: "未識別・ブラウザ内部".to_string(),
                brand_color: "#94A3B8".to_string(),
                category_id: "other".to_string(),
                category_name: "その他".to_string(),
                category_color: "#64748B".to_string(),
                duration_sec: unk_sec,
                share_pct: (unk_sec as f32 / denom * 100.0).round(),
                pages: Vec::new(),
            });
        }
    } else if entity_type == "website" {
        let mut by_page: HashMap<String, PageUsageAcc> = HashMap::new();
        for sp in &matching {
            let s = sp.start_at.max(bd_from);
            let e = sp.end_at.min(bd_to);
            if e <= s {
                continue;
            }
            let dur_ms = e - s;
            let san = sp
                .url
                .as_deref()
                .map(|u| privacy.sanitize_web(u, sp.detail_title.as_deref()));
            if let Some(ref res) = san {
                if res.dropped {
                    continue;
                }
            }
            breakdown_total_ms += dur_ms;
            let clean_url = san
                .as_ref()
                .and_then(|r| r.url.clone())
                .or_else(|| sp.url.clone());
            let raw_title = san
                .as_ref()
                .and_then(|r| r.title.as_deref())
                .or(sp.detail_title.as_deref());
            accumulate_page_usage(
                &mut by_page,
                raw_title,
                clean_url,
                &canonical_key,
                &display_name,
                dur_ms,
            );
        }
        page_usages = by_page
            .into_values()
            .map(|p| SitePageUsage {
                title: p
                    .best_real_title
                    .map(|(_, _, t)| t)
                    .unwrap_or(p.fallback_title),
                url: p.url,
                duration_sec: ((p.duration_ms + 500) / 1000).max(1) as u32,
            })
            .collect();
        page_usages.sort_by(|a, b| {
            b.duration_sec
                .cmp(&a.duration_sec)
                .then_with(|| a.title.cmp(&b.title))
        });
        page_usages.truncate(50);
    } else {
        let mut by_title: HashMap<String, i64> = HashMap::new();
        for sp in &matching {
            let s = sp.start_at.max(bd_from);
            let e = sp.end_at.min(bd_to);
            if e <= s {
                continue;
            }
            let dur_ms = e - s;
            let san = privacy.sanitize_app(
                &sp.device,
                &sp.entity_key,
                sp.detail_title.as_deref(),
                is_browser,
            );
            if san.dropped {
                continue;
            }
            breakdown_total_ms += dur_ms;
            if let Some(raw_t) = san.window_title.as_deref() {
                let clean = strip_app_suffix(raw_t, &display_name);
                if !clean.is_empty() {
                    *by_title.entry(clean).or_insert(0) += dur_ms;
                }
            }
        }
        window_titles = by_title
            .into_iter()
            .map(|(title, ms)| SitePageUsage {
                title,
                url: None,
                duration_sec: ((ms + 500) / 1000).max(1) as u32,
            })
            .collect();
        window_titles.sort_by(|a, b| {
            b.duration_sec
                .cmp(&a.duration_sec)
                .then_with(|| a.title.cmp(&b.title))
        });
        window_titles.truncate(50);
    }

    let breakdown_total_sec = (breakdown_total_ms / 1000) as u32;

    let recent_pages = if entity_type == "website" {
        let mut active_by_url: HashMap<String, u32> = HashMap::new();
        for p in &page_usages {
            if let Some(ref u) = p.url {
                *active_by_url.entry(u.clone()).or_insert(0) += p.duration_sec;
            }
        }
        let visits = history_visits(
            store,
            from_30,
            to_now,
            None,
            Some(&canonical_key),
            None,
            tz,
            day_cutoff_hour,
            15,
            vec![],
        )?;
        visits
            .into_iter()
            .filter_map(|group| group.into_iter().next())
            .filter_map(|v| {
                let san = privacy.sanitize_web(&v.url, v.title.as_deref());
                if san.dropped {
                    return None;
                }
                let url = san.url?;
                let active_sec = active_by_url.get(&url).copied().unwrap_or(0);
                Some(WebVisitItemView {
                    record_id: v.record_id,
                    logical_date: logical_date_for_utc(v.visited_at, tz, day_cutoff_hour)
                        .format("%Y-%m-%d")
                        .to_string(),
                    visited_at: v.visited_at,
                    time_label: format_hhmm(v.visited_at, tz),
                    url,
                    domain: san.domain.unwrap_or(v.domain),
                    title: san.title,
                    origin_kind: v.origin_kind,
                    active_sec,
                    brand_color: brand_color.clone(),
                })
            })
            .take(10)
            .collect()
    } else {
        Vec::new()
    };

    Ok(Some(EntityDetailViewModel {
        custom_name: names.custom_name(&canonical_key).map(str::to_owned),
        key: canonical_key,
        display_name,
        entity_type,
        is_browser,
        browser_family,
        category,
        category_id,
        category_name,
        category_color,
        brand_color,
        today_sec,
        week_sec,
        all_time_sec: all_sec,
        visits_total,
        last_30d_sec: last_30d,
        active_days_30d,
        avg_daily_30d_sec,
        breakdown_period: normalized_period.to_string(),
        breakdown_total_sec,
        site_groups,
        page_usages,
        window_titles,
        recent_pages,
    }))
}

fn adjacent_visits(
    newer: &WebVisitRecord,
    older: &WebVisitRecord,
    max_gap_ms: i64,
    tz: Tz,
    cutoff: u8,
    pauses: &[(i64, i64)],
    prefiltered: bool,
) -> bool {
    let gap = newer.visited_at.saturating_sub(older.visited_at);
    if gap > max_gap_ms
        || newer.origin_kind != older.origin_kind
        || newer.source_id != older.source_id
        || newer.origin_visit_id.as_deref() == Some("android_share")
        || older.origin_visit_id.as_deref() == Some("android_share")
    {
        return false;
    }
    // A filtered cloud response can omit the middle page of A → B → A.
    // Only infer adjacency from consecutive browser visit IDs in that case.
    if prefiltered {
        let number = |v: &WebVisitRecord| v.origin_visit_id.as_deref()?.parse::<u64>().ok();
        match (number(older), number(newer)) {
            (Some(a), Some(b)) if a.checked_add(1) == Some(b) => {}
            _ => return false,
        }
    }
    logical_date_for_utc(newer.visited_at, tz, cutoff)
        == logical_date_for_utc(older.visited_at, tz, cutoff)
        && !pauses
            .iter()
            .any(|&(s, e)| s <= newer.visited_at && e >= older.visited_at)
}

/// Merge sorted cloud hits with the indexed SQLite cursor. Fold legacy reloads
/// and paginated runs per `(source_id, origin_kind)` stream before applying the
/// display limit, leaving the event log and exports intact.
#[allow(clippy::too_many_arguments)]
pub(crate) fn history_visits(
    store: &LocalStore,
    from_ms: i64,
    to_ms: i64,
    query: Option<&str>,
    domain: Option<&str>,
    origin_kind: Option<u8>,
    tz: Tz,
    day_cutoff_hour: u8,
    limit: usize,
    mut cloud: Vec<WebVisitRecord>,
) -> rusqlite::Result<Vec<Vec<WebVisitRecord>>> {
    // Both the groups and the visits in each group are newest first.
    let mut out: Vec<Vec<WebVisitRecord>> = Vec::new();
    if limit == 0 {
        return Ok(out);
    }
    let pauses = store.load_paused_intervals(from_ms)?;
    let filtered = origin_kind.is_some()
        || [query, domain]
            .into_iter()
            .flatten()
            .any(|s| !s.trim().is_empty());

    struct StreamCursor {
        group_idx: usize,
        last_remote: bool,
    }
    let mut streams: HashMap<(String, u8), StreamCursor> = HashMap::new();
    let max_fold_gap = SAME_URL_GAP_MS.max(PAGINATION_GAP_MS);

    let prune_streams = |streams: &mut HashMap<(String, u8), StreamCursor>,
                         out: &[Vec<WebVisitRecord>],
                         current_ts: i64| {
        streams.retain(|_, cursor| {
            out[cursor.group_idx]
                .last()
                .is_some_and(|v| v.visited_at.saturating_sub(current_ts) <= max_fold_gap)
        });
    };

    let add = |out: &mut Vec<Vec<WebVisitRecord>>,
               streams: &mut HashMap<(String, u8), StreamCursor>,
               mut visit: WebVisitRecord,
               remote: bool|
     -> bool {
        let stream_key = (visit.source_id.clone(), visit.origin_kind);
        let visit_ts = visit.visited_at;
        if let Some(cursor) = streams.get(&stream_key) {
            let group_idx = cursor.group_idx;
            let prefiltered = filtered && (remote || cursor.last_remote);
            let group = &mut out[group_idx];
            let last = group.last_mut().unwrap();
            if last.url == visit.url
                && adjacent_visits(
                    last,
                    &visit,
                    SAME_URL_GAP_MS,
                    tz,
                    day_cutoff_hour,
                    &pauses,
                    prefiltered,
                )
            {
                visit.title = visit.title.or_else(|| last.title.take());
                *last = visit;
                streams.get_mut(&stream_key).unwrap().last_remote = remote;
                return true;
            }
            if compatible_listing_titles(last.title.as_deref(), visit.title.as_deref())
                && same_listing(&last.url, &visit.url)
                && adjacent_visits(
                    last,
                    &visit,
                    PAGINATION_GAP_MS,
                    tz,
                    day_cutoff_hour,
                    &pauses,
                    prefiltered,
                )
            {
                group.push(visit);
                streams.get_mut(&stream_key).unwrap().last_remote = remote;
                return true;
            }
        }
        if out.len() < limit {
            let idx = out.len();
            out.push(vec![visit]);
            streams.insert(
                stream_key,
                StreamCursor {
                    group_idx: idx,
                    last_remote: remote,
                },
            );
            return true;
        }
        // Display limit reached: this stream's last group cannot fold any further.
        // Continue scanning only while another displayed stream is still within fold range.
        streams.remove(&stream_key);
        prune_streams(streams, out, visit_ts);
        !streams.is_empty()
    };

    // Resolve exact copies before testing adjacency. Otherwise a copy sorted
    // before the original can break a reload chain on either side of a limit.
    let sources: HashMap<_, _> = store
        .list_local_browser_sources()?
        .into_iter()
        .map(|s| (s.source_id, (s.first_linked_at, s.browser_family)))
        .collect();
    let mut pending: Option<(WebVisitRecord, bool)> = None;
    let mut accept = |candidate: Option<(WebVisitRecord, bool)>, remote: bool| -> bool {
        let Some((mut raw_visit, matches)) = candidate else {
            if let Some((held, was_remote)) = pending.take() {
                add(&mut out, &mut streams, held, was_remote);
            }
            return true;
        };

        // Share intents are local visits on the phone, even in older caches with origin 0.
        if raw_visit.origin_visit_id.as_deref() == Some("android_share") {
            raw_visit.origin_kind = 1;
        }
        if !matches {
            // A non-matching local visit only breaks adjacency for its own (source, origin) stream.
            let break_key = (raw_visit.source_id.clone(), raw_visit.origin_kind);
            if pending
                .as_ref()
                .is_some_and(|(h, _)| h.source_id == break_key.0 && h.origin_kind == break_key.1)
            {
                let (held, was_remote) = pending.take().unwrap();
                add(&mut out, &mut streams, held, was_remote);
            }
            streams.remove(&break_key);
            if out.len() >= limit && pending.is_none() {
                prune_streams(&mut streams, &out, raw_visit.visited_at);
                return !streams.is_empty();
            }
            return true;
        }

        if origin_kind.is_some_and(|k| raw_visit.origin_kind != k) {
            return true;
        }
        let mut v = raw_visit;
        if let std::borrow::Cow::Owned(clean) = canonical_url(&v.url) {
            if let Some(host) = url_host(&clean) {
                v.domain = host.to_string();
            }
            v.url = clean;
        }

        if let Some((mut held, was_remote)) = pending.take() {
            let left = sources.get(&held.source_id);
            let right = sources.get(&v.source_id);
            if held.visited_at == v.visited_at
                && held.origin_kind == v.origin_kind
                && held.url == v.url
                && held.origin_visit_id == v.origin_visit_id
                && held
                    .origin_visit_id
                    .as_ref()
                    .is_some_and(|id| !id.is_empty() && id != "android_share")
                && left.zip(right).is_none_or(|(a, b)| a.1 == b.1)
            {
                let held_active = streams.contains_key(&(held.source_id.clone(), held.origin_kind));
                let next_active = streams.contains_key(&(v.source_id.clone(), v.origin_kind));
                let prefer_next = (next_active && !held_active)
                    || (!held_active
                        && right.map(|r| r.0).unwrap_or(i64::MAX)
                            < left.map(|l| l.0).unwrap_or(i64::MAX));
                if prefer_next {
                    std::mem::swap(&mut held, &mut v);
                }
                held.title = held.title.or_else(|| v.title.take());
                pending = Some((held, was_remote && remote));
                return true;
            }
            if !add(&mut out, &mut streams, held, was_remote) {
                return false;
            }
        }
        pending = Some((v, remote));
        true
    };

    // Reverse of scan_web_visits order so that pop() yields the next newest row.
    let order = |a: &WebVisitRecord, b: &WebVisitRecord| {
        a.visited_at
            .cmp(&b.visited_at)
            .then_with(|| b.domain.cmp(&a.domain))
            .then_with(|| b.source_id.cmp(&a.source_id))
            .then_with(|| b.record_id.cmp(&a.record_id))
    };
    cloud.sort_unstable_by(order);
    let exhausted =
        store.scan_web_visits(from_ms, to_ms, query, domain, None, |local, matches| {
            while cloud.last().is_some_and(|v| order(v, &local).is_gt()) {
                if !accept(cloud.pop().map(|v| (v, true)), true) {
                    return false;
                }
            }
            // Prefer the local visit ID, which older Workers omit from search hits.
            if cloud.last().is_some_and(|v| v.record_id == local.record_id) {
                let remote = cloud.pop();
                if !matches {
                    return accept(remote.map(|v| (v, true)), true);
                }
            }
            accept(Some((local, matches)), false)
        })?;
    if exhausted {
        for remote in cloud.into_iter().rev() {
            if !accept(Some((remote, true)), true) {
                return Ok(out);
            }
        }
        accept(None, false);
    }
    Ok(out)
}

pub fn enrich_web_visit_records(
    store: &LocalStore,
    visits: Vec<WebVisitRecord>,
    from_ms: i64,
    to_ms: i64,
    tz: Tz,
    day_cutoff_hour: u8,
) -> rusqlite::Result<Vec<WebVisitItemView>> {
    if visits.is_empty() {
        return Ok(Vec::new());
    }
    let sessions = store.query_web_sessions(from_ms.max(to_ms - 31 * 86_400_000), to_ms)?;
    // Query returns sessions in ascending start order. Consume each foreground
    // interval once, even when paging back to a URL already seen in this run.
    let mut active: HashMap<_, Vec<(i64, i64)>> = HashMap::new();
    for s in sessions {
        active.entry((s.source_id, canonical_url(&s.url).into_owned()))
            .or_default().push((s.start_at, s.end_at));
    }

    let domains_meta = store.load_domains_meta_map()?;
    let mut by_visit = vec![0; visits.len()];
    let mut order: Vec<_> = (0..visits.len()).collect();
    order.sort_by_key(|&i| Reverse(visits[i].visited_at));
    for i in order {
        let v = &visits[i];
        if let Some(spans) = active.get_mut(&(v.source_id.clone(), v.url.clone())) {
            let mut total = 0;
            // Tab events and History timestamps can be slightly out of order.
            while spans.last().is_some_and(|&(s, _)| s >= v.visited_at - 1000) {
                let (s, e) = spans.pop().unwrap();
                total += (e.min(to_ms) - s.max(from_ms)).max(0);
            }
            by_visit[i] = total;
        }
    }
    Ok(visits.into_iter().zip(by_visit)
        .map(|(v, active_ms)| {
            let dom_l = v.domain.to_ascii_lowercase();
            let color = domains_meta
                .get(&dom_l)
                .map(|m| m.brand_color.clone())
                .or_else(|| domain_preset(&dom_l).map(|p| p.brand_color.to_string()))
                .unwrap_or_else(|| deterministic_brand_color(&dom_l));
            let active_sec = ((active_ms + 500) / 1000) as u32;
            WebVisitItemView {
                record_id: v.record_id,
                logical_date: logical_date_for_utc(v.visited_at, tz, day_cutoff_hour)
                    .format("%Y-%m-%d")
                    .to_string(),
                visited_at: v.visited_at,
                time_label: format_hhmm(v.visited_at, tz),
                url: v.url,
                domain: v.domain,
                title: v.title,
                origin_kind: v.origin_kind,
                active_sec,
                brand_color: color,
            }
        })
        .collect())
}

#[derive(Debug, Clone)]
pub struct CoalescedAppTitleSession {
    pub record_id: String,
    pub source_id: String,
    pub os: String,
    pub app_key: String,
    pub observed_app_name: Option<String>,
    pub browser_family: Option<String>,
    pub window_title: Option<String>,
    pub start_at: i64,
    pub end_at: i64,
    pub active_ms: i64,
}

impl CoalescedAppTitleSession {
    pub(crate) fn origin_kind(&self) -> u8 {
        u8::from(self.os == "android")
    }
}

pub(crate) fn local_history_apps(
    store: &LocalStore,
    from_ms: i64,
    to_ms: i64,
    origin_kind: Option<u8>,
    query: Option<&str>,
    raw_scan_cap: usize,
) -> rusqlite::Result<Vec<CoalescedAppTitleSession>> {
    let rows = store.query_history_app_sessions(from_ms, to_ms, origin_kind, query, raw_scan_cap)?;
    Ok(rows.into_iter().filter_map(|r| {
        let window_title = r.window_title.as_deref().map(str::trim).filter(|t| !t.is_empty());
        if window_title.is_none() && r.os != "android" {
            return None;
        }
        Some(CoalescedAppTitleSession {
            record_id: r.record_id,
            source_id: r.source_id,
            os: r.os,
            app_key: r.app_key,
            observed_app_name: r.app_name,
            browser_family: r.browser_family,
            window_title: window_title.map(str::to_owned),
            start_at: r.start_at,
            end_at: r.end_at,
            active_ms: (r.end_at - r.start_at).max(0),
        })
    }).collect())
}

/// Coalesce adjacent or overlapping sessions of the same `(source_id, app_key, window_title)`
/// within `max_gap_ms` (15 minutes, capped at 12 hours total span) so frequent Alt-Tabbing
/// collapses into a single clean viewing span with exact net `active_ms`.
pub fn coalesce_app_title_sessions(
    raw: Vec<CoalescedAppTitleSession>,
) -> Vec<CoalescedAppTitleSession> {
    const MAX_GAP_MS: i64 = 15 * 60_000;
    const MAX_SPAN_MS: i64 = 12 * 3_600_000;

    if raw.len() <= 1 {
        return raw;
    }

    let mut by_key: HashMap<(String, String, Option<String>), Vec<CoalescedAppTitleSession>> =
        HashMap::new();
    for item in raw {
        let k = (
            item.source_id.clone(),
            item.app_key.clone(),
            item.window_title.clone(),
        );
        by_key.entry(k).or_default().push(item);
    }

    let mut merged: Vec<CoalescedAppTitleSession> = Vec::new();
    for mut group in by_key.into_values() {
        group.sort_by_key(|s| (s.start_at, s.end_at));
        let mut cur: Option<CoalescedAppTitleSession> = None;
        for seg in group {
            let seg_dur = (seg.end_at - seg.start_at).max(0);
            let seg_active = if seg.active_ms > 0 {
                seg.active_ms
            } else {
                seg_dur
            };
            match cur.as_mut() {
                None => {
                    let mut first = seg;
                    first.active_ms = seg_active;
                    cur = Some(first);
                }
                Some(c) => {
                    if seg.start_at <= c.end_at + MAX_GAP_MS
                        && seg.end_at - c.start_at <= MAX_SPAN_MS
                    {
                        if seg.start_at >= c.end_at {
                            c.active_ms += seg_active;
                        } else if seg.end_at > c.end_at {
                            c.active_ms += seg.end_at - c.end_at;
                        }
                        c.end_at = c.end_at.max(seg.end_at);
                        if c.observed_app_name.is_none() {
                            c.observed_app_name = seg.observed_app_name;
                        }
                        if c.browser_family.is_none() {
                            c.browser_family = seg.browser_family;
                        }
                    } else {
                        let finished = cur.take().unwrap();
                        merged.push(finished);
                        let mut next = seg;
                        next.active_ms = seg_active;
                        cur = Some(next);
                    }
                }
            }
        }
        if let Some(c) = cur {
            merged.push(c);
        }
    }

    merged.sort_by(|a, b| b.end_at.cmp(&a.end_at).then_with(|| b.start_at.cmp(&a.start_at)));
    merged
}

#[allow(clippy::too_many_arguments)]
pub fn enrich_history_search_items(
    store: &LocalStore,
    groups: Vec<Vec<WebVisitRecord>>,
    app_sessions: Vec<CoalescedAppTitleSession>,
    query: Option<&str>,
    from_ms: i64,
    to_ms: i64,
    tz: Tz,
    day_cutoff_hour: u8,
    limit: usize,
) -> rusqlite::Result<Vec<HistorySearchItemView>> {
    let lengths: Vec<_> = groups.iter().map(Vec::len).collect();
    let mut enriched_web = enrich_web_visit_records(
        store, groups.into_iter().flatten().collect(), from_ms, to_ms, tz, day_cutoff_hour,
    )?.into_iter();
    let app_names = store.load_app_names()?;
    let apps_meta = store.load_app_categories(&app_names)?;
    let q_lower = query
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty());

    let coalesced_apps = coalesce_app_title_sessions(app_sessions);

    let mut items: Vec<HistorySearchItemView> =
        Vec::with_capacity(lengths.len() + coalesced_apps.len());

    for count in lengths {
        let Some(w) = enriched_web.next() else { break };
        let mut pages = Vec::new();
        let mut active_sec = w.active_sec;
        let mut start_at = w.visited_at;
        let mut time_label = w.time_label.clone();
        if count > 1 {
            pages.reserve(count);
            pages.push(HistoryPage {
                record_id: w.record_id.clone(), visited_at: w.visited_at,
                time_label: w.time_label.clone(), url: w.url.clone(),
            });
            for page in enriched_web.by_ref().take(count - 1) {
                active_sec += page.active_sec;
                start_at = page.visited_at;
                pages.push(HistoryPage {
                    record_id: page.record_id, visited_at: start_at,
                    time_label: page.time_label, url: page.url,
                });
            }
            let start_label = format_hhmm(start_at, tz);
            if start_label != time_label {
                time_label = format!("{start_label}–{time_label}");
            }
        }
        let display_title = w
            .title
            .clone()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| w.url.clone());
        let subtitle = w.url.clone();
        items.push(HistorySearchItemView {
            record_id: w.record_id,
            item_kind: "web".to_string(),
            logical_date: w.logical_date,
            sort_ts: w.visited_at,
            start_at,
            end_at: w.visited_at,
            time_label,
            title: display_title,
            subtitle,
            pages,
            url: Some(w.url),
            domain: Some(w.domain),
            app_key: None,
            app_name: None,
            origin_kind: w.origin_kind,
            active_sec,
            gap_sec: None,
            brand_color: w.brand_color,
        });
    }

    for a in coalesced_apps {
        let origin_kind = a.origin_kind();
        let resolved_name = app_names.resolve(
            &a.app_key,
            a.observed_app_name.as_deref(),
            a.browser_family.as_deref(),
        );
        // Android UsageEvents exposes the package and app label, not the screen title.
        if let Some(ref q) = q_lower
            && !matches_app_query(&a.app_key, &resolved_name, a.window_title.as_deref(), q)
        {
            continue;
        }
        let color = apps_meta
            .get(&a.app_key)
            .map(|m| m.brand_color.clone())
            .or_else(|| app_preset(&a.app_key).map(|p| p.brand_color.to_string()))
            .unwrap_or_else(|| deterministic_brand_color(&a.app_key));
        let start_hhmm = format_hhmm(a.start_at, tz);
        let end_hhmm = format_hhmm(a.end_at, tz);
        let time_label = if start_hhmm == end_hhmm {
            start_hhmm
        } else {
            format!("{start_hhmm}–{end_hhmm}")
        };
        let active_sec = ((a.active_ms.max(0) + 500) / 1000) as u32;
        // Cloud hits may already be grouped. Use the net duration before rounding
        // so a continuous session never acquires a gap from the HH:mm labels.
        let gap_ms = (a.end_at - a.start_at - a.active_ms).max(0);
        let gap_sec = ((gap_ms + 500) / 1000) as u32;
        items.push(HistorySearchItemView {
            record_id: a.record_id,
            item_kind: "app".to_string(),
            pages: Vec::new(),
            logical_date: logical_date_for_utc(a.start_at, tz, day_cutoff_hour)
                .format("%Y-%m-%d")
                .to_string(),
            sort_ts: a.end_at,
            start_at: a.start_at,
            end_at: a.end_at,
            time_label,
            title: a.window_title.unwrap_or_else(|| resolved_name.clone()),
            subtitle: resolved_name.clone(),
            url: None,
            domain: None,
            app_key: Some(a.app_key),
            app_name: Some(resolved_name),
            origin_kind,
            active_sec: active_sec.max(1),
            gap_sec: (gap_sec > 0).then_some(gap_sec),
            brand_color: color,
        });
    }

    items.sort_by(|a, b| b.sort_ts.cmp(&a.sort_ts).then_with(|| b.start_at.cmp(&a.start_at)));
    items.truncate(limit);
    Ok(items)
}

#[allow(clippy::too_many_arguments)]
pub fn search_unified_history(
    store: &LocalStore,
    from_ms: i64,
    to_ms: i64,
    query: Option<&str>,
    domain_filter: Option<&str>,
    kind_filter: &str, // "all" | "web" | "app"
    origin_kind_filter: Option<u8>,
    tz: Tz,
    day_cutoff_hour: u8,
    limit: usize,
) -> rusqlite::Result<Vec<HistorySearchItemView>> {
    let kind_norm = kind_filter.trim().to_ascii_lowercase();
    let has_domain = domain_filter
        .map(str::trim)
        .is_some_and(|s| !s.is_empty());
    let include_web = kind_norm != "app";
    let include_app = kind_norm != "web" && !has_domain;

    let visits = if include_web {
        history_visits(
            store,
            from_ms,
            to_ms,
            query,
            domain_filter,
            origin_kind_filter,
            tz,
            day_cutoff_hour,
            limit,
            vec![],
        )?
    } else {
        Vec::new()
    };

    let app_sessions = if include_app {
        let raw_scan_cap = (limit * 12).clamp(300, 4000);
        local_history_apps(store, from_ms, to_ms, origin_kind_filter, query, raw_scan_cap)?
    } else {
        Vec::new()
    };

    enrich_history_search_items(
        store,
        visits,
        app_sessions,
        query,
        from_ms,
        to_ms,
        tz,
        day_cutoff_hour,
        limit,
    )
}

pub(crate) fn aggregate_ranked_entities(
    spans: &[EffectiveSpan],
    total_denom_sec: u32,
) -> Vec<RankedEntitySummary> {
    struct Acc {
        display_name: String,
        entity_type: String,
        is_browser: bool,
        browser_family: Option<String>,
        category: Category,
        category_id: String,
        category_name: String,
        category_color: String,
        brand_color: String,
        duration_ms: i64,
        visits: u32,
        devices: HashSet<String>,
    }

    let mut map: BTreeMap<String, Acc> = BTreeMap::new();
    for sp in spans {
        let entry = map.entry(sp.entity_key.clone()).or_insert_with(|| Acc {
            display_name: sp.display_name.clone(),
            entity_type: sp.entity_type.clone(),
            is_browser: sp.entity_type == "app" && sp.browser_family.is_some(),
            browser_family: sp.browser_family.clone(),
            category: sp.category,
            category_id: sp.category_id.clone(),
            category_name: sp.category_name.clone(),
            category_color: sp.category_color.clone(),
            brand_color: sp.brand_color.clone(),
            duration_ms: 0,
            visits: 0,
            devices: HashSet::new(),
        });
        entry.duration_ms += (sp.end_at - sp.start_at).max(0);
        if sp.is_continued == 0 {
            entry.visits += 1;
        }
        entry.devices.insert(sp.device.clone());
    }

    let mut list: Vec<RankedEntitySummary> = map
        .into_iter()
        .map(|(k, a)| {
            let sec = (a.duration_ms / 1000) as u32;
            let mut devs: Vec<String> = a.devices.into_iter().collect();
            devs.sort();
            RankedEntitySummary {
                rank: 0,
                key: k,
                display_name: a.display_name,
                entity_type: a.entity_type,
                is_browser: a.is_browser,
                browser_family: a.browser_family,
                grouped_site_count: 0,
                grouped_top_sites: Vec::new(),
                category: a.category.as_str().to_string(),
                category_id: a.category_id,
                category_name: a.category_name,
                category_color: a.category_color,
                brand_color: a.brand_color,
                duration_sec: sec,
                share_pct: (sec as f32 / total_denom_sec.max(1) as f32 * 100.0).round(),
                visits: a.visits.max(1),
                devices: devs,
                sparkline_14d: Vec::new(),
            }
        })
        .collect();

    list.sort_by(|a, b| b.duration_sec.cmp(&a.duration_sec));
    for (idx, item) in list.iter_mut().enumerate() {
        item.rank = idx + 1;
    }
    list
}

fn app_grouped_key_for_span(sp: &EffectiveSpan) -> String {
    if sp.entity_type == "website" && sp.device == "windows" {
        if let Some(ref bak) = sp.browser_app_key {
            return bak.clone();
        }
        let bf = sp.browser_family.as_deref().unwrap_or("edge");
        return synthetic_browser_key(bf);
    }
    sp.entity_key.clone()
}

pub(crate) fn aggregate_app_grouped_entities(
    store: &LocalStore,
    spans: &[EffectiveSpan],
    total_denom_sec: u32,
) -> rusqlite::Result<Vec<RankedEntitySummary>> {
    struct Acc {
        display_name: String,
        entity_type: String,
        is_browser: bool,
        browser_family: Option<String>,
        fallback_category: (Category, String, String, String),
        cat_durations: HashMap<String, (Category, String, String, i64)>,
        site_durations: HashMap<String, (String, i64)>,
        brand_color: String,
        duration_ms: i64,
        visits: u32,
        devices: HashSet<String>,
    }

    let names = store.load_app_names()?;
    let apps_meta = store.load_app_categories(&names)?;
    let categories_map = store.load_categories_map()?;

    let mut map: BTreeMap<String, Acc> = BTreeMap::new();
    for sp in spans {
        let is_web_into_browser = sp.entity_type == "website" && sp.device == "windows";
        let gkey = app_grouped_key_for_span(sp);
        let dur_ms = (sp.end_at - sp.start_at).max(0);

        let entry = map.entry(gkey.clone()).or_insert_with(|| {
            if is_web_into_browser {
                let bf = sp.browser_family.as_deref().unwrap_or("edge");
                let ameta = apps_meta.get(&gkey);
                let apreset = app_preset(&gkey);
                let bpreset = browser_family_preset(bf);
                let display_name = names.resolve(&gkey, None, Some(bf));
                let brand_color = ameta
                    .map(|m| m.brand_color.clone())
                    .or_else(|| apreset.as_ref().map(|p| p.brand_color.to_string()))
                    .unwrap_or_else(|| bpreset.brand_color.to_string());
                let raw_cat_id = ameta
                    .map(|m| m.category_id.as_str())
                    .or_else(|| apreset.as_ref().map(|p| p.category_id))
                    .unwrap_or(bpreset.category_id);
                let (cat_id, cat_name, cat_color, _role, cat) =
                    resolve_category_meta(raw_cat_id, &categories_map);
                Acc {
                    display_name,
                    entity_type: "app".to_string(),
                    is_browser: true,
                    browser_family: Some(bf.to_string()),
                    fallback_category: (cat, cat_id, cat_name, cat_color),
                    cat_durations: HashMap::new(),
                    site_durations: HashMap::new(),
                    brand_color,
                    duration_ms: 0,
                    visits: 0,
                    devices: HashSet::new(),
                }
            } else {
                Acc {
                    display_name: sp.display_name.clone(),
                    entity_type: sp.entity_type.clone(),
                    is_browser: sp.entity_type == "app" && sp.browser_family.is_some(),
                    browser_family: sp.browser_family.clone(),
                    fallback_category: (
                        sp.category,
                        sp.category_id.clone(),
                        sp.category_name.clone(),
                        sp.category_color.clone(),
                    ),
                    cat_durations: HashMap::new(),
                    site_durations: HashMap::new(),
                    brand_color: sp.brand_color.clone(),
                    duration_ms: 0,
                    visits: 0,
                    devices: HashSet::new(),
                }
            }
        });

        entry.duration_ms += dur_ms;
        if sp.is_continued == 0 {
            entry.visits += 1;
        }
        entry.devices.insert(sp.device.clone());
        let cat_acc = entry
            .cat_durations
            .entry(sp.category_id.clone())
            .or_insert_with(|| {
                (
                    sp.category,
                    sp.category_name.clone(),
                    sp.category_color.clone(),
                    0,
                )
            });
        cat_acc.3 += dur_ms;

        if is_web_into_browser {
            let site_acc = entry
                .site_durations
                .entry(sp.entity_key.to_ascii_lowercase())
                .or_insert_with(|| (sp.display_name.clone(), 0));
            site_acc.1 += dur_ms;
        }
    }

    let mut list: Vec<RankedEntitySummary> = map
        .into_iter()
        .map(|(k, a)| {
            let sec = (a.duration_ms / 1000) as u32;
            let mut devs: Vec<String> = a.devices.into_iter().collect();
            devs.sort();

            let (cat, cat_id, cat_name, cat_color) = if a.is_browser {
                a.cat_durations
                    .into_iter()
                    .max_by_key(|(_, (_, _, _, ms))| *ms)
                    .map(|(id, (c, name, color, _))| (c, id, name, color))
                    .unwrap_or(a.fallback_category)
            } else {
                a.fallback_category
            };

            let grouped_site_count = a.site_durations.len() as u32;
            let mut site_pairs: Vec<(String, i64)> = a.site_durations.into_values().collect();
            site_pairs.sort_by(|x, y| y.1.cmp(&x.1).then_with(|| x.0.cmp(&y.0)));
            let grouped_top_sites: Vec<String> = site_pairs
                .into_iter()
                .take(3)
                .map(|(name, _)| name)
                .collect();

            RankedEntitySummary {
                rank: 0,
                key: k,
                display_name: a.display_name,
                entity_type: a.entity_type,
                is_browser: a.is_browser,
                browser_family: a.browser_family,
                grouped_site_count,
                grouped_top_sites,
                category: cat.as_str().to_string(),
                category_id: cat_id,
                category_name: cat_name,
                category_color: cat_color,
                brand_color: a.brand_color,
                duration_sec: sec,
                share_pct: (sec as f32 / total_denom_sec.max(1) as f32 * 100.0).round(),
                visits: a.visits.max(1),
                devices: devs,
                sparkline_14d: Vec::new(),
            }
        })
        .collect();

    list.sort_by(|a, b| b.duration_sec.cmp(&a.duration_sec));
    for (idx, item) in list.iter_mut().enumerate() {
        item.rank = idx + 1;
    }
    Ok(list)
}

fn strip_app_suffix(raw_title: &str, app_name: &str) -> String {
    let trimmed = raw_title.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let mut candidates: Vec<&str> = Vec::new();
    if !app_name.is_empty() {
        candidates.push(app_name);
    }
    // Common browser window title suffixes
    candidates.extend([
        "Microsoft Edge",
        "Microsoft\u{200b} Edge",
        "Google Chrome",
        "Mozilla Firefox",
        "Brave",
        "Vivaldi",
        "Opera",
    ]);
    for name in candidates {
        for sep in [" - ", " — ", " – ", " | "] {
            let suffix = format!("{sep}{name}");
            if let Some(stripped) = trimmed.strip_suffix(&suffix) {
                let s = stripped.trim();
                if !s.is_empty() {
                    return s.to_string();
                }
            }
        }
    }
    trimmed.to_string()
}

fn format_page_title(
    raw_title: Option<&str>,
    url: Option<&str>,
    domain: &str,
    browser_name: &str,
) -> String {
    if let Some(t) = raw_title {
        let clean = strip_app_suffix(t, browser_name);
        if !clean.is_empty() {
            return clean;
        }
    }
    if let Some(u) = url {
        if let Ok(parsed) = url::Url::parse(u) {
            let path = parsed.path();
            if !path.is_empty() && path != "/" {
                if let Some(q) = parsed.query() {
                    return format!("{path}?{q}");
                }
                return path.to_string();
            }
        }
    }
    domain.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::timeline_blocks::compute_timeline_day_view;

    #[test]
    fn browser_clipping_and_timeline_day_summary_hold() {
        let store = LocalStore::open_in_memory().unwrap();
        let tz = parse_tz("Asia/Tokyo");
        let date = NaiveDate::from_ymd_opt(2026, 12, 9).unwrap();
        let (day_start, _) = logical_day_bounds(date, tz, 4);

        // 06:00 - 07:00 VS Code (60分 仕事・開発)
        store
            .enqueue_and_cache(
                "0193a000-1111-7000-8000-000000000001",
                "windows",
                None,
                &IngestRecord::AppSession {
                    record_id: "rec-1".to_string(),
                    app_key: "windows:exe:<localappdata>/programs/microsoft vs code/code.exe".to_string(),
                    app_name: Some("Visual Studio Code".to_string()),
                    browser_family: None,
                    window_title: Some("main.rs".to_string()),
                    start_at: day_start + 2 * 3_600_000,
                    end_at: day_start + 3 * 3_600_000,
                    quality: 0,
                    is_continued: 0,
                },
            )
            .unwrap();

        // 07:30 - 08:00 Edge (30分) -> 07:00〜07:30 は30分の空き区間
        store
            .enqueue_and_cache(
                "0193a000-1111-7000-8000-000000000001",
                "windows",
                Some("edge"),
                &IngestRecord::AppSession {
                    record_id: "rec-2".to_string(),
                    app_key: "windows:exe:<pf>/microsoft/edge/application/msedge.exe".to_string(),
                    app_name: Some("Microsoft Edge".to_string()),
                    browser_family: Some("edge".to_string()),
                    window_title: None,
                    start_at: day_start + 3 * 3_600_000 + 1_800_000,
                    end_at: day_start + 4 * 3_600_000,
                    quality: 0,
                    is_continued: 0,
                },
            )
            .unwrap();

        // Browser web_session が 08:30 まで超過しても、OS の Edge 起動区間 (08:00) で厳密クリップされること
        store
            .enqueue_and_cache(
                "0193a000-1111-7000-8000-000000000002",
                "windows",
                Some("edge"),
                &IngestRecord::WebSession {
                    record_id: "rec-3".to_string(),
                    browser_family: Some("edge".to_string()),
                    url: "https://www.youtube.com/watch?v=abc".to_string(),
                    domain: "youtube.com".to_string(),
                    title: Some("Video".to_string()),
                    start_at: day_start + 3 * 3_600_000 + 1_800_000,
                    end_at: day_start + 4 * 3_600_000 + 1_800_000,
                    quality: 0,
                    is_continued: 0,
                },
            )
            .unwrap();

        let vm = compute_timeline_day_view(
            &store,
            date,
            tz,
            4,
            DeviceScope::All,
            DeviceScope::Windows,
            day_start + 10 * 3_600_000,
            None,
        )
        .unwrap();

        // アクティブ時間 = 60分 + 30分 = 90分 (5400秒)
        assert_eq!(vm.active_sec, 5400);
        assert_eq!(vm.summary.total_tracked_sec, 5400);
        assert_eq!(vm.summary.start_label.as_deref(), Some("06:00"));
        assert_eq!(vm.summary.end_label.as_deref(), Some("08:00"));
        assert_eq!(vm.date_subtitle, "2026年12月9日（水）");
        // YouTube は 30分 (1800秒) に厳密クリップ
        let yt = vm
            .summary
            .top_entities
            .iter()
            .find(|e| e.entity_key == "youtube.com")
            .unwrap();
        assert_eq!(yt.duration_sec, 1800);
    }

    #[test]
    fn browser_entity_detail_groups_domains_pages_residual_and_privacy() {
        let store = LocalStore::open_in_memory().unwrap();
        let tz = parse_tz("Asia/Tokyo");
        let date = NaiveDate::from_ymd_opt(2026, 12, 9).unwrap();
        let prev_date = NaiveDate::from_ymd_opt(2026, 12, 8).unwrap();
        let (day_start, _) = logical_day_bounds(date, tz, 4);
        let (prev_start, _) = logical_day_bounds(prev_date, tz, 4);
        let m = |base: i64, mins: i64| base + mins * 60_000;

        let win_src = "0193a000-1111-7000-8000-000000000011";
        let edge_src = "0193a000-1111-7000-8000-000000000012";
        let chrome_src = "0193a000-1111-7000-8000-000000000013";
        let and_src = "0193a000-1111-7000-8000-000000000014";
        let edge_key = "windows:exe:<pf>/microsoft/edge/application/msedge.exe";
        let chrome_key = "windows:exe:<pf>/google/chrome/application/chrome.exe";
        let code_key = "windows:exe:<localappdata>/programs/microsoft vs code/code.exe";

        // 昨日: Edge で zenn.dev を 20分
        store
            .enqueue_and_cache(
                win_src,
                "windows",
                Some("edge"),
                &IngestRecord::AppSession {
                    record_id: "prev-edge".into(),
                    app_key: edge_key.into(),
                    app_name: Some("Microsoft Edge".into()),
                    browser_family: Some("edge".into()),
                    window_title: None,
                    start_at: m(prev_start, 60),
                    end_at: m(prev_start, 80),
                    quality: 0,
                    is_continued: 0,
                },
            )
            .unwrap();
        store
            .enqueue_and_cache(
                edge_src,
                "windows",
                Some("edge"),
                &IngestRecord::WebSession {
                    record_id: "prev-zenn".into(),
                    browser_family: Some("edge".into()),
                    url: "https://zenn.dev/articles/yesterday".into(),
                    domain: "zenn.dev".into(),
                    title: Some("昨日の記事 - Microsoft Edge".into()),
                    start_at: m(prev_start, 60),
                    end_at: m(prev_start, 80),
                    quality: 0,
                    is_continued: 0,
                },
            )
            .unwrap();

        // 今日: Edge 45分 (github 20m + masked 10m + dropped 5m + 残余 10m), Chrome 15分, VS Code 30分, Android Chrome 10分
        store
            .enqueue_and_cache_batch(
                win_src,
                "windows",
                None,
                &[
                    IngestRecord::AppSession {
                        record_id: "today-edge".into(),
                        app_key: edge_key.into(),
                        app_name: Some("Microsoft Edge".into()),
                        browser_family: Some("edge".into()),
                        window_title: None,
                        start_at: m(day_start, 60),
                        end_at: m(day_start, 105),
                        quality: 0,
                        is_continued: 0,
                    },
                    IngestRecord::AppSession {
                        record_id: "today-chrome".into(),
                        app_key: chrome_key.into(),
                        app_name: Some("Google Chrome".into()),
                        browser_family: Some("chrome".into()),
                        window_title: None,
                        start_at: m(day_start, 120),
                        end_at: m(day_start, 135),
                        quality: 0,
                        is_continued: 0,
                    },
                    IngestRecord::AppSession {
                        record_id: "today-code-1".into(),
                        app_key: code_key.into(),
                        app_name: Some("Visual Studio Code".into()),
                        browser_family: None,
                        window_title: Some("analytics.rs - Visual Studio Code".into()),
                        start_at: m(day_start, 140),
                        end_at: m(day_start, 160),
                        quality: 0,
                        is_continued: 0,
                    },
                    IngestRecord::AppSession {
                        record_id: "today-code-2".into(),
                        app_key: code_key.into(),
                        app_name: Some("Visual Studio Code".into()),
                        browser_family: None,
                        window_title: Some("DetailInspector.tsx - Visual Studio Code".into()),
                        start_at: m(day_start, 160),
                        end_at: m(day_start, 170),
                        quality: 0,
                        is_continued: 0,
                    },
                ],
            )
            .unwrap();

        store
            .enqueue_and_cache_batch(
                edge_src,
                "windows",
                Some("edge"),
                &[
                    IngestRecord::WebSession {
                        record_id: "ws-gh-1".into(),
                        browser_family: Some("edge".into()),
                        url: "https://github.com/org/repo/issues".into(),
                        domain: "github.com".into(),
                        title: Some("Issues · org/repo - Microsoft Edge".into()),
                        start_at: m(day_start, 60),
                        end_at: m(day_start, 72),
                        quality: 0,
                        is_continued: 0,
                    },
                    IngestRecord::WebSession {
                        record_id: "ws-gh-2".into(),
                        browser_family: Some("edge".into()),
                        url: "https://github.com/org/repo/pulls".into(),
                        domain: "github.com".into(),
                        title: Some("Pull requests · org/repo".into()),
                        start_at: m(day_start, 72),
                        end_at: m(day_start, 80),
                        quality: 0,
                        is_continued: 0,
                    },
                    IngestRecord::WebSession {
                        record_id: "ws-masked".into(),
                        browser_family: Some("edge".into()),
                        url: "https://masked.example/secret-path".into(),
                        domain: "masked.example".into(),
                        title: Some("秘密ページタイトル".into()),
                        start_at: m(day_start, 80),
                        end_at: m(day_start, 90),
                        quality: 0,
                        is_continued: 0,
                    },
                    IngestRecord::WebSession {
                        record_id: "ws-drop".into(),
                        browser_family: Some("edge".into()),
                        url: "https://vault.bitwarden.com/private".into(),
                        domain: "vault.bitwarden.com".into(),
                        title: Some("完全に非表示".into()),
                        start_at: m(day_start, 90),
                        end_at: m(day_start, 95),
                        quality: 0,
                        is_continued: 0,
                    },
                    // 95..105 の 10分間は web_session なし -> 未識別・ブラウザ内部（残余時間）
                ],
            )
            .unwrap();

        store
            .enqueue_and_cache(
                chrome_src,
                "windows",
                Some("chrome"),
                &IngestRecord::WebSession {
                    record_id: "ws-chrome-yt".into(),
                    browser_family: Some("chrome".into()),
                    url: "https://www.youtube.com/watch?v=xyz".into(),
                    domain: "youtube.com".into(),
                    title: Some("Chrome Video - Google Chrome".into()),
                    start_at: m(day_start, 120),
                    end_at: m(day_start, 135),
                    quality: 0,
                    is_continued: 0,
                },
            )
            .unwrap();

        store
            .enqueue_and_cache(
                and_src,
                "android",
                None,
                &IngestRecord::AppSession {
                    record_id: "and-chrome".into(),
                    app_key: "android:com.android.chrome".into(),
                    app_name: Some("Google Chrome".into()),
                    browser_family: Some("chrome".into()),
                    window_title: None,
                    start_at: m(day_start, 180),
                    end_at: m(day_start, 190),
                    quality: 0,
                    is_continued: 0,
                },
            )
            .unwrap();

        // 1. アプリ単位（ブラウザ統合）ランキング検証
        let apps_vm = compute_apps_sites_view(&store, date, "today", tz, 4, DeviceScope::All).unwrap();
        let edge_row = apps_vm
            .app_grouped_items
            .iter()
            .find(|i| i.key == edge_key)
            .expect("Edge should be aggregated into a single browser row");
        assert!(edge_row.is_browser);
        assert_eq!(edge_row.browser_family.as_deref(), Some("edge"));
        // ハード除外 (vault.bitwarden.com) の 5分は除外され、詳細ビューと同じ 40分 (2400秒) に一致すること
        assert_eq!(edge_row.duration_sec, 40 * 60);
        assert_eq!(edge_row.grouped_site_count, 2);
        assert_eq!(edge_row.grouped_top_sites[0], "GitHub");
        assert!(!edge_row.grouped_top_sites.iter().any(|s| s.contains("bitwarden")));

        // 2. Edge 詳細（期間 = "today"）: ドメイン順・未識別末尾・サフィックス除去・ハード除外・Chrome非混入
        let edge_today = compute_entity_detail_for_period(
            &store,
            edge_key,
            date,
            "today",
            tz,
            4,
            DeviceScope::All,
        )
        .unwrap()
        .unwrap();
        assert!(edge_today.is_browser);
        assert_eq!(edge_today.browser_family.as_deref(), Some("edge"));
        assert_eq!(edge_today.breakdown_period, "today");
        assert_eq!(edge_today.today_sec, 40 * 60);
        assert_eq!(edge_today.breakdown_total_sec, 40 * 60);
        assert_eq!(edge_today.site_groups.len(), 3);
        assert_eq!(edge_today.site_groups[0].domain.as_deref(), Some("github.com"));
        assert_eq!(edge_today.site_groups[0].duration_sec, 20 * 60);
        assert_eq!(edge_today.site_groups[0].pages.len(), 2);
        assert_eq!(edge_today.site_groups[0].pages[0].title, "Issues · org/repo");
        assert_eq!(edge_today.site_groups[0].pages[0].duration_sec, 12 * 60);
        assert_eq!(edge_today.site_groups[0].pages[1].duration_sec, 8 * 60);

        // E2EE 対応により全一般サイトのページタイトル・URLが保持される
        assert_eq!(edge_today.site_groups[1].domain.as_deref(), Some("masked.example"));
        assert_eq!(edge_today.site_groups[1].pages.len(), 1);

        // 未識別・ブラウザ内部: 必ず末尾
        assert_eq!(edge_today.site_groups[2].domain, None);
        assert_eq!(edge_today.site_groups[2].duration_sec, 10 * 60);

        // Chrome の youtube.com とハード除外された vault.bitwarden.com は含まれない
        let json = serde_json::to_string(&edge_today).unwrap();
        assert!(!json.contains("youtube.com"));
        assert!(!json.contains("bitwarden.com"));

        // 3. 期間 = "all" にすると昨日の zenn.dev も含まれる
        let edge_all = compute_entity_detail_for_period(
            &store,
            edge_key,
            date,
            "all",
            tz,
            4,
            DeviceScope::All,
        )
        .unwrap()
        .unwrap();
        assert!(edge_all
            .site_groups
            .iter()
            .any(|g| g.domain.as_deref() == Some("zenn.dev") && g.duration_sec == 20 * 60));

        // 4. Android Chrome には Windows Chrome の youtube.com が混ざらない
        let and_chrome = compute_entity_detail_for_period(
            &store,
            "android:com.android.chrome",
            date,
            "today",
            tz,
            4,
            DeviceScope::All,
        )
        .unwrap()
        .unwrap();
        assert!(and_chrome.is_browser);
        assert!(and_chrome.site_groups.is_empty());
        assert_eq!(and_chrome.today_sec, 10 * 60);

        // 5. 通常アプリ（VS Code）は window_titles にサフィックス除去済み集計が入る
        let code_det = compute_entity_detail_for_period(
            &store,
            code_key,
            date,
            "today",
            tz,
            4,
            DeviceScope::All,
        )
        .unwrap()
        .unwrap();
        assert!(!code_det.is_browser);
        assert_eq!(code_det.window_titles.len(), 2);
        assert_eq!(code_det.window_titles[0].title, "analytics.rs");
        assert_eq!(code_det.window_titles[0].duration_sec, 20 * 60);
        assert_eq!(code_det.window_titles[1].title, "DetailInspector.tsx");

        // 6. 個別サイト（github.com）は page_usages にページ別滞在時間が入る
        let gh_det = compute_entity_detail_for_period(
            &store,
            "github.com",
            date,
            "today",
            tz,
            4,
            DeviceScope::All,
        )
        .unwrap()
        .unwrap();
        assert_eq!(gh_det.page_usages.len(), 2);
        assert_eq!(gh_det.page_usages[0].title, "Issues · org/repo");
    }
}
