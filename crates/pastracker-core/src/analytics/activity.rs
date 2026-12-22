use std::collections::{HashMap, HashSet};

use super::{EffectiveSpan, build_effective_spans_from_rows, union_intervals};
use crate::db::LocalStore;
use crate::models::*;
use crate::privacy::PrivacyEngine;

pub(super) struct ActivityRows {
    pub apps: Vec<AppSessionRecord>,
    pub web: Vec<WebSessionRecord>,
    pub states: Vec<DeviceStateRecord>,
    pub devices: HashMap<String, String>,
    live_app: Option<usize>,
    live_states: HashSet<String>,
}

// A persisted checkpoint and its live continuation represent one interval.
// An older live snapshot must never shorten a newer persisted interval.
fn merge_live<T>(
    rows: &mut Vec<T>,
    live: &T,
    same_session: impl Fn(&T) -> bool,
    end_at: impl Fn(&T) -> i64,
) -> bool
where
    T: Clone,
{
    if rows
        .iter()
        .any(|row| same_session(row) && end_at(row) >= end_at(live))
    {
        return false;
    }
    rows.retain(|row| !same_session(row));
    rows.push(live.clone());
    true
}

impl ActivityRows {
    pub(super) fn load(
        store: &LocalStore,
        from_ms: i64,
        to_ms: i64,
        scope: DeviceScope,
        live: Option<&ActivityTimelineLive>,
        as_of_ms: Option<i64>,
    ) -> rusqlite::Result<Self> {
        let mut rows = Self {
            apps: store.query_app_sessions(from_ms, to_ms)?,
            web: if scope == DeviceScope::Android {
                Vec::new()
            } else {
                store.query_web_sessions(from_ms, to_ms)?
            },
            states: store.query_device_states(from_ms, to_ms)?,
            devices: store.load_activity_source_os()?,
            live_app: None,
            live_states: HashSet::new(),
        };
        let Some(live) = live else {
            return Ok(rows);
        };
        if scope != DeviceScope::Android
            && let Some(as_of) = as_of_ms
        {
            for web in store.load_live_web_sessions(from_ms, to_ms, as_of)? {
                merge_live(
                    &mut rows.web,
                    &web,
                    |r| r.source_id == web.source_id && r.start_at == web.start_at,
                    |r| r.end_at,
                );
            }
        }
        if let Some(app) = &live.foreground
            && app.end_at > from_ms
            && app.start_at < to_ms
            && merge_live(
                &mut rows.apps,
                app,
                |r| r.source_id == app.source_id && r.start_at == app.start_at,
                |r| r.end_at,
            )
        {
            rows.devices.insert(app.source_id.clone(), app.os.clone());
            rows.live_app = Some(rows.apps.len() - 1);
        }
        for state in &live.states {
            if state.end_at > from_ms
                && state.start_at < to_ms
                && merge_live(
                    &mut rows.states,
                    state,
                    |r| {
                        r.source_id == state.source_id
                            && r.state_kind == state.state_kind
                            && r.start_at == state.start_at
                    },
                    |r| r.end_at,
                )
            {
                rows.live_states.insert(state.record_id.clone());
            }
        }
        Ok(rows)
    }
}

pub(crate) struct TimelineData {
    pub spans: Vec<EffectiveSpan>,
    pub states: Vec<DeviceStateRecord>,
    pub devices: HashMap<String, String>,
    pub gaps: Vec<CollectionGapRecord>,
    pub local_os: Option<&'static str>,
    pub active_pause: Option<(i64, i64)>,
    pub pauses: HashMap<String, Vec<(i64, i64)>>,
    pub live_app: Option<AppSessionRecord>,
    pub live_states: HashSet<String>,
    pub privacy: PrivacyEngine,
}

impl TimelineData {
    pub(crate) fn load(
        store: &LocalStore,
        start_at: i64,
        observed_end: i64,
        scope: DeviceScope,
        local_device: DeviceScope,
        pause_state: &PauseState,
        live: Option<&ActivityTimelineLive>,
    ) -> rusqlite::Result<Self> {
        let mut rows = ActivityRows::load(
            store,
            start_at,
            observed_end,
            scope,
            live,
            Some(observed_end),
        )?;
        let gaps = store.query_collection_gaps(start_at, observed_end)?;
        let local_os = match local_device {
            DeviceScope::Windows => Some("windows"),
            DeviceScope::Android => Some("android"),
            DeviceScope::All => None,
        };
        let active_pause = pause_state
            .pause_started_at
            .filter(|_| pause_state.is_paused)
            .map(|since| (since, pause_state.pause_until.unwrap_or(observed_end)));
        let mut pauses: HashMap<String, Vec<(i64, i64)>> = HashMap::new();
        for gap in gaps.iter().filter(|gap| gap.reason == "user_paused") {
            if let Some(os) = rows.devices.get(&gap.source_id) {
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
        for bounds in pauses.values_mut() {
            *bounds = union_intervals(std::mem::take(bounds));
        }

        let privacy = store.load_privacy_engine();
        let mut spans =
            build_effective_spans_from_rows(store, start_at, observed_end, scope, &rows, &privacy)?;
        spans.retain_mut(|span| {
            if let Some(url) = &span.url {
                let result = privacy.sanitize_web(url, span.detail_title.as_deref());
                span.detail_title = result.title;
                span.url = result.url;
                !result.dropped
            } else {
                let result = privacy.sanitize_app(
                    &span.device,
                    &span.entity_key,
                    span.detail_title.as_deref(),
                    span.browser_family.is_some(),
                );
                span.detail_title = result.window_title;
                !result.dropped
            }
        });

        Ok(Self {
            spans,
            states: rows.states,
            devices: rows.devices,
            gaps,
            local_os,
            active_pause,
            pauses,
            live_app: rows.live_app.map(|i| rows.apps.swap_remove(i)),
            live_states: rows.live_states,
            privacy,
        })
    }
}
