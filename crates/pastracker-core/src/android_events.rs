use std::collections::{BTreeMap, HashSet};

use crate::id::deterministic_session_id;
use crate::models::{ActiveSessionCheckpoint, IngestRecord, MAX_INTERVAL_MS};
use crate::privacy::PrivacyEngine;

// Android UsageEvents.Event constants (API 29..37)
pub const EVT_ACTIVITY_RESUMED: i32 = 1;
pub const EVT_ACTIVITY_PAUSED: i32 = 2;
pub const EVT_SCREEN_INTERACTIVE: i32 = 15;
pub const EVT_SCREEN_NON_INTERACTIVE: i32 = 16;
pub const EVT_KEYGUARD_SHOWN: i32 = 17;
pub const EVT_KEYGUARD_HIDDEN: i32 = 18;
pub const EVT_ACTIVITY_STOPPED: i32 = 23;
pub const EVT_FLUSH_TO_DISK: i32 = 25;
pub const EVT_DEVICE_SHUTDOWN: i32 = 26;
pub const EVT_DEVICE_STARTUP: i32 = 27;

pub const SAME_PACKAGE_MERGE_GAP_MS: i64 = 1_000;

#[derive(Debug, Clone)]
pub struct AndroidRawEvent {
    pub timestamp_ms: i64,
    pub event_type: i32,
    pub package_name: String,
    pub class_name: String,
}

#[derive(Debug, Clone)]
struct OpenAppSession {
    package_name: String,
    start_at: i64,
    quality: u8,
}

#[derive(Debug, Clone)]
struct PendingMergedApp {
    package_name: String,
    start_at: i64,
    end_at: i64,
    quality: u8,
}

/// Zero-GC streaming state machine for Android 17 UsageStatsManager.queryEvents chunks.
#[derive(Debug)]
pub struct AndroidUsageStateMachine {
    source_id: String,
    resumed_components: BTreeMap<(String, String), i64>,
    visible_components: HashSet<(String, String)>,
    screen_interactive: bool,
    keyguard_locked: bool,
    power_off_since: Option<i64>,
    display_state_since: Option<(String, i64)>,
    lock_state_since: Option<(String, i64)>,
    open_app: Option<OpenAppSession>,
    pending_merge_app: Option<PendingMergedApp>,
    last_alive_ms: Option<i64>,
    paused_intervals: Vec<(i64, i64)>,
    emitted: Vec<IngestRecord>,
}

impl AndroidUsageStateMachine {
    pub fn new(source_id: String, paused_intervals: Vec<(i64, i64)>) -> Self {
        Self {
            source_id,
            resumed_components: BTreeMap::new(),
            visible_components: HashSet::new(),
            screen_interactive: true,
            keyguard_locked: false,
            power_off_since: None,
            display_state_since: None,
            lock_state_since: None,
            open_app: None,
            pending_merge_app: None,
            last_alive_ms: None,
            paused_intervals,
            emitted: Vec::new(),
        }
    }

    /// Decode packed binary chunk written by Kotlin into Direct ByteBuffer:
    /// Repeated records of:
    ///   [timestamp_ms: i64 BE][event_type: i32 BE][pkg_len: u16 BE][cls_len: u16 BE][pkg utf8][cls utf8]
    pub fn ingest_packed_chunk(
        &mut self,
        bytes: &[u8],
        privacy: &PrivacyEngine,
    ) -> Result<usize, String> {
        let mut off = 0usize;
        let mut count = 0usize;
        while off < bytes.len() {
            if off + 16 > bytes.len() {
                return Err("truncated android event header".to_string());
            }
            let ts = i64::from_be_bytes(bytes[off..off + 8].try_into().unwrap());
            let evt_type = i32::from_be_bytes(bytes[off + 8..off + 12].try_into().unwrap());
            let pkg_len = u16::from_be_bytes(bytes[off + 12..off + 14].try_into().unwrap()) as usize;
            let cls_len = u16::from_be_bytes(bytes[off + 14..off + 16].try_into().unwrap()) as usize;
            off += 16;
            if off + pkg_len + cls_len > bytes.len() {
                return Err("truncated android event string payload".to_string());
            }
            let pkg = std::str::from_utf8(&bytes[off..off + pkg_len])
                .map_err(|_| "invalid utf8 package_name")?
                .to_string();
            off += pkg_len;
            let cls = std::str::from_utf8(&bytes[off..off + cls_len])
                .map_err(|_| "invalid utf8 class_name")?
                .to_string();
            off += cls_len;

            self.on_event(
                &AndroidRawEvent {
                    timestamp_ms: ts,
                    event_type: evt_type,
                    package_name: pkg,
                    class_name: cls,
                },
                privacy,
            );
            count += 1;
        }
        Ok(count)
    }

