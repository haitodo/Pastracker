use std::collections::{BTreeMap, HashMap, HashSet};

use chrono::{Datelike, Duration, NaiveDate};
use chrono_tz::Tz;

use crate::analytics::{
    build_effective_spans_from_rows, format_date_subtitle_ja, format_hhmm,
    format_month_day_ja, gap_label, history_visits, inactive_state_label, logical_date_for_utc,
    logical_day_bounds, merge_live_web_sessions, subtract_interval_set, timeline_device_matches,
    total_duration_ms, union_intervals, weekday_ja, EffectiveSpan,
};
use crate::db::LocalStore;
use crate::models::*;
use crate::presets::{detect_browser_family, deterministic_brand_color, domain_preset};

const BLOCK_MERGE_GAP_MS: i64 = 3 * 60 * 1000;
const BLOCK_SOFT_MAX_MS: i64 = 180 * 60 * 1000;
const MICRO_DETOUR_MAX_MS: i64 = 90 * 1000;
const MULTI_DETOUR_MAX_MS: i64 = 150 * 1000;
const MULTI_DETOUR_MAX_SPANS: usize = 4;
const FLASH_ABSORB_MAX_MS: i64 = 45 * 1000;
const FLASH_ABSORB_GAP_MS: i64 = 15 * 1000;
const FLASH_HOST_MIN_MS: i64 = 180 * 1000;
const MIN_IDLE_BLOCK_MS: i64 = 3 * 60 * 1000;
const STEP_MERGE_GAP_MS: i64 = 60 * 1000;

#[derive(Debug, Clone)]
struct SanitizedSpan {
    start_at: i64,
    end_at: i64,
    entity_key: String,
    display_name: String,
    entity_type: String,
    browser_family: Option<String>,
    category_id: String,
    category_name: String,
    category_color: String,
    brand_color: String,
    device: String,
    detail_title: Option<String>,
    url: Option<String>,
    is_current: bool,
}

#[derive(Debug, Clone)]
struct RawBlockAcc {
    start_at: i64,
    end_at: i64,
    category_id: String,
    category_name: String,
    category_color: String,
    spans: Vec<SanitizedSpan>,
    is_current: bool,
}