    pub fn on_event(&mut self, ev: &AndroidRawEvent, privacy: &PrivacyEngine) {
        let ts = ev.timestamp_ms;
        if let Some(last) = self.last_alive_ms {
            if ts < last {
                // Out-of-order monotonic guard
                return;
            }
        }

        match ev.event_type {
            EVT_SCREEN_INTERACTIVE => {
                self.transition_display("on", ts);
                self.screen_interactive = true;
            }
            EVT_SCREEN_NON_INTERACTIVE => {
                self.force_close_app(ts, 0, privacy);
                self.flush_pending_merge(privacy);
                self.transition_display("off", ts);
                self.screen_interactive = false;
            }
            EVT_KEYGUARD_SHOWN => {
                self.force_close_app(ts, 0, privacy);
                self.flush_pending_merge(privacy);
                self.transition_lock("locked", ts);
                self.keyguard_locked = true;
            }
            EVT_KEYGUARD_HIDDEN => {
                self.transition_lock("unlocked", ts);
                self.keyguard_locked = false;
            }
            EVT_DEVICE_SHUTDOWN => {
                self.force_close_app(ts, 0, privacy);
                self.flush_pending_merge(privacy);
                self.resumed_components.clear();
                self.visible_components.clear();
                self.close_display_and_lock(ts, 0);
                self.power_off_since = Some(ts);
            }
            EVT_DEVICE_STARTUP => {
                if let Some(off_ts) = self.power_off_since.take() {
                    self.emit_device_state("power", "off", off_ts, ts, 0);
                } else if let Some(last_alive) = self.last_alive_ms {
                    if ts > last_alive {
                        self.force_close_app(last_alive, 2, privacy);
                        self.flush_pending_merge(privacy);
                        self.close_display_and_lock(last_alive, 2);
                        self.emit_device_state("power", "unknown", last_alive, ts, 2);
                        self.emit_gap("app", "unexpected_reboot", last_alive, ts, 2);
                    }
                }
                self.resumed_components.clear();
                self.visible_components.clear();
                self.screen_interactive = false;
                self.keyguard_locked = true;
            }
            EVT_ACTIVITY_RESUMED => {
                if ev.package_name.is_empty() {
                    self.last_alive_ms = Some(ts);
                    return;
                }
                let comp = (ev.package_name.clone(), ev.class_name.clone());
                self.resumed_components.insert(comp.clone(), ts);
                self.visible_components.insert(comp);

                if self.screen_interactive && !self.keyguard_locked {
                    let unique_pkgs: HashSet<&str> = self
                        .resumed_components
                        .keys()
                        .map(|(p, _)| p.as_str())
                        .collect();
                    let quality = if unique_pkgs.len() > 1 { 1 } else { 0 };
                    self.switch_open_app(&ev.package_name, ts, quality, privacy);
                }
            }
            EVT_ACTIVITY_PAUSED => {
                let comp = (ev.package_name.clone(), ev.class_name.clone());
                self.resumed_components.remove(&comp);
                self.reconcile_after_pause(ts, privacy);
            }
            EVT_ACTIVITY_STOPPED => {
                let comp = (ev.package_name.clone(), ev.class_name.clone());
                self.resumed_components.remove(&comp);
                self.visible_components.remove(&comp);
                self.reconcile_after_pause(ts, privacy);
            }
            EVT_FLUSH_TO_DISK | _ => {
                // Only updates last_alive_ms witness
            }
        }
        self.last_alive_ms = Some(ts);
    }

    /// Flush all completed (and checkpoint-split active) records up to `until_ms`.
    pub fn drain_emitted(&mut self, until_ms: i64, privacy: &PrivacyEngine) -> Vec<IngestRecord> {
        if let Some(open) = self.open_app.as_ref() {
            if until_ms > open.start_at {
                // Emit an Upsert-Supersede snapshot of the open session keeping `start_at` intact
                // so subsequent flushes or final screen-off extend the exact same row in-place!
                self.emit_app_session_filtered(
                    &open.package_name.clone(),
                    open.start_at,
                    until_ms,
                    open.quality,
                    privacy,
                );
            }
        }
        self.flush_pending_merge(privacy);
        std::mem::take(&mut self.emitted)
    }

    pub fn restore_open_checkpoint(&mut self, cp: &ActiveSessionCheckpoint) {
        if cp.kind == "app_session" {
            let pkg = cp.key.strip_prefix("android:").unwrap_or(&cp.key).to_string();
            self.open_app = Some(OpenAppSession {
                package_name: pkg,
                start_at: cp.start_at,
                quality: cp.quality,
            });
            self.last_alive_ms = Some(cp.last_checkpoint_at);
        }
    }

    pub fn export_open_checkpoint(&self, until_ms: i64) -> Option<ActiveSessionCheckpoint> {
        let open = self.open_app.as_ref()?;
        let app_key = format!("android:{}", open.package_name);
        Some(ActiveSessionCheckpoint {
            state_slot: "android_foreground".to_string(),
            source_id: self.source_id.clone(),
            os: "android".to_string(),
            kind: "app_session".to_string(),
            key: app_key.clone(),
            display_name: None,
            browser_family: crate::presets::detect_browser_family(&app_key).map(str::to_string),
            window_title: None,
            start_at: open.start_at,
            last_checkpoint_at: until_ms.max(open.start_at),
            quality: open.quality,
            is_continued: 0,
        })
    }

    fn switch_open_app(&mut self, pkg: &str, ts: i64, quality: u8, privacy: &PrivacyEngine) {
        if let Some(cur) = self.open_app.as_ref() {
            if cur.package_name == pkg && cur.quality == quality {
                return;
            }
        }
        self.force_close_app(ts, 0, privacy);
        self.open_app = Some(OpenAppSession {
            package_name: pkg.to_string(),
            start_at: ts,
            quality,
        });
    }

    fn reconcile_after_pause(&mut self, ts: i64, privacy: &PrivacyEngine) {
        let latest_resumed = self
            .resumed_components
            .iter()
            .max_by_key(|(_, started)| **started)
            .map(|((p, _), _)| p.clone());
        match latest_resumed {
            Some(next_pkg) => {
                let unique_pkgs: HashSet<&str> = self
                    .resumed_components
                    .keys()
                    .map(|(p, _)| p.as_str())
                    .collect();
                let q = if unique_pkgs.len() > 1 { 1 } else { 0 };
                self.switch_open_app(&next_pkg, ts, q, privacy);
            }
            None => {
                self.force_close_app(ts, 0, privacy);
            }
        }
    }

    fn force_close_app(&mut self, ts: i64, override_quality: u8, privacy: &PrivacyEngine) {
        if let Some(open) = self.open_app.take() {
            if ts > open.start_at {
                let q = open.quality.max(override_quality);
                self.queue_merged_app(open.package_name, open.start_at, ts, q, privacy);
            }
        }
    }