/// Build the synthesized Timeline view for a single logical day:
/// visual activity blocks, idle/gap blocks, category breakdown, and top apps/sites.
#[allow(clippy::too_many_arguments)]
pub fn compute_timeline_day_view(
    store: &LocalStore,
    logical_date: NaiveDate,
    tz: Tz,
    day_cutoff_hour: u8,
    scope: DeviceScope,
    local_device: DeviceScope,
    now_ms: i64,
    live: Option<ActivityTimelineLive>,
) -> rusqlite::Result<TimelineDayViewModel> {
    let (start_at, end_at) = logical_day_bounds(logical_date, tz, day_cutoff_hour);
    let observed_end = end_at.min(now_ms);
    let logical_date_str = logical_date.format("%Y-%m-%d").to_string();
    let today_logical = logical_date_for_utc(now_ms, tz, day_cutoff_hour);
    let is_today = logical_date == today_logical;
    let categories = store.list_categories()?;
    let pause_state = store.get_pause_state()?;

    if observed_end <= start_at {
        return Ok(TimelineDayViewModel {
            logical_date: logical_date_str,
            date_subtitle: format_date_subtitle_ja(logical_date),
            time_zone: tz.name().to_string(),
            day_cutoff_hour,
            start_at,
            end_at,
            as_of_ms: now_ms,
            is_today,
            active_sec: 0,
            windows_sec: 0,
            android_sec: 0,
            pause_state,
            categories,
            blocks: Vec::new(),
            summary: empty_day_summary(),
        });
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

    let active_pause = pause_state
        .pause_started_at
        .filter(|_| pause_state.is_paused)
        .map(|since| (since, pause_state.pause_until.unwrap_or(now_ms)));

    let mut pauses: HashMap<String, Vec<(i64, i64)>> = HashMap::new();
    for gap in gaps.iter().filter(|g| g.reason == "user_paused") {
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
    let mut live_browser_family: Option<String> = None;
    let mut live_states = HashSet::new();
    if let Some(live) = live {
        merge_live_web_sessions(&mut web_rows, store, start_at, observed_end, observed_end)?;
        if let Some(open) = live.foreground.filter(|open| {
            !app_rows.iter().any(|row| {
                row.source_id == open.source_id
                    && row.start_at == open.start_at
                    && row.end_at >= open.end_at
            })
        }) {
            app_rows.retain(|row| !(row.source_id == open.source_id && row.start_at == open.start_at));
            devices.insert(open.source_id.clone(), open.os.clone());
            live_browser_family = open
                .browser_family
                .clone()
                .or_else(|| detect_browser_family(&open.app_key).map(str::to_string));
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
    let effective_spans = build_effective_spans_from_rows(
        store,
        start_at,
        observed_end,
        scope,
        &app_rows,
        &web_rows,
        &state_rows,
        Some(&devices),
    )?;

    let mut sanitized_spans: Vec<SanitizedSpan> = Vec::new();
    let mut win_intervals = Vec::new();
    let mut and_intervals = Vec::new();

    for span in effective_spans {
        let (detail_title, url) = sanitize_span_detail(&privacy, &span);
        if detail_title.is_none() && url.is_none() && is_dropped_by_privacy(&privacy, &span) {
            continue;
        }
        let unpaused = subtract_interval_set(
            &[(span.start_at, span.end_at)],
            pause_bounds(Some(&span.device)),
        );
        for (s, e) in unpaused {
            if e <= s {
                continue;
            }
            if span.device == "android" {
                and_intervals.push((s, e));
            } else {
                win_intervals.push((s, e));
            }
            let is_current = day_is_current
                && !pause_state.is_paused
                && live_app.as_ref().is_some_and(|(sid, id, live_end)| {
                    e == *live_end
                        && ((span.source_id == *sid && span.record_id == *id)
                            || (span.entity_type == "website"
                                && span.browser_family.as_deref()
                                    == live_browser_family.as_deref()))
                });
            sanitized_spans.push(SanitizedSpan {
                start_at: s,
                end_at: e,
                entity_key: span.entity_key.clone(),
                display_name: span.display_name.clone(),
                entity_type: span.entity_type.clone(),
                browser_family: span.browser_family.clone(),
                category_id: span.category_id.clone(),
                category_name: span.category_name.clone(),
                category_color: span.category_color.clone(),
                brand_color: span.brand_color.clone(),
                device: span.device.clone(),
                detail_title: detail_title.clone(),
                url: url.clone(),
                is_current,
            });
        }
    }

    let win_union = union_intervals(win_intervals);
    let and_union = union_intervals(and_intervals);
    let all_active_union = union_intervals([win_union.as_slice(), and_union.as_slice()].concat());
    let windows_sec = (total_duration_ms(&win_union) / 1000) as u32;
    let android_sec = (total_duration_ms(&and_union) / 1000) as u32;
    let active_sec = (total_duration_ms(&all_active_union) / 1000) as u32;

    // Load deduplicated, sanitized visits for block attachment
    let domains_meta = store.load_domains_meta_map()?;
    let mut day_visits: Vec<WebVisitItemView> = Vec::new();
    let visit_groups = history_visits(
        store,
        start_at,
        observed_end,
        None,
        None,
        None,
        tz,
        day_cutoff_hour,
        2000,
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
                .any(|&(ps, pe)| (ps..pe).contains(&visit.visited_at))
        {
            continue;
        }
        let rec = privacy.sanitize_web(&visit.url, visit.title.as_deref());
        let (Some(domain), Some(url)) = (rec.domain, rec.url) else {
            continue;
        };
        let color = domains_meta
            .get(&domain)
            .map(|m| m.brand_color.clone())
            .or_else(|| domain_preset(&domain).map(|p| p.brand_color.to_string()))
            .unwrap_or_else(|| deterministic_brand_color(&domain));
        day_visits.push(WebVisitItemView {
            record_id: visit.record_id,
            logical_date: logical_date_str.clone(),
            visited_at: visit.visited_at,
            time_label: format_hhmm(visit.visited_at, tz),
            url,
            domain,
            title: rec.title,
            origin_kind: visit.origin_kind,
            active_sec: 0,
            brand_color: color,
        });
    }
    day_visits.sort_by_key(|v| v.visited_at);

    // Synthesize coherent Activity Blocks
    let mut blocks = synthesize_activity_blocks(
        &sanitized_spans,
        &day_visits,
        &logical_date_str,
        tz,
    );

    // Add Idle / Gap blocks only where no Activity block already covers the interval
    let activity_intervals: Vec<(i64, i64)> = blocks
        .iter()
        .map(|b| (b.start_at, b.end_at))
        .collect();

    let mut idle_intervals: Vec<(i64, i64, String, Option<String>, bool)> = Vec::new();
    for state in state_rows {
        let Some(label) = inactive_state_label(&state) else {
            continue;
        };
        let is_live = live_states.contains(&state.record_id);
        let device = devices
            .get(&state.source_id)
            .map(String::as_str)
            .or_else(|| if is_live { local_os } else { None });
        if !timeline_device_matches(scope, device) {
            continue;
        }
        let s = state.start_at.max(start_at);
        let e = state.end_at.min(observed_end);
        if e <= s {
            continue;
        }
        let unpaused = subtract_interval_set(&[(s, e)], pause_bounds(device));
        let non_overlapping = subtract_interval_set(&unpaused, &activity_intervals);
        for (ps, pe) in non_overlapping {
            if pe - ps >= MIN_IDLE_BLOCK_MS {
                idle_intervals.push((
                    ps,
                    pe,
                    label.to_string(),
                    device.map(str::to_string),
                    day_is_current && is_live && pe == e && !pause_state.is_paused,
                ));
            }
        }
    }

    // Coalesce adjacent idle intervals
    idle_intervals.sort_by_key(|t| (t.0, t.1));
    let mut merged_idle: Vec<(i64, i64, String, Vec<String>, bool)> = Vec::new();
    for (s, e, label, dev, is_cur) in idle_intervals {
        if let Some(last) = merged_idle.last_mut() {
            if s <= last.1 + 60_000 {
                last.1 = last.1.max(e);
                last.4 = last.4 || is_cur;
                if let Some(d) = dev {
                    if !last.3.contains(&d) {
                        last.3.push(d);
                    }
                }
                continue;
            }
        }
        merged_idle.push((s, e, label, dev.into_iter().collect(), is_cur));
    }

    for (s, e, label, devs, is_cur) in merged_idle {
        let dur_sec = ((e - s) / 1000).max(1) as u32;
        let block_key = format!("idle:{logical_date_str}:{s}:{e}");
        blocks.push(TimelineBlock {
            id: block_key.clone(),
            block_key,
            logical_date: logical_date_str.clone(),
            kind: TimelineBlockKind::Idle,
            start_at: s,
            end_at: e,
            duration_sec: dur_sec,
            start_label: format_hhmm(s, tz),
            end_label: format_hhmm(e, tz),
            category_id: "idle".to_string(),
            category_name: "離席・休憩".to_string(),
            category_color: "#94A3B8".to_string(),
            title: label.clone(),
            primary_entity_key: None,
            primary_entity_name: label,
            primary_brand_color: "#94A3B8".to_string(),
            secondary_entity_name: None,
            devices: devs,
            is_current: is_cur,
            switch_count: 0,
            items: Vec::new(),
            visits: Vec::new(),
            steps: Vec::new(),
        });
    }

    // Add Gap blocks (user pause / shutdown / sleep gap)
    for gap in gaps {
        let device = devices.get(&gap.source_id).map(String::as_str);
        if !timeline_device_matches(scope, device) {
            continue;
        }
        let s = gap.start_at.max(start_at);
        let e = gap.end_at.min(observed_end);
        if e - s < 60_000 {
            continue;
        }
        let label = gap_label(&gap.reason).to_string();
        let block_key = format!("gap:{}:{}:{}", logical_date_str, s, e);
        blocks.push(TimelineBlock {
            id: block_key.clone(),
            block_key,
            logical_date: logical_date_str.clone(),
            kind: TimelineBlockKind::Gap,
            start_at: s,
            end_at: e,
            duration_sec: ((e - s) / 1000).max(1) as u32,
            start_label: format_hhmm(s, tz),
            end_label: format_hhmm(e, tz),
            category_id: "idle".to_string(),
            category_name: "記録中断".to_string(),
            category_color: "#94A3B8".to_string(),
            title: label.clone(),
            primary_entity_key: None,
            primary_entity_name: label,
            primary_brand_color: "#94A3B8".to_string(),
            secondary_entity_name: None,
            devices: device.map(str::to_string).into_iter().collect(),
            is_current: false,
            switch_count: 0,
            items: Vec::new(),
            visits: Vec::new(),
            steps: Vec::new(),
        });
    }

    if let Some((paused_since, paused_until)) = active_pause {
        let s = paused_since.max(start_at);
        let e = paused_until.min(observed_end);
        if e > s && timeline_device_matches(scope, local_os) {
            let label = gap_label("user_paused").to_string();
            let block_key = format!("pause:{logical_date_str}:{s}");
            blocks.push(TimelineBlock {
                id: block_key.clone(),
                block_key,
                logical_date: logical_date_str.clone(),
                kind: TimelineBlockKind::Gap,
                start_at: s,
                end_at: e,
                duration_sec: ((e - s) / 1000).max(1) as u32,
                start_label: format_hhmm(s, tz),
                end_label: format_hhmm(e, tz),
                category_id: "idle".to_string(),
                category_name: "記録中断".to_string(),
                category_color: "#D97706".to_string(),
                title: label.clone(),
                primary_entity_key: None,
                primary_entity_name: label,
                primary_brand_color: "#D97706".to_string(),
                secondary_entity_name: None,
                devices: local_os.map(str::to_string).into_iter().collect(),
                is_current: day_is_current && e == now_ms,
                switch_count: 0,
                items: Vec::new(),
                visits: Vec::new(),
                steps: Vec::new(),
            });
        }
    }

    blocks.sort_by_key(|b| (b.start_at, b.end_at));

    let summary = build_day_summary(&blocks, &sanitized_spans, &categories);

    Ok(TimelineDayViewModel {
        logical_date: logical_date_str,
        date_subtitle: format_date_subtitle_ja(logical_date),
        time_zone: tz.name().to_string(),
        day_cutoff_hour,
        start_at,
        end_at,
        as_of_ms: now_ms,
        is_today,
        active_sec,
        windows_sec,
        android_sec,
        pause_state,
        categories,
        blocks,
        summary,
    })
}

/// Build the 7-day Monday..Sunday Week Timeline Grid view model.
#[allow(clippy::too_many_arguments)]
pub fn compute_week_timeline_view(
    store: &LocalStore,
    anchor_date: NaiveDate,
    tz: Tz,
    day_cutoff_hour: u8,
    scope: DeviceScope,
    local_device: DeviceScope,
    now_ms: i64,
    live: Option<ActivityTimelineLive>,
) -> rusqlite::Result<WeekTimelineViewModel> {
    let offset = anchor_date.weekday().num_days_from_monday() as i64;
    let mon = anchor_date - Duration::days(offset);
    let sun = mon + Duration::days(6);
    let today_logical = logical_date_for_utc(now_ms, tz, day_cutoff_hour);
    let categories = store.list_categories()?;

    let mut days = Vec::with_capacity(7);
    let mut week_total_sec = 0u32;

    for i in 0..7i64 {
        let d = mon + Duration::days(i);
        let is_today = d == today_logical;
        let day_live = if is_today { live.clone() } else { None };
        let day_vm = compute_timeline_day_view(
            store,
            d,
            tz,
            day_cutoff_hour,
            scope,
            local_device,
            now_ms,
            day_live,
        )?;
        week_total_sec += day_vm.active_sec;
        days.push(WeekTimelineDayColumn {
            logical_date: day_vm.logical_date,
            day_short: weekday_ja(d.weekday()).to_string(),
            day_number: d.day(),
            is_today,
            start_at: day_vm.start_at,
            end_at: day_vm.end_at,
            active_sec: day_vm.active_sec,
            blocks: day_vm.blocks,
        });
    }

    Ok(WeekTimelineViewModel {
        week_range_label: format!("{} 〜 {}", format_month_day_ja(mon), format_month_day_ja(sun)),
        week_start_date: mon.format("%Y-%m-%d").to_string(),
        week_end_date: sun.format("%Y-%m-%d").to_string(),
        time_zone: tz.name().to_string(),
        day_cutoff_hour,
        as_of_ms: now_ms,
        week_total_sec,
        categories,
        days,
    })
}

// ---------- Internal Synthesis Helpers ----------

fn is_dropped_by_privacy(privacy: &crate::privacy::PrivacyEngine, span: &EffectiveSpan) -> bool {
    if let Some(url) = &span.url {
        privacy.sanitize_web(url, span.detail_title.as_deref()).dropped
    } else {
        privacy
            .sanitize_app(
                &span.device,
                &span.entity_key,
                span.detail_title.as_deref(),
                detect_browser_family(&span.entity_key).is_some(),
            )
            .dropped
    }
}

fn sanitize_span_detail(
    privacy: &crate::privacy::PrivacyEngine,
    span: &EffectiveSpan,
) -> (Option<String>, Option<String>) {
    if let Some(url) = &span.url {
        let res = privacy.sanitize_web(url, span.detail_title.as_deref());
        (res.title, res.url)
    } else {
        let res = privacy.sanitize_app(
            &span.device,
            &span.entity_key,
            span.detail_title.as_deref(),
            detect_browser_family(&span.entity_key).is_some(),
        );
        (res.window_title, None)
    }
}

fn synthesize_activity_blocks(
    spans: &[SanitizedSpan],
    visits: &[WebVisitItemView],
    logical_date: &str,
    tz: Tz,
) -> Vec<TimelineBlock> {
    if spans.is_empty() {
        return Vec::new();
    }

    let mut ordered = spans.to_vec();
    ordered.sort_by_key(|s| (s.start_at, s.end_at));

    let mut accs: Vec<RawBlockAcc> = Vec::new();
    let mut i = 0usize;

    while i < ordered.len() {
        let cur = ordered[i].clone();

        if let Some(last) = accs.last_mut() {
            let gap = cur.start_at - last.end_at;
            let same_cat = cur.category_id == last.category_id;
            let overlaps = cur.start_at < last.end_at;
            let projected_len = cur.end_at.max(last.end_at) - last.start_at;

            // Case 1: Simultaneous cross-device overlap -> fold into current block if shorter or same category
            if overlaps && (same_cat || (cur.end_at - cur.start_at) <= MICRO_DETOUR_MAX_MS) {
                last.end_at = last.end_at.max(cur.end_at);
                last.is_current = last.is_current || cur.is_current;
                last.spans.push(cur);
                i += 1;
                continue;
            }

            // Case 2: Same category within merge gap & soft max duration
            if same_cat && gap <= BLOCK_MERGE_GAP_MS && projected_len <= BLOCK_SOFT_MAX_MS {
                last.end_at = last.end_at.max(cur.end_at);
                last.is_current = last.is_current || cur.is_current;
                last.spans.push(cur);
                i += 1;
                continue;
            }

            // Case 3: Brief single- or multi-span detour (<= 150s across up to 4 spans)
            // sandwiched inside an enclosing same-category block
            if !same_cat
                && gap <= BLOCK_MERGE_GAP_MS
                && (cur.end_at - cur.start_at) <= MULTI_DETOUR_MAX_MS
                && projected_len <= BLOCK_SOFT_MAX_MS
            {
                let mut detour_end = cur.end_at;
                let mut absorb_until: Option<usize> = None;
                let max_j = (i + MULTI_DETOUR_MAX_SPANS).min(ordered.len());
                for j in i..max_j {
                    let cand = &ordered[j];
                    if j > i && (cand.start_at - detour_end) > BLOCK_MERGE_GAP_MS {
                        break;
                    }
                    detour_end = detour_end.max(cand.end_at);
                    if detour_end - cur.start_at > MULTI_DETOUR_MAX_MS {
                        break;
                    }
                    if let Some(after) = ordered.get(j + 1) {
                        if after.category_id == last.category_id
                            && (after.start_at - detour_end) <= BLOCK_MERGE_GAP_MS
                            && (after.end_at.max(last.end_at) - last.start_at) <= BLOCK_SOFT_MAX_MS
                        {
                            absorb_until = Some(j);
                            break;
                        }
                    }
                }
                if let Some(end_idx) = absorb_until {
                    for span in ordered.iter().take(end_idx + 1).skip(i) {
                        last.end_at = last.end_at.max(span.end_at);
                        last.is_current = last.is_current || span.is_current;
                        last.spans.push(span.clone());
                    }
                    i = end_idx + 1;
                    continue;
                }
            }

            // Case 4: Ultra-brief Alt-Tab flash (< 45s) immediately trailing a longer block
            if !same_cat
                && gap <= FLASH_ABSORB_GAP_MS
                && (cur.end_at - cur.start_at) < FLASH_ABSORB_MAX_MS
                && (last.end_at - last.start_at) >= FLASH_HOST_MIN_MS
                && projected_len <= BLOCK_SOFT_MAX_MS
            {
                last.end_at = last.end_at.max(cur.end_at);
                last.is_current = last.is_current || cur.is_current;
                last.spans.push(cur);
                i += 1;
                continue;
            }
        }

        accs.push(RawBlockAcc {
            start_at: cur.start_at,
            end_at: cur.end_at,
            category_id: cur.category_id.clone(),
            category_name: cur.category_name.clone(),
            category_color: cur.category_color.clone(),
            is_current: cur.is_current,
            spans: vec![cur],
        });
        i += 1;
    }

    // Fold ultra-brief leading flashes (< 45s) into an immediately following longer block (>= 3m)
    let mut folded: Vec<RawBlockAcc> = Vec::with_capacity(accs.len());
    let mut idx = 0usize;
    while idx < accs.len() {
        if idx + 1 < accs.len() {
            let cur_dur = accs[idx].end_at - accs[idx].start_at;
            let next_dur = accs[idx + 1].end_at - accs[idx + 1].start_at;
            let gap = accs[idx + 1].start_at - accs[idx].end_at;
            let combined_len = accs[idx + 1].end_at.max(accs[idx].end_at) - accs[idx].start_at;
            if cur_dur < FLASH_ABSORB_MAX_MS
                && next_dur >= FLASH_HOST_MIN_MS
                && gap <= FLASH_ABSORB_GAP_MS
                && combined_len <= BLOCK_SOFT_MAX_MS
            {
                let mut host = accs[idx + 1].clone();
                let mut combined_spans = accs[idx].spans.clone();
                combined_spans.extend(host.spans);
                combined_spans.sort_by_key(|s| (s.start_at, s.end_at));
                host.start_at = accs[idx].start_at.min(host.start_at);
                host.end_at = accs[idx].end_at.max(host.end_at);
                host.is_current = accs[idx].is_current || host.is_current;
                host.spans = combined_spans;
                accs[idx + 1] = host;
                idx += 1;
                continue;
            }
        }
        folded.push(accs[idx].clone());
        idx += 1;
    }
    accs = folded;

    // Resolve any remaining boundary overlaps between consecutive blocks (trim earlier end)
    for idx in 1..accs.len() {
        let prev_end = accs[idx - 1].end_at;
        let cur_start = accs[idx].start_at;
        if cur_start < prev_end {
            accs[idx].start_at = prev_end;
        }
    }
    accs.retain(|a| a.end_at > a.start_at);

    accs.into_iter()
        .map(|acc| finalize_activity_block(acc, visits, logical_date, tz))
        .collect()
}

fn finalize_activity_block(
    acc: RawBlockAcc,
    visits: &[WebVisitItemView],
    logical_date: &str,
    tz: Tz,
) -> TimelineBlock {
    let block_key = format!("block:{logical_date}:{}:{}", acc.start_at, acc.end_at);

    let category_id = acc.category_id.clone();
    let category_name = acc.category_name.clone();
    let category_color = acc.category_color.clone();

    let items = aggregate_block_items(&acc.spans);
    let steps = build_block_steps(&acc.spans, tz);

    let mut dev_set: HashSet<String> = HashSet::new();
    let mut switch_count = 0u32;
    let mut prev_entity: Option<&str> = None;
    for sp in &acc.spans {
        dev_set.insert(sp.device.clone());
        if let Some(prev) = prev_entity {
            if prev != sp.entity_key {
                switch_count += 1;
            }
        }
        prev_entity = Some(&sp.entity_key);
    }
    let mut devices: Vec<String> = dev_set.into_iter().collect();
    devices.sort();

    let primary = items.first();
    let secondary = items
        .get(1)
        .filter(|it| it.share_pct >= 18.0 && Some(&it.display_name) != primary.map(|p| &p.display_name));

    let primary_entity_key = primary.map(|p| p.entity_key.clone());
    let primary_entity_name = primary
        .map(|p| p.display_name.clone())
        .unwrap_or_else(|| category_name.clone());
    let primary_brand_color = primary
        .map(|p| p.brand_color.clone())
        .unwrap_or_else(|| category_color.clone());
    let secondary_entity_name = secondary.map(|s| s.display_name.clone());

    let title = build_auto_block_title(primary, secondary, &category_name);

    let block_visits: Vec<WebVisitItemView> = visits
        .iter()
        .filter(|v| v.visited_at >= acc.start_at && v.visited_at <= acc.end_at)
        .take(80)
        .cloned()
        .collect();

    let dur_sec = ((acc.end_at - acc.start_at) / 1000).max(1) as u32;

    TimelineBlock {
        id: block_key.clone(),
        block_key,
        logical_date: logical_date.to_string(),
        kind: TimelineBlockKind::Activity,
        start_at: acc.start_at,
        end_at: acc.end_at,
        duration_sec: dur_sec,
        start_label: format_hhmm(acc.start_at, tz),
        end_label: format_hhmm(acc.end_at, tz),
        category_id,
        category_name,
        category_color,
        title,
        primary_entity_key,
        primary_entity_name,
        primary_brand_color,
        secondary_entity_name,
        devices,
        is_current: acc.is_current,
        switch_count,
        items,
        visits: block_visits,
        steps,
    }
}

fn aggregate_block_items(spans: &[SanitizedSpan]) -> Vec<TimelineBlockEntityItem> {
    struct ItemAcc {
        display_name: String,
        entity_type: String,
        browser_family: Option<String>,
        category_id: String,
        category_name: String,
        category_color: String,
        brand_color: String,
        duration_ms: i64,
        session_count: u32,
        best_title: Option<(i64, String)>,
        best_url: Option<String>,
        devices: HashSet<String>,
    }

    let mut map: BTreeMap<String, ItemAcc> = BTreeMap::new();
    let mut total_ms = 0i64;
    let mut prev_entity_key: Option<&str> = None;
    let mut prev_end_at: i64 = 0;

    for sp in spans {
        let dur = (sp.end_at - sp.start_at).max(0);
        total_ms += dur;
        let is_new_session = prev_entity_key != Some(sp.entity_key.as_str())
            || (sp.start_at - prev_end_at) > STEP_MERGE_GAP_MS;

        let entry = map.entry(sp.entity_key.clone()).or_insert_with(|| ItemAcc {
            display_name: sp.display_name.clone(),
            entity_type: sp.entity_type.clone(),
            browser_family: sp.browser_family.clone(),
            category_id: sp.category_id.clone(),
            category_name: sp.category_name.clone(),
            category_color: sp.category_color.clone(),
            brand_color: sp.brand_color.clone(),
            duration_ms: 0,
            session_count: 0,
            best_title: None,
            best_url: None,
            devices: HashSet::new(),
        });
        entry.duration_ms += dur;
        if is_new_session || entry.session_count == 0 {
            entry.session_count += 1;
        }
        entry.devices.insert(sp.device.clone());
        if entry.browser_family.is_none() {
            entry.browser_family = sp.browser_family.clone();
        }
        if let Some(t) = sp.detail_title.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            if entry.best_title.as_ref().is_none_or(|(d, _)| dur > *d) {
                entry.best_title = Some((dur, t.to_string()));
            }
        }
        if entry.best_url.is_none() {
            entry.best_url = sp.url.clone();
        }
        prev_entity_key = Some(&sp.entity_key);
        prev_end_at = prev_end_at.max(sp.end_at);
    }

    let denom = total_ms.max(1) as f32;
    let mut list: Vec<TimelineBlockEntityItem> = map
        .into_iter()
        .map(|(k, a)| {
            let mut devs: Vec<String> = a.devices.into_iter().collect();
            devs.sort();
            TimelineBlockEntityItem {
                entity_key: k,
                display_name: a.display_name,
                entity_type: a.entity_type,
                browser_family: a.browser_family,
                category_id: a.category_id,
                category_name: a.category_name,
                category_color: a.category_color,
                brand_color: a.brand_color,
                duration_sec: (a.duration_ms / 1000).max(1) as u32,
                share_pct: (a.duration_ms as f32 / denom * 100.0).round(),
                session_count: a.session_count.max(1),
                detail_title: a.best_title.map(|(_, t)| t),
                url: a.best_url,
                devices: devs,
            }
        })
        .collect();
    list.sort_by(|a, b| b.duration_sec.cmp(&a.duration_sec));
    list
}

fn build_block_steps(spans: &[SanitizedSpan], tz: Tz) -> Vec<TimelineBlockStep> {
    struct StepAcc {
        start_at: i64,
        end_at: i64,
        entity_key: String,
        display_name: String,
        entity_type: String,
        browser_family: Option<String>,
        brand_color: String,
        detail_title: Option<String>,
        url: Option<String>,
        device: String,
    }

    let mut accs: Vec<StepAcc> = Vec::new();

    for sp in spans {
        let cleaned_title = sp
            .detail_title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);

        if let Some(last) = accs.last_mut() {
            let same_entity = last.entity_key == sp.entity_key && last.device == sp.device;
            let same_detail = match (&last.url, &sp.url) {
                (Some(a), Some(b)) => a == b,
                (None, None) => last.detail_title == cleaned_title,
                _ => false,
            };
            let gap = sp.start_at - last.end_at;
            if same_entity && same_detail && gap <= STEP_MERGE_GAP_MS {
                last.end_at = last.end_at.max(sp.end_at);
                if let Some(t) = cleaned_title {
                    let prefer = last.detail_title.as_deref().is_none_or(|cur| {
                        crate::web_history::has_unread_count_prefix(cur)
                            && !crate::web_history::has_unread_count_prefix(&t)
                    });
                    if prefer {
                        last.detail_title = Some(t);
                    }
                }
                continue;
            }
        }

        accs.push(StepAcc {
            start_at: sp.start_at,
            end_at: sp.end_at,
            entity_key: sp.entity_key.clone(),
            display_name: sp.display_name.clone(),
            entity_type: sp.entity_type.clone(),
            browser_family: sp.browser_family.clone(),
            brand_color: sp.brand_color.clone(),
            detail_title: cleaned_title,
            url: sp.url.clone(),
            device: sp.device.clone(),
        });
    }

    accs.into_iter()
        .take(120)
        .enumerate()
        .map(|(idx, s)| TimelineBlockStep {
            id: format!("step:{}:{}:{}", s.start_at, s.end_at, idx),
            start_at: s.start_at,
            end_at: s.end_at,
            start_label: format_hhmm(s.start_at, tz),
            end_label: format_hhmm(s.end_at, tz),
            duration_sec: ((s.end_at - s.start_at) / 1000).max(1) as u32,
            entity_key: s.entity_key,
            display_name: s.display_name,
            entity_type: s.entity_type,
            browser_family: s.browser_family,
            brand_color: s.brand_color,
            detail_title: s.detail_title,
            url: s.url,
            device: s.device,
        })
        .collect()
}

fn build_auto_block_title(
    primary: Option<&TimelineBlockEntityItem>,
    secondary: Option<&TimelineBlockEntityItem>,
    fallback_cat: &str,
) -> String {
    let Some(p) = primary else {
        return fallback_cat.to_string();
    };
    if let Some(sec) = secondary {
        return format!("{}・{}", p.display_name, sec.display_name);
    }
    if let Some(detail) = p.detail_title.as_deref() {
        let cleaned = detail.trim();
        if !cleaned.is_empty() && cleaned != p.display_name {
            let clipped: String = cleaned.chars().take(30).collect();
            let suffix = if cleaned.chars().count() > 30 { "…" } else { "" };
            return format!("{} · {}{}", p.display_name, clipped, suffix);
        }
    }
    p.display_name.clone()
}

fn empty_day_summary() -> TimelineDaySummary {
    TimelineDaySummary {
        total_tracked_sec: 0,
        total_idle_sec: 0,
        active_block_count: 0,
        start_label: None,
        end_label: None,
        category_donut: Vec::new(),
        top_entities: Vec::new(),
    }
}

fn build_day_summary(
    blocks: &[TimelineBlock],
    spans: &[SanitizedSpan],
    categories: &[CategoryDef],
) -> TimelineDaySummary {
    let mut total_tracked_sec = 0u32;
    let mut total_idle_sec = 0u32;
    let mut active_block_count = 0u32;
    let mut start_label: Option<String> = None;
    let mut end_label: Option<String> = None;
    let mut cat_durations: HashMap<String, u32> = HashMap::new();

    for b in blocks {
        if b.kind != TimelineBlockKind::Activity {
            total_idle_sec += b.duration_sec;
            continue;
        }
        active_block_count += 1;
        total_tracked_sec += b.duration_sec;
        *cat_durations.entry(b.category_id.clone()).or_insert(0) += b.duration_sec;
        if start_label.is_none() {
            start_label = Some(b.start_label.clone());
        }
        end_label = Some(b.end_label.clone());
    }

    let denom = total_tracked_sec.max(1) as f32;
    let mut category_donut: Vec<CategoryDurationSlice> = categories
        .iter()
        .filter_map(|cat| {
            let sec = cat_durations.get(&cat.id).copied().unwrap_or(0);
            if sec == 0 {
                return None;
            }
            Some(CategoryDurationSlice {
                category_id: cat.id.clone(),
                name: cat.name.clone(),
                color_hex: cat.color_hex.clone(),
                role: cat.role,
                duration_sec: sec,
                share_pct: (sec as f32 / denom * 100.0).round(),
            })
        })
        .collect();
    category_donut.sort_by(|a, b| b.duration_sec.cmp(&a.duration_sec));

    let top_entities = aggregate_block_items(spans).into_iter().take(8).collect();

    TimelineDaySummary {
        total_tracked_sec,
        total_idle_sec,
        active_block_count,
        start_label,
        end_label,
        category_donut,
        top_entities,
    }
}