    fn queue_merged_app(
        &mut self,
        pkg: String,
        start_at: i64,
        end_at: i64,
        quality: u8,
        privacy: &PrivacyEngine,
    ) {
        if end_at <= start_at {
            return;
        }
        if let Some(mut prev) = self.pending_merge_app.take() {
            if prev.package_name == pkg
                && prev.quality == quality
                && start_at >= prev.end_at
                && start_at - prev.end_at <= SAME_PACKAGE_MERGE_GAP_MS
            {
                prev.end_at = end_at;
                self.pending_merge_app = Some(prev);
                return;
            }
            self.emit_app_session_filtered(&prev.package_name, prev.start_at, prev.end_at, prev.quality, privacy);
        }
        self.pending_merge_app = Some(PendingMergedApp {
            package_name: pkg,
            start_at,
            end_at,
            quality,
        });
    }

    fn flush_pending_merge(&mut self, privacy: &PrivacyEngine) {
        if let Some(prev) = self.pending_merge_app.take() {
            self.emit_app_session_filtered(&prev.package_name, prev.start_at, prev.end_at, prev.quality, privacy);
        }
    }

    fn emit_app_session_filtered(
        &mut self,
        pkg: &str,
        start_at: i64,
        end_at: i64,
        quality: u8,
        privacy: &PrivacyEngine,
    ) {
        let app_key = format!("android:{pkg}");
        let san = privacy.sanitize_app("android", &app_key, None, false);
        if san.dropped {
            return;
        }

        // Subtract paused_intervals so resumed harvesting never retroactively captures paused periods.
        let unpaused = subtract_intervals((start_at, end_at), &self.paused_intervals);
        for (seg_s, seg_e) in unpaused {
            let mut cur = seg_s;
            let mut continued = 0u8;
            while cur < seg_e {
                let chunk_end = (cur + MAX_INTERVAL_MS).min(seg_e);
                let rec_id =
                    deterministic_session_id(&self.source_id, "app_session", &app_key, cur);
                self.emitted.push(IngestRecord::AppSession {
                    record_id: rec_id,
                    app_key: app_key.clone(),
                    app_name: None,
                    browser_family: crate::presets::detect_browser_family(&app_key)
                        .map(|s| s.to_string()),
                    window_title: None,
                    start_at: cur,
                    end_at: chunk_end,
                    quality,
                    is_continued: continued,
                });
                cur = chunk_end;
                continued = 1;
            }
        }
    }

    fn transition_display(&mut self, next_state: &str, ts: i64) {
        if let Some((prev_state, prev_ts)) = self.display_state_since.replace((next_state.to_string(), ts)) {
            if prev_state != next_state && ts > prev_ts {
                self.emit_device_state("display", &prev_state, prev_ts, ts, 0);
            }
        }
    }

    fn transition_lock(&mut self, next_state: &str, ts: i64) {
        if let Some((prev_state, prev_ts)) = self.lock_state_since.replace((next_state.to_string(), ts)) {
            if prev_state != next_state && ts > prev_ts {
                self.emit_device_state("lock", &prev_state, prev_ts, ts, 0);
            }
        }
    }

    fn close_display_and_lock(&mut self, ts: i64, quality: u8) {
        if let Some((prev_state, prev_ts)) = self.display_state_since.take() {
            if ts > prev_ts {
                self.emit_device_state("display", &prev_state, prev_ts, ts, quality);
            }
        }
        if let Some((prev_state, prev_ts)) = self.lock_state_since.take() {
            if ts > prev_ts {
                self.emit_device_state("lock", &prev_state, prev_ts, ts, quality);
            }
        }
    }

    fn emit_device_state(&mut self, kind: &str, state: &str, start_at: i64, end_at: i64, quality: u8) {
        if end_at <= start_at {
            return;
        }
        let mut cur = start_at;
        let mut continued = 0u8;
        while cur < end_at {
            let chunk_end = (cur + MAX_INTERVAL_MS).min(end_at);
            let rec_id = deterministic_session_id(
                &self.source_id,
                "device_state",
                &format!("{kind}:{state}"),
                cur,
            );
            self.emitted.push(IngestRecord::DeviceState {
                record_id: rec_id,
                state_kind: kind.to_string(),
                state: state.to_string(),
                start_at: cur,
                end_at: chunk_end,
                quality,
                is_continued: continued,
            });
            cur = chunk_end;
            continued = 1;
        }
    }

    fn emit_gap(&mut self, stream: &str, reason: &str, start_at: i64, end_at: i64, quality: u8) {
        if end_at <= start_at {
            return;
        }
        let mut cur = start_at;
        let mut continued = 0u8;
        while cur < end_at {
            let chunk_end = (cur + MAX_INTERVAL_MS).min(end_at);
            let rec_id = deterministic_session_id(
                &self.source_id,
                "collection_gap",
                &format!("{stream}:{reason}"),
                cur,
            );
            self.emitted.push(IngestRecord::CollectionGap {
                record_id: rec_id,
                stream_kind: stream.to_string(),
                reason: reason.to_string(),
                start_at: cur,
                end_at: chunk_end,
                quality,
                is_continued: continued,
            });
            cur = chunk_end;
            continued = 1;
        }
    }
}

pub fn subtract_intervals(base: (i64, i64), cuts: &[(i64, i64)]) -> Vec<(i64, i64)> {
    let mut parts = vec![base];
    for &(cs, ce) in cuts {
        if ce <= cs {
            continue;
        }
        let mut next = Vec::with_capacity(parts.len());
        for (ps, pe) in parts {
            if ce <= ps || cs >= pe {
                next.push((ps, pe));
            } else {
                if cs > ps {
                    next.push((ps, cs));
                }
                if ce < pe {
                    next.push((ce, pe));
                }
            }
        }
        parts = next;
    }
    parts
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pack_event(ts: i64, etype: i32, pkg: &str, cls: &str) -> Vec<u8> {
        let mut buf = Vec::new();
        buf.extend_from_slice(&ts.to_be_bytes());
        buf.extend_from_slice(&etype.to_be_bytes());
        buf.extend_from_slice(&(pkg.len() as u16).to_be_bytes());
        buf.extend_from_slice(&(cls.len() as u16).to_be_bytes());
        buf.extend_from_slice(pkg.as_bytes());
        buf.extend_from_slice(cls.as_bytes());
        buf
    }

    #[test]
    fn merges_intra_package_transitions_and_closes_on_screen_off() {
        let privacy = PrivacyEngine::default_engine();
        let mut sm = AndroidUsageStateMachine::new(
            "0193a000-1111-7000-8000-000000000003".to_string(),
            vec![(150_000, 180_000)], // paused window
        );
        let mut chunk = Vec::new();
        chunk.extend(pack_event(100_000, EVT_SCREEN_INTERACTIVE, "", ""));
        chunk.extend(pack_event(101_000, EVT_ACTIVITY_RESUMED, "com.google.android.youtube", "MainActivity"));
        // Intra-app transition 300ms gap -> should merge
        chunk.extend(pack_event(120_000, EVT_ACTIVITY_PAUSED, "com.google.android.youtube", "MainActivity"));
        chunk.extend(pack_event(120_300, EVT_ACTIVITY_RESUMED, "com.google.android.youtube", "WatchActivity"));
        // Delayed STOPPED for old MainActivity should NOT close WatchActivity
        chunk.extend(pack_event(121_000, EVT_ACTIVITY_STOPPED, "com.google.android.youtube", "MainActivity"));
        // Screen off at 200_000 -> forced close, and paused window [150_000, 180_000) stripped!
        chunk.extend(pack_event(200_000, EVT_SCREEN_NON_INTERACTIVE, "", ""));

        let n = sm.ingest_packed_chunk(&chunk, &privacy).unwrap();
        assert_eq!(n, 6);
        let records = sm.drain_emitted(200_000, &privacy);
        let app_recs: Vec<_> = records
            .iter()
            .filter_map(|r| match r {
                IngestRecord::AppSession { start_at, end_at, app_key, .. } => Some((app_key.as_str(), *start_at, *end_at)),
                _ => None,
            })
            .collect();
        assert_eq!(
            app_recs,
            vec![
                ("android:com.google.android.youtube", 101_000, 150_000),
                ("android:com.google.android.youtube", 180_000, 200_000),
            ]
        );
    }
}
