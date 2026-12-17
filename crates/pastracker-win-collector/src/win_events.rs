//! Win32 2-thread event-driven collector:
//! - Main Pump Thread: hidden top-level HWND (never HWND_MESSAGE), SetWinEventHook (OUTOFCONTEXT),
//!   ChangeWindowMessageFilterEx (TaskbarCreated across UIPI), PowerRegisterSuspendResumeNotification
//!   (S0 Modern Standby + S3), GUID_SESSION_DISPLAY_STATUS, GUID_SESSION_USER_PRESENCE,
//!   WTSRegisterSessionNotification, and native tray.
//! - Worker Thread: crash recovery from `active_states`, PID/AUMID/FileDescription resolution (off hook thread),
//!   500ms debounce, UIPI unobservable gap recording, 4-step privacy sanitization, Upsert-Supersede
//!   5-minute checkpointing, monotonic clock verification, and non-blocking opportunistic cloud sync.

use std::path::PathBuf;
use std::sync::OnceLock;
use std::sync::mpsc::{self, Sender};
use std::thread;
use std::time::{Duration, Instant};

#[cfg(windows)]
use crate::{WindowsCollectorHandle, tray};
use pastracker_core::id::deterministic_session_id;
use pastracker_core::models::{
    ActiveSessionCheckpoint, ActivityTimelineLive, AppSessionRecord, DeviceStateRecord,
    IngestRecord, MAX_INTERVAL_MS,
};
use pastracker_core::{LocalStore, PrivacyEngine};

use crate::app_resolver::{AppResolverCache, ResolvedApp};
use crate::auto_sync::{self, SyncReason, Timing};

const MIN_SESSION_MS: i64 = 500;
const CHECKPOINT_INTERVAL_MS: u32 = 300_000; // 5 minutes
const SYNC_CHECK_INTERVAL: Duration = Duration::from_secs(15 * 60);
const WAKE_DELAY: Duration = Duration::from_secs(15);
const WAKE_RETRY: Duration = Duration::from_millis(auto_sync::RETRY_MS as u64);
const NO_INPUT_AWAY_MS: u64 = 15 * 60 * 1000; // 15 min without ES_DISPLAY_REQUIRED
const PROTECTED_APP_KEY: &str = "windows:system:secure_or_protected";
const WIN_FOREGROUND_SLOT: &str = "win_foreground";

#[derive(Debug, Clone)]
pub enum CollectorCommand {
    ForegroundChanged {
        hwnd: usize,
        utc_ms: i64,
        mono_ms: i64,
    },
    DesktopSwitched {
        utc_ms: i64,
        mono_ms: i64,
    },
    PowerChanged {
        awake: bool,
        utc_ms: i64,
        mono_ms: i64,
    },
    DisplayChanged {
        state: &'static str, // on | dimmed | off
        utc_ms: i64,
        mono_ms: i64,
    },
    LockChanged {
        locked: bool,
        utc_ms: i64,
        mono_ms: i64,
    },
    PresenceChanged {
        active: bool,
        utc_ms: i64,
        mono_ms: i64,
    },
    Checkpoint {
        utc_ms: i64,
        mono_ms: i64,
    },
    ActivitySnapshot(Sender<ActivityTimelineLive>),
    SettingsChanged,
    DashboardShown,
    WakeSync,
    SyncFinished {
        reason: SyncReason,
        success: bool,
    },
    SyncDue,
    Pause(i64),
    Resume,
    FlushAndShutdown {
        utc_ms: i64,
        mono_ms: i64,
        done: Option<Sender<()>>,
    },
}

static GLOBAL_TX: OnceLock<Sender<CollectorCommand>> = OnceLock::new();

#[derive(Debug, Clone)]
struct OpenSession {
    app: ResolvedApp,
    window_title: Option<String>,
    start_utc_ms: i64,
    start_mono_ms: i64,
    last_checkpoint_utc: i64,
    is_continued: u8,
    is_uipi_unobservable: bool,
}

#[cfg(windows)]
pub fn run_resident(
    db_path: PathBuf,
    background: bool,
    seed_demo: bool,
    open_ui: impl FnMut(WindowsCollectorHandle),
    launch_sync: impl Fn(SyncReason) -> bool + Send + Sync + 'static,
) -> Result<(), Box<dyn std::error::Error>> {
    use std::os::windows::ffi::OsStrExt;
    let title: Vec<_> = db_path.as_os_str().encode_wide().chain(Some(0)).collect();
    let Some(_instance) = tray::claim(&db_path, &title, background)? else {
        return Ok(());
    };
    let store = LocalStore::open(&db_path)?;
    let source_id = match store.get_kv("windows_source_id")? {
        Some(id) => id,
        None => {
            let id = pastracker_core::id::new_uuid_v4();
            store.set_kv("windows_source_id", &id)?;
            id
        }
    };
    if !background {
        let _ = crate::startup::ensure_default_startup_on_first_run(&store);
    }
    if seed_demo {
        store.seed_sample_data_if_empty(now_utc_ms())?;
    }
    // Only the worker owns a database connection while the UI is closed.
    store.conn().pragma_update(None, "cache_size", -512)?;
    let (tx, rx) = mpsc::channel();
    GLOBAL_TX
        .set(tx.clone())
        .map_err(|_| "collector already started")?;
    let completed = tx.clone();
    let launch_sync = std::sync::Arc::new(launch_sync);
    let worker = thread::Builder::new()
        .name("pastracker-win-worker".into())
        .spawn(move || {
            run_worker_loop(&store, source_id, rx, move |reason| {
                // Neither the event pump nor the DB writer waits on process startup or HTTPS.
                let launch = launch_sync.clone();
                let tx = completed.clone();
                if thread::Builder::new()
                    .name("pastracker-sync-wait".into())
                    .spawn(move || {
                        let success = launch(reason);
                        let _ = tx.send(CollectorCommand::SyncFinished { reason, success });
                    })
                    .is_err()
                {
                    let _ = completed.send(CollectorCommand::SyncFinished {
                        reason,
                        success: false,
                    });
                }
            })
        })?;
    let result = run_win32_message_pump(&tx, &title, background, open_ui);
    let _ = tx.send(CollectorCommand::FlushAndShutdown {
        utc_ms: now_utc_ms(),
        mono_ms: unbiased_mono_ms(),
        done: None,
    });
    worker
        .join()
        .map_err(|_| "collector worker stopped unexpectedly")?;
    Ok(result?)
}

// Keep the worker blocked indefinitely if there is no work. Foreground
// messages do not reset deadlines and cannot starve a long-running session.
#[derive(Default)]
struct Schedule {
    checkpoint: Option<Instant>,
    sync: Option<Instant>,
    quarter_hours: u8,
    wake_sync: Option<Instant>,
    woke_at: i64,
    wake_retried: bool,
    running: Option<SyncReason>,
    open_pending: bool,
}

impl Schedule {
    fn update(&mut self, now: Instant, active: bool, cloud: bool) {
        if active {
            self.checkpoint
                .get_or_insert(now + Duration::from_millis(CHECKPOINT_INTERVAL_MS.into()));
        } else {
            self.checkpoint = None;
        }
        if cloud {
            self.sync.get_or_insert(now + SYNC_CHECK_INTERVAL);
        } else {
            self.sync = None;
            self.quarter_hours = 0;
            self.wake_sync = None;
            self.open_pending = false;
        }
    }

    fn request(
        &mut self,
        store: &LocalStore,
        reason: SyncReason,
        launch: &mut impl FnMut(SyncReason),
    ) {
        // A pending wake sync covers a simultaneous restore and periodic tick.
        if self.wake_sync.is_some() && !reason.upload_only() {
            return;
        }
        if let Some(running) = self.running {
            if reason == SyncReason::Wake {
                self.wake_sync = Some(Instant::now() + WAKE_DELAY);
            } else if reason == SyncReason::Open && running.upload_only() {
                self.open_pending = true;
            }
            return;
        }
        let timing = Timing::load(store);
        let now = now_utc_ms();
        if reason == SyncReason::Wake && timing.completed_since(self.woke_at, now) {
            return;
        }
        if !timing.allows(store, reason, now) || auto_sync::offline() {
            // Only the wake path waits for connectivity. Check the local OS
            // hint once a minute while offline, with no network probes.
            if reason == SyncReason::Wake {
                self.wake_sync = Some(Instant::now() + WAKE_RETRY);
            }
            return;
        }
        self.running = Some(reason);
        launch(reason);
    }

    fn receive(
        &mut self,
        rx: &mpsc::Receiver<CollectorCommand>,
        resume_at: Option<i64>,
    ) -> Option<CollectorCommand> {
        let timeout = self
            .checkpoint
            .into_iter()
            .chain(self.sync)
            .chain(self.wake_sync)
            .min()
            .map(|deadline| deadline.saturating_duration_since(Instant::now()))
            .into_iter()
            .chain(
                resume_at
                    .map(|at| Duration::from_millis(at.saturating_sub(now_utc_ms()).max(1) as u64)),
            )
            .min();
        let Some(timeout) = timeout else {
            return rx.recv().ok();
        };
        if !timeout.is_zero() {
            match rx.recv_timeout(timeout) {
                Ok(cmd) => return Some(cmd),
                Err(mpsc::RecvTimeoutError::Disconnected) => return None,
                Err(mpsc::RecvTimeoutError::Timeout) => {}
            }
        }
        let now = Instant::now();
        // Share a wakeup with sync when the checkpoint is almost due. The
        // new progress must be committed before scheduling its upload.
        let sync_due = self.sync.is_some_and(|due| due <= now);
        if self.checkpoint.is_some_and(|due| {
            due <= now || (sync_due && due.saturating_duration_since(now) <= Duration::from_secs(5))
        }) {
            self.checkpoint = None;
            return Some(CollectorCommand::Checkpoint {
                utc_ms: now_utc_ms(),
                mono_ms: unbiased_mono_ms(),
            });
        }
        if self.wake_sync.is_some_and(|due| due <= now) {
            self.wake_sync = None;
            return Some(CollectorCommand::WakeSync);
        }
        if sync_due {
            self.sync = None;
            self.quarter_hours = (self.quarter_hours + 1) % 4;
            return Some(CollectorCommand::SyncDue);
        }
        Some(CollectorCommand::SettingsChanged)
    }
}

pub(crate) fn cloud_endpoint(store: &LocalStore) -> Option<String> {
    store
        .get_kv("ingest_endpoint")
        .ok()
        .flatten()
        .filter(|s| !s.trim().is_empty())
}

struct SessionResolver {
    apps: AppResolverCache,
    privacy: PrivacyEngine,
}

fn run_worker_loop(
    store: &LocalStore,
    source_id: String,
    rx: mpsc::Receiver<CollectorCommand>,
    mut launch_sync: impl FnMut(SyncReason),
) {
    // Recover any unclosed session checkpoint left behind by an OS crash, BSOD, or power loss
    let _ = store.recover_crashed_checkpoints(&source_id, "windows", now_utc_ms());
    let os_key = format!("source_os:{source_id}");
    if store.get_kv(&os_key).ok().flatten().as_deref() != Some("windows") {
        let _ = store.set_kv(&os_key, "windows");
    }

    let mut resolver = SessionResolver {
        apps: AppResolverCache::new(512),
        privacy: store.load_privacy_engine(),
    };
    let mut open: Option<OpenSession> = None;
    let mut power_awake = true;
    let mut display_on = true;
    let mut locked = false;
    let mut away_since: Option<i64> = None;
    let mut lock_since: Option<i64> = None;
    let mut display_off_since: Option<i64> = None;
    let mut sleep_since: Option<i64> = None;
    let mut last_hwnd: usize = 0;
    let mut schedule = Schedule::default();
    let mut cloud_enabled = false;
    let mut paused = true;
    let mut resume_at: Option<i64> = None;
    let mut initial = Some(CollectorCommand::SettingsChanged);

    loop {
        schedule.update(Instant::now(), open.is_some(), !paused && cloud_enabled);
        let Some(cmd) = initial.take().or_else(|| schedule.receive(&rx, resume_at)) else {
            break;
        };
        let now = now_utc_ms();
        let was_paused = paused;
        // Changes from the UI and native host wake us. Also reconcile before
        // sampling a new window or persisting progress for compatibility with
        // older hosts that only write the shared WAL.
        let pause = match cmd {
            CollectorCommand::Pause(duration) => Some(store.set_pause(now, Some(duration))),
            CollectorCommand::Resume => {
                Some(store.resume_if_due_or_manual(&source_id, "windows", now, true))
            }
            CollectorCommand::PresenceChanged { .. }
            | CollectorCommand::ActivitySnapshot(_)
            | CollectorCommand::SyncDue
                if resume_at.is_none_or(|due| due > now) =>
            {
                None
            }
            _ => Some(store.resume_if_due_or_manual(&source_id, "windows", now, false)),
        };
        if let Some(Ok(state)) = pause {
            paused = state.is_paused;
            resume_at = state.pause_until.filter(|_| paused);
            if paused && let Some(prev) = open.take() {
                let cut = state.pause_started_at.unwrap_or(now).min(now);
                // A retroactive privacy cut must also shorten the monotonic duration.
                let mono_cut = prev.start_mono_ms + (cut - prev.start_utc_ms).max(0);
                close_and_persist(store, &source_id, prev, cut, mono_cut, 0);
            }
        } else if paused && pause.is_some() {
            // Avoid a tight loop if an expired pause could not be saved.
            resume_at = Some(now + 30_000);
        }
        #[cfg(windows)]
        if was_paused
            && !paused
            && power_awake
            && display_on
            && !locked
            && !matches!(
                cmd,
                CollectorCommand::ForegroundChanged { .. }
                    | CollectorCommand::FlushAndShutdown { .. }
            )
        {
            last_hwnd = current_foreground_hwnd();
            open = start_session_for_hwnd(&mut resolver, last_hwnd, now, unbiased_mono_ms(), 0);
        }
        match cmd {
            CollectorCommand::Resume | CollectorCommand::Pause(_) => {}
            CollectorCommand::SettingsChanged => cloud_enabled = cloud_endpoint(store).is_some(),
            CollectorCommand::DashboardShown | CollectorCommand::WakeSync => {
                if power_awake && !paused && cloud_enabled {
                    let reason = if matches!(cmd, CollectorCommand::WakeSync) {
                        SyncReason::Wake
                    } else {
                        SyncReason::Open
                    };
                    schedule.request(store, reason, &mut launch_sync);
                }
            }
            CollectorCommand::SyncFinished { reason, success } => {
                schedule.running = None;
                let open_pending = std::mem::take(&mut schedule.open_pending);
                if power_awake && !paused && cloud_enabled {
                    // The network hint can turn positive before DNS/TLS is ready.
                    if reason == SyncReason::Wake && !success && !schedule.wake_retried {
                        schedule.wake_retried = true;
                        schedule.wake_sync = Some(Instant::now() + WAKE_RETRY);
                    }
                    if open_pending {
                        schedule.request(store, SyncReason::Open, &mut launch_sync);
                    }
                }
            }
            CollectorCommand::SyncDue => {
                if !paused
                    && power_awake
                    && cloud_enabled
                    && (schedule.quarter_hours == 0
                        || store.has_pending_at_least(200).unwrap_or(false))
                {
                    schedule.request(store, SyncReason::Periodic, &mut launch_sync);
                }
            }
            CollectorCommand::ForegroundChanged {
                hwnd,
                utc_ms,
                mono_ms,
            } => {
                if hwnd == last_hwnd && open.is_some() {
                    continue;
                }
                last_hwnd = hwnd;
                if let Some(prev) = open.take() {
                    close_and_persist(store, &source_id, prev, utc_ms, mono_ms, 0);
                }
                if !paused && power_awake && display_on && !locked {
                    open = start_session_for_hwnd(&mut resolver, hwnd, utc_ms, mono_ms, 0);
                }
            }
            CollectorCommand::DesktopSwitched { utc_ms, mono_ms } => {
                if let Some(prev) = open.take() {
                    close_and_persist(store, &source_id, prev, utc_ms, mono_ms, 0);
                }
                last_hwnd = 0;
            }
            CollectorCommand::PowerChanged {
                awake,
                utc_ms,
                mono_ms,
            } => {
                // Both the power callback and WM_POWERBROADCAST can report the
                // same transition. Only the first one owns the session boundary.
                if power_awake == awake {
                    continue;
                }
                power_awake = awake;
                if !awake {
                    if let Some(prev) = open.take() {
                        close_and_persist(store, &source_id, prev, utc_ms, mono_ms, 0);
                    }
                    sleep_since.get_or_insert(utc_ms);
                    schedule.wake_sync = None;
                    schedule.open_pending = false;
                    if !paused && cloud_enabled {
                        schedule.request(store, SyncReason::Suspend, &mut launch_sync);
                    }
                } else if let Some(s_ts) = sleep_since.take() {
                    emit_state(store, &source_id, "power", "sleep", s_ts, utc_ms, 0);
                    if !paused && cloud_enabled {
                        schedule.woke_at = utc_ms;
                        schedule.wake_retried = false;
                        schedule.wake_sync = Some(Instant::now() + WAKE_DELAY);
                    }
                    #[cfg(windows)]
                    if !paused && display_on && !locked {
                        let hwnd = current_foreground_hwnd();
                        if hwnd != 0 {
                            open = start_session_for_hwnd(&mut resolver, hwnd, utc_ms, mono_ms, 0);
                            last_hwnd = hwnd;
                        }
                    }
                }
            }
            CollectorCommand::DisplayChanged {
                state,
                utc_ms,
                mono_ms,
            } => {
                display_on = state != "off";
                if !display_on {
                    if let Some(prev) = open.take() {
                        close_and_persist(store, &source_id, prev, utc_ms, mono_ms, 0);
                    }
                    display_off_since.get_or_insert(utc_ms);
                } else if let Some(off_ts) = display_off_since.take() {
                    emit_state(store, &source_id, "display", "off", off_ts, utc_ms, 0);
                    #[cfg(windows)]
                    if !paused && power_awake && !locked {
                        let hwnd = current_foreground_hwnd();
                        if hwnd != 0 {
                            open = start_session_for_hwnd(&mut resolver, hwnd, utc_ms, mono_ms, 0);
                            last_hwnd = hwnd;
                        }
                    }
                }
            }
            CollectorCommand::LockChanged {
                locked: next_locked,
                utc_ms,
                mono_ms,
            } => {
                if locked == next_locked {
                    continue;
                }
                locked = next_locked;
                if locked {
                    if let Some(prev) = open.take() {
                        close_and_persist(store, &source_id, prev, utc_ms, mono_ms, 0);
                    }
                    lock_since.get_or_insert(utc_ms);
                    if power_awake && !paused && cloud_enabled {
                        schedule.request(store, SyncReason::Lock, &mut launch_sync);
                    }
                } else if let Some(l_ts) = lock_since.take() {
                    emit_state(store, &source_id, "lock", "locked", l_ts, utc_ms, 0);
                    #[cfg(windows)]
                    if !paused && power_awake && display_on {
                        let hwnd = current_foreground_hwnd();
                        if hwnd != 0 {
                            open = start_session_for_hwnd(&mut resolver, hwnd, utc_ms, mono_ms, 0);
                            last_hwnd = hwnd;
                        }
                    }
                }
            }
            CollectorCommand::PresenceChanged { active, utc_ms, .. } => {
                if !active {
                    if away_since.is_none() {
                        away_since = Some(utc_ms);
                    }
                } else if let Some(a_ts) = away_since.take() {
                    emit_state(store, &source_id, "presence", "away", a_ts, utc_ms, 0);
                }
            }
            CollectorCommand::Checkpoint { utc_ms, mono_ms } => {
                if paused || open.is_none() {
                    continue;
                }
                // Check opportunistic no-input away respecting ES_DISPLAY_REQUIRED (video/meetings)
                #[cfg(windows)]
                {
                    if let Some(idle_ms) = query_idle_ms() {
                        if idle_ms >= NO_INPUT_AWAY_MS && !is_display_required_held() {
                            if away_since.is_none() {
                                away_since = Some(utc_ms - idle_ms as i64);
                            }
                        } else if let Some(a_ts) = away_since.take() {
                            emit_state(store, &source_id, "presence", "away", a_ts, utc_ms, 1);
                        }
                    }
                }

                // Roll over at 24h cap OR write non-fragmenting Upsert-Supersede checkpoint
                let rollover = open.as_ref().is_some_and(|cur| {
                    utc_ms - cur.start_utc_ms >= MAX_INTERVAL_MS - CHECKPOINT_INTERVAL_MS as i64
                });
                if rollover {
                    let finished = open.take().unwrap();
                    let app_clone = finished.app.clone();
                    let title_clone = finished.window_title.clone();
                    let uipi_clone = finished.is_uipi_unobservable;
                    close_and_persist(store, &source_id, finished, utc_ms, mono_ms, 0);
                    let next_sess = OpenSession {
                        app: app_clone,
                        window_title: title_clone,
                        start_utc_ms: utc_ms,
                        start_mono_ms: mono_ms,
                        last_checkpoint_utc: utc_ms,
                        is_continued: 1,
                        is_uipi_unobservable: uipi_clone,
                    };
                    open = Some(next_sess);
                } else if let Some(ref mut cur) = open
                    && utc_ms - cur.start_utc_ms >= MIN_SESSION_MS
                {
                    cur.last_checkpoint_utc = utc_ms;
                    persist_active_checkpoint(store, &source_id, cur);
                    // Upsert-Supersede progress write so multi-hour Deep Work sessions stay durable and syncable
                    if utc_ms - cur.start_utc_ms >= 60_000 {
                        persist_session_progress(store, &source_id, cur, utc_ms, mono_ms, 0, false);
                    }
                }
            }
            CollectorCommand::ActivitySnapshot(reply) => {
                let now_ms = now_utc_ms();
                let foreground = open
                    .as_ref()
                    .filter(|session| !session.is_uipi_unobservable)
                    .and_then(|session| {
                        let end_at = now_ms;
                        (end_at > session.start_utc_ms).then(|| AppSessionRecord {
                            record_id: deterministic_session_id(
                                &source_id,
                                "app_session",
                                &session.app.app_key,
                                session.start_utc_ms,
                            ),
                            source_id: source_id.clone(),
                            os: "windows".to_string(),
                            app_key: session.app.app_key.clone(),
                            app_name: session.app.app_name.clone(),
                            browser_family: session.app.browser_family.clone(),
                            window_title: session.window_title.clone(),
                            start_at: session.start_utc_ms,
                            end_at,
                            quality: 0,
                            is_continued: session.is_continued,
                        })
                    });
                let states = [
                    ("power", "sleep", sleep_since),
                    ("display", "off", display_off_since),
                    ("lock", "locked", lock_since),
                    ("presence", "away", away_since),
                ]
                .into_iter()
                .filter_map(|(state_kind, state, start)| {
                    let start_at = start.filter(|start| *start < now_ms)?;
                    Some(DeviceStateRecord {
                        record_id: deterministic_session_id(
                            &source_id,
                            "device_state",
                            &format!("{state_kind}:{state}"),
                            start_at,
                        ),
                        source_id: source_id.clone(),
                        state_kind: state_kind.to_string(),
                        state: state.to_string(),
                        start_at,
                        end_at: now_ms,
                        quality: 0,
                        is_continued: 0,
                    })
                })
                .collect();
                let _ = reply.send(ActivityTimelineLive { foreground, states });
            }
            CollectorCommand::FlushAndShutdown {
                utc_ms,
                mono_ms,
                done,
            } => {
                if let Some(prev) = open.take() {
                    close_and_persist(store, &source_id, prev, utc_ms, mono_ms, 0);
                } else {
                    let _ = store.clear_active_checkpoint(WIN_FOREGROUND_SLOT);
                }
                for (kind, state, start) in [
                    ("power", "sleep", sleep_since),
                    ("display", "off", display_off_since),
                    ("lock", "locked", lock_since),
                    ("presence", "away", away_since),
                ] {
                    if let Some(start) = start {
                        emit_state(store, &source_id, kind, state, start, utc_ms, 1);
                    }
                }
                if let Some(done) = done {
                    let _ = done.send(());
                }
                break;
            }
        }
    }
}

fn start_session_for_hwnd(
    resolver: &mut SessionResolver,
    hwnd: usize,
    utc_ms: i64,
    mono_ms: i64,
    is_continued: u8,
) -> Option<OpenSession> {
    if hwnd == 0 {
        return None;
    }
    let app = resolver.apps.resolve_hwnd(hwnd);
    if app.app_key == PROTECTED_APP_KEY {
        return Some(OpenSession {
            app,
            window_title: None,
            start_utc_ms: utc_ms,
            start_mono_ms: mono_ms,
            last_checkpoint_utc: utc_ms,
            is_continued,
            is_uipi_unobservable: true,
        });
    }
    let privacy = &resolver.privacy;
    let raw_title = if app.is_browser && privacy.rules().defaults.omit_browser_os_window_title {
        None
    } else {
        read_window_title(hwnd)
    };
    let san = privacy.sanitize_app(
        "windows",
        &app.app_key,
        raw_title.as_deref(),
        app.is_browser,
    );
    if san.dropped {
        return None;
    }
    // A checkpoint at start == end cannot be recovered. Keep short-lived
    // windows entirely in memory until the first checkpoint or a real close.
    Some(OpenSession {
        app,
        window_title: san.window_title,
        start_utc_ms: utc_ms,
        start_mono_ms: mono_ms,
        last_checkpoint_utc: utc_ms,
        is_continued,
        is_uipi_unobservable: false,
    })
}

fn persist_active_checkpoint(store: &LocalStore, source_id: &str, sess: &OpenSession) {
    if sess.is_uipi_unobservable {
        return;
    }
    let _ = store.save_active_checkpoint(&ActiveSessionCheckpoint {
        state_slot: WIN_FOREGROUND_SLOT.to_string(),
        source_id: source_id.to_string(),
        os: "windows".to_string(),
        kind: "app_session".to_string(),
        key: sess.app.app_key.clone(),
        display_name: sess.app.app_name.clone(),
        browser_family: sess.app.browser_family.clone(),
        window_title: sess.window_title.clone(),
        start_at: sess.start_utc_ms,
        last_checkpoint_at: sess.last_checkpoint_utc,
        quality: 0,
        is_continued: sess.is_continued,
    });
}

fn close_and_persist(
    store: &LocalStore,
    source_id: &str,
    session: OpenSession,
    end_utc_ms: i64,
    end_mono_ms: i64,
    base_quality: u8,
) {
    persist_session_progress(
        store,
        source_id,
        &session,
        end_utc_ms,
        end_mono_ms,
        base_quality,
        true,
    );
}

fn persist_session_progress(
    store: &LocalStore,
    source_id: &str,
    session: &OpenSession,
    end_utc_ms: i64,
    end_mono_ms: i64,
    base_quality: u8,
    clear_checkpoint: bool,
) {
    let mono_delta = (end_mono_ms - session.start_mono_ms).max(0);
    let wall_delta = end_utc_ms - session.start_utc_ms;

    // Monotonic clock verification against wall-clock jumps / NTP steps
    let (eff_end, quality) = if wall_delta <= 0 || (wall_delta - mono_delta).abs() > 5_000 {
        (session.start_utc_ms + mono_delta, base_quality.max(1))
    } else {
        (end_utc_ms, base_quality)
    };

    if eff_end - session.start_utc_ms < MIN_SESSION_MS {
        return;
    }

    let mut cur = session.start_utc_ms;
    let mut cont = session.is_continued;
    while cur < eff_end {
        let chunk_end = (cur + MAX_INTERVAL_MS).min(eff_end);
        if session.is_uipi_unobservable {
            // Honest UIPI collection gap rather than attributing time to a fake app
            let rec_id = deterministic_session_id(
                source_id,
                "collection_gap",
                "app:uipi_elevated_unobservable",
                cur,
            );
            let gap = IngestRecord::CollectionGap {
                record_id: rec_id,
                stream_kind: "app".to_string(),
                reason: "uipi_elevated_unobservable".to_string(),
                start_at: cur,
                end_at: chunk_end,
                quality: quality.max(1),
                is_continued: cont,
            };
            if store
                .enqueue_and_cache(source_id, "windows", None, &gap)
                .is_err()
            {
                return;
            }
        } else {
            let rec_id =
                deterministic_session_id(source_id, "app_session", &session.app.app_key, cur);
            let rec = IngestRecord::AppSession {
                record_id: rec_id,
                app_key: session.app.app_key.clone(),
                app_name: session.app.app_name.clone(),
                browser_family: session.app.browser_family.clone(),
                window_title: session.window_title.clone(),
                start_at: cur,
                end_at: chunk_end,
                quality,
                is_continued: cont,
            };
            if store
                .enqueue_and_cache(
                    source_id,
                    "windows",
                    session.app.browser_family.as_deref(),
                    &rec,
                )
                .is_err()
            {
                return;
            }
        }
        cur = chunk_end;
        cont = 1;
    }
    if clear_checkpoint && session.last_checkpoint_utc > session.start_utc_ms {
        let _ = store.clear_active_checkpoint(WIN_FOREGROUND_SLOT);
    }
}

fn emit_state(
    store: &LocalStore,
    source_id: &str,
    kind: &str,
    state: &str,
    start_at: i64,
    end_at: i64,
    quality: u8,
) {
    if end_at <= start_at {
        return;
    }
    let state_key = format!("{kind}:{state}");
    let mut cur = start_at;
    let mut cont = 0u8;
    while cur < end_at {
        let chunk_end = (cur + MAX_INTERVAL_MS).min(end_at);
        let rec_id = deterministic_session_id(source_id, "device_state", &state_key, cur);
        let rec = IngestRecord::DeviceState {
            record_id: rec_id,
            state_kind: kind.to_string(),
            state: state.to_string(),
            start_at: cur,
            end_at: chunk_end,
            quality,
            is_continued: cont,
        };
        let _ = store.enqueue_and_cache(source_id, "windows", None, &rec);
        cur = chunk_end;
        cont = 1;
    }
}

pub fn now_utc_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(windows)]
pub fn unbiased_mono_ms() -> i64 {
    use windows_sys::Win32::System::WindowsProgramming::QueryUnbiasedInterruptTime;
    let mut ticks_100ns: u64 = 0;
    unsafe {
        if QueryUnbiasedInterruptTime(&mut ticks_100ns) != 0 {
            return (ticks_100ns / 10_000) as i64;
        }
    }
    now_utc_ms()
}

#[cfg(not(windows))]
pub fn unbiased_mono_ms() -> i64 {
    now_utc_ms()
}

#[cfg(windows)]
fn current_foreground_hwnd() -> usize {
    use windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
    unsafe { GetForegroundWindow() as usize }
}

#[cfg(windows)]
fn read_window_title(hwnd_val: usize) -> Option<String> {
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::UI::WindowsAndMessaging::GetWindowTextW;
    if hwnd_val == 0 {
        return None;
    }
    let mut buf = [0u16; 512];
    let len = unsafe { GetWindowTextW(hwnd_val as HWND, buf.as_mut_ptr(), buf.len() as i32) };
    if len > 0 {
        Some(String::from_utf16_lossy(&buf[..len as usize]))
    } else {
        None
    }
}

#[cfg(not(windows))]
fn read_window_title(_hwnd_val: usize) -> Option<String> {
    None
}

#[cfg(windows)]
fn query_idle_ms() -> Option<u64> {
    use windows_sys::Win32::System::SystemInformation::GetTickCount64;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
    let mut lii = LASTINPUTINFO {
        cbSize: core::mem::size_of::<LASTINPUTINFO>() as u32,
        dwTime: 0,
    };
    unsafe {
        if GetLastInputInfo(&mut lii) == 0 {
            return None;
        }
        let now_tick = GetTickCount64() as u32;
        Some(now_tick.wrapping_sub(lii.dwTime) as u64)
    }
}

#[cfg(windows)]
fn is_display_required_held() -> bool {
    use windows_sys::Win32::System::Power::{
        CallNtPowerInformation, ES_DISPLAY_REQUIRED, SystemExecutionState,
    };
    let mut state: u32 = 0;
    let status = unsafe {
        CallNtPowerInformation(
            SystemExecutionState,
            core::ptr::null(),
            0,
            (&mut state as *mut u32) as *mut _,
            core::mem::size_of::<u32>() as u32,
        )
    };
    status == 0 && (state & ES_DISPLAY_REQUIRED) != 0
}

#[cfg(windows)]
fn run_win32_message_pump(
    tx: &Sender<CollectorCommand>,
    title: &[u16],
    background: bool,
    mut open_ui: impl FnMut(WindowsCollectorHandle),
) -> std::io::Result<()> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::System::Power::{
        DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS, POWERBROADCAST_SETTING,
        PowerRegisterSuspendResumeNotification, PowerUnregisterSuspendResumeNotification,
        RegisterPowerSettingNotification, UnregisterPowerSettingNotification,
    };
    use windows_sys::Win32::System::RemoteDesktop::{
        NOTIFY_FOR_THIS_SESSION, WTSRegisterSessionNotification, WTSUnRegisterSessionNotification,
    };
    use windows_sys::Win32::System::SystemServices::{
        GUID_SESSION_DISPLAY_STATUS, GUID_SESSION_USER_PRESENCE,
    };
    use windows_sys::Win32::UI::Accessibility::{HWINEVENTHOOK, SetWinEventHook, UnhookWinEvent};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        ChangeWindowMessageFilterEx, CreateWindowExW, DEVICE_NOTIFY_CALLBACK, DefWindowProcW,
        DestroyWindow, DispatchMessageW, EVENT_SYSTEM_DESKTOPSWITCH, EVENT_SYSTEM_FOREGROUND,
        GetMessageW, MSG, MSGFLT_ALLOW, PBT_APMRESUMEAUTOMATIC, PBT_APMSUSPEND,
        PBT_POWERSETTINGCHANGE, PostQuitMessage, RegisterClassW, RegisterWindowMessageW,
        TranslateMessage, WINEVENT_OUTOFCONTEXT, WM_CLOSE, WM_ENDSESSION, WM_POWERBROADCAST,
        WM_WTSSESSION_CHANGE, WNDCLASSW, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_POPUP,
        WTS_CONSOLE_DISCONNECT, WTS_REMOTE_DISCONNECT, WTS_SESSION_LOCK, WTS_SESSION_UNLOCK,
    };

    static TASKBAR_CREATED: OnceLock<u32> = OnceLock::new();

    unsafe extern "system" fn win_event_proc(
        _hook: HWINEVENTHOOK,
        event: u32,
        hwnd: HWND,
        _id_object: i32,
        _id_child: i32,
        _event_thread: u32,
        _event_time: u32,
    ) {
        if let Some(tx) = GLOBAL_TX.get() {
            let utc_ms = now_utc_ms();
            let mono_ms = unbiased_mono_ms();
            if event == EVENT_SYSTEM_FOREGROUND {
                let _ = tx.send(CollectorCommand::ForegroundChanged {
                    hwnd: hwnd as usize,
                    utc_ms,
                    mono_ms,
                });
            } else if event == EVENT_SYSTEM_DESKTOPSWITCH {
                let _ = tx.send(CollectorCommand::DesktopSwitched { utc_ms, mono_ms });
            }
        }
    }

    unsafe extern "system" fn suspend_resume_cb(
        _context: *const core::ffi::c_void,
        power_type: u32,
        _setting: *const core::ffi::c_void,
    ) -> u32 {
        if let Some(tx) = GLOBAL_TX.get() {
            let utc_ms = now_utc_ms();
            let mono_ms = unbiased_mono_ms();
            if power_type == PBT_APMSUSPEND {
                let _ = tx.send(CollectorCommand::PowerChanged {
                    awake: false,
                    utc_ms,
                    mono_ms,
                });
            } else if power_type == PBT_APMRESUMEAUTOMATIC {
                let _ = tx.send(CollectorCommand::PowerChanged {
                    awake: true,
                    utc_ms,
                    mono_ms,
                });
            }
        }
        0
    }

    unsafe extern "system" fn wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        if msg != 0 && TASKBAR_CREATED.get() == Some(&msg) {
            tray::icon(hwnd, true);
            return 0;
        }
        if let Some(tx) = GLOBAL_TX.get() {
            match msg {
                tray::CALLBACK => {
                    tray::click(hwnd, lparam as u32, tx);
                    return 0;
                }
                tray::SETTINGS_CHANGED => {
                    let _ = tx.send(CollectorCommand::SettingsChanged);
                    return 0;
                }
                WM_ENDSESSION if wparam != 0 => {
                    // Windows may terminate us as soon as this handler returns.
                    // WM_QUERYENDSESSION alone may still be cancelled.
                    let (done, ack) = mpsc::channel();
                    let _ = tx.send(CollectorCommand::FlushAndShutdown {
                        utc_ms: now_utc_ms(),
                        mono_ms: unbiased_mono_ms(),
                        done: Some(done),
                    });
                    let _ = ack.recv_timeout(Duration::from_secs(3));
                    unsafe { PostQuitMessage(0) };
                    return 0;
                }
                WM_CLOSE => {
                    unsafe { PostQuitMessage(0) };
                    return 0;
                }
                WM_WTSSESSION_CHANGE => {
                    let (utc_ms, mono_ms) = (now_utc_ms(), unbiased_mono_ms());
                    let ev = wparam as u32;
                    if ev == WTS_SESSION_LOCK
                        || ev == WTS_CONSOLE_DISCONNECT
                        || ev == WTS_REMOTE_DISCONNECT
                    {
                        let _ = tx.send(CollectorCommand::LockChanged {
                            locked: true,
                            utc_ms,
                            mono_ms,
                        });
                    } else if ev == WTS_SESSION_UNLOCK {
                        let _ = tx.send(CollectorCommand::LockChanged {
                            locked: false,
                            utc_ms,
                            mono_ms,
                        });
                    }
                }
                WM_POWERBROADCAST => {
                    let (utc_ms, mono_ms) = (now_utc_ms(), unbiased_mono_ms());
                    let ev = wparam as u32;
                    if ev == PBT_APMSUSPEND {
                        let _ = tx.send(CollectorCommand::PowerChanged {
                            awake: false,
                            utc_ms,
                            mono_ms,
                        });
                    } else if ev == PBT_APMRESUMEAUTOMATIC {
                        let _ = tx.send(CollectorCommand::PowerChanged {
                            awake: true,
                            utc_ms,
                            mono_ms,
                        });
                    } else if ev == PBT_POWERSETTINGCHANGE && lparam != 0 {
                        let guid_eq = |a: windows_sys::core::GUID, b: windows_sys::core::GUID| {
                            a.data1 == b.data1
                                && a.data2 == b.data2
                                && a.data3 == b.data3
                                && a.data4 == b.data4
                        };
                        let setting = unsafe { &*(lparam as *const POWERBROADCAST_SETTING) };
                        let val = setting.Data[0];
                        if guid_eq(setting.PowerSetting, GUID_SESSION_DISPLAY_STATUS) {
                            let state = match val {
                                0 => "off",
                                2 => "dimmed",
                                _ => "on",
                            };
                            let _ = tx.send(CollectorCommand::DisplayChanged {
                                state,
                                utc_ms,
                                mono_ms,
                            });
                        } else if guid_eq(setting.PowerSetting, GUID_SESSION_USER_PRESENCE) {
                            let _ = tx.send(CollectorCommand::PresenceChanged {
                                active: val == 0,
                                utc_ms,
                                mono_ms,
                            });
                        }
                    }
                }
                _ => {}
            }
        }
        unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
    }

    let taskbar_msg_name: Vec<u16> = OsStr::new("TaskbarCreated")
        .encode_wide()
        .chain(Some(0))
        .collect();

    unsafe {
        let hinst = GetModuleHandleW(core::ptr::null());
        let wc = WNDCLASSW {
            style: 0,
            lpfnWndProc: Some(wnd_proc),
            cbClsExtra: 0,
            cbWndExtra: 0,
            hInstance: hinst,
            hIcon: core::ptr::null_mut(),
            hCursor: core::ptr::null_mut(),
            hbrBackground: core::ptr::null_mut(),
            lpszMenuName: core::ptr::null(),
            lpszClassName: tray::CLASS,
        };
        RegisterClassW(&wc);

        // Hidden top-level HWND (never HWND_MESSAGE) so WM_ENDSESSION and broadcasts are received
        let hwnd = CreateWindowExW(
            WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
            tray::CLASS,
            title.as_ptr(),
            WS_POPUP,
            0,
            0,
            0,
            0,
            core::ptr::null_mut(),
            core::ptr::null_mut(),
            hinst,
            core::ptr::null(),
        );
        if hwnd.is_null() {
            return Err(std::io::Error::last_os_error());
        }

        // UIPI hardening: allow Explorer (Medium IL) TaskbarCreated broadcasts when running at HighestAvailable
        let taskbar_created = RegisterWindowMessageW(taskbar_msg_name.as_ptr());
        let _ = TASKBAR_CREATED.set(taskbar_created);
        for msg in [
            taskbar_created,
            tray::OPEN,
            tray::CALLBACK,
            tray::SETTINGS_CHANGED,
        ] {
            if msg != 0 {
                ChangeWindowMessageFilterEx(hwnd, msg, MSGFLT_ALLOW, core::ptr::null_mut());
            }
        }

        let hook_fg = SetWinEventHook(
            EVENT_SYSTEM_FOREGROUND,
            EVENT_SYSTEM_FOREGROUND,
            core::ptr::null_mut(),
            Some(win_event_proc),
            0,
            0,
            WINEVENT_OUTOFCONTEXT,
        );
        let hook_desk = SetWinEventHook(
            EVENT_SYSTEM_DESKTOPSWITCH,
            EVENT_SYSTEM_DESKTOPSWITCH,
            core::ptr::null_mut(),
            Some(win_event_proc),
            0,
            0,
            WINEVENT_OUTOFCONTEXT,
        );

        WTSRegisterSessionNotification(hwnd, NOTIFY_FOR_THIS_SESSION);
        let h_disp =
            RegisterPowerSettingNotification(hwnd as *mut _, &GUID_SESSION_DISPLAY_STATUS, 0);
        let h_pres =
            RegisterPowerSettingNotification(hwnd as *mut _, &GUID_SESSION_USER_PRESENCE, 0);

        let mut params = DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS {
            Callback: Some(suspend_resume_cb),
            Context: core::ptr::null_mut(),
        };
        let mut h_susp: *mut core::ffi::c_void = core::ptr::null_mut();
        PowerRegisterSuspendResumeNotification(
            DEVICE_NOTIFY_CALLBACK,
            (&mut params as *mut DEVICE_NOTIFY_SUBSCRIBE_PARAMETERS) as *mut _,
            &mut h_susp,
        );

        tray::icon(hwnd, true);
        if !background {
            open_ui(WindowsCollectorHandle { tx: tx.clone() });
        }
        let mut msg: MSG = core::mem::zeroed();
        while GetMessageW(&mut msg, core::ptr::null_mut(), 0, 0) > 0 {
            if msg.hwnd == hwnd && msg.message == tray::OPEN {
                open_ui(WindowsCollectorHandle { tx: tx.clone() });
                continue;
            }
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }

        tray::icon(hwnd, false);
        if !h_susp.is_null() {
            PowerUnregisterSuspendResumeNotification(h_susp as isize);
        }
        if h_disp != 0 {
            UnregisterPowerSettingNotification(h_disp);
        }
        if h_pres != 0 {
            UnregisterPowerSettingNotification(h_pres);
        }
        WTSUnRegisterSessionNotification(hwnd);
        if !hook_fg.is_null() {
            UnhookWinEvent(hook_fg);
        }
        if !hook_desk.is_null() {
            UnhookWinEvent(hook_desk);
        }
        DestroyWindow(hwnd);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn idle_worker_has_no_deadline_and_active_events_do_not_defer_checkpoints() {
        let mut schedule = Schedule::default();
        let now = Instant::now();
        schedule.update(now, false, false);
        assert!(schedule.sync.is_none() && schedule.checkpoint.is_none());
        schedule.update(now, true, false);
        schedule.update(now + Duration::from_secs(200), true, true);
        assert_eq!(schedule.checkpoint, Some(now + Duration::from_secs(300)));
        assert_eq!(schedule.sync, Some(now + Duration::from_secs(1100)));
        schedule.update(now, false, true);
        assert!(schedule.checkpoint.is_none());
        schedule.update(now, false, false);
        assert!(schedule.sync.is_none());
    }

    #[test]
    fn sync_wakes_for_progress_before_upload_and_pause_wakes_once() {
        let (_tx, rx) = mpsc::channel();
        let mut schedule = Schedule {
            checkpoint: Some(Instant::now() + Duration::from_secs(1)),
            sync: Some(Instant::now()),
            ..Schedule::default()
        };
        assert!(matches!(
            schedule.receive(&rx, None),
            Some(CollectorCommand::Checkpoint { .. })
        ));
        assert!(matches!(
            schedule.receive(&rx, None),
            Some(CollectorCommand::SyncDue)
        ));
        assert_eq!(schedule.quarter_hours, 1);
        assert!(matches!(
            schedule.receive(&rx, Some(now_utc_ms())),
            Some(CollectorCommand::SettingsChanged)
        ));
        assert!(schedule.sync.is_none() && schedule.checkpoint.is_none());
    }

    fn sample_session() -> OpenSession {
        OpenSession {
            app: ResolvedApp {
                app_key: "windows:exe:test.exe".into(),
                app_name: None,
                browser_family: None,
                is_browser: false,
            },
            window_title: None,
            start_utc_ms: 1000,
            start_mono_ms: 100,
            last_checkpoint_utc: 1000,
            is_continued: 0,
            is_uipi_unobservable: false,
        }
    }

    #[test]
    fn fleeting_windows_write_nothing_and_long_sessions_close_once() {
        let store = LocalStore::open_in_memory().unwrap();
        let before = store.conn().total_changes();
        close_and_persist(&store, "src", sample_session(), 1499, 599, 0);
        assert_eq!(before, store.conn().total_changes());
        let mut long = sample_session();
        long.last_checkpoint_utc = 301_000;
        persist_active_checkpoint(&store, "src", &long);
        persist_session_progress(&store, "src", &long, 301_000, 300_100, 0, false);
        assert!(
            store
                .load_active_checkpoint(WIN_FOREGROUND_SLOT)
                .unwrap()
                .is_some()
        );
        close_and_persist(&store, "src", long, 401_000, 400_100, 0);
        assert!(
            store
                .load_active_checkpoint(WIN_FOREGROUND_SLOT)
                .unwrap()
                .is_none()
        );
        let sessions = store.query_app_sessions(0, 500_000).unwrap();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].end_at, 401_000);
        assert_eq!(store.queue_counts().unwrap().0, 1);
    }

    #[test]
    fn sync_threshold_includes_metadata_and_excludes_quarantine() {
        let store = LocalStore::open_in_memory().unwrap();
        assert!(store.has_pending_at_least(0).unwrap());
        assert!(!store.has_pending_at_least(1).unwrap());
        close_and_persist(&store, "src", sample_session(), 1500, 600, 0);
        store
            .conn()
            .execute_batch(
                "
            INSERT INTO pending_mutations VALUES ('k', 'app_name', 1, '{}');
            INSERT INTO quarantine_logs VALUES ('r', 'app_session', 'err', '', 1, '{}');
        ",
            )
            .unwrap();
        assert!(store.has_pending_at_least(2).unwrap());
        assert!(!store.has_pending_at_least(3).unwrap());
    }

    #[test]
    fn wake_waits_for_the_network_and_coalesces_open_and_timer_events() {
        let store = LocalStore::open_in_memory().unwrap();
        let now = now_utc_ms();
        let mut schedule = Schedule {
            wake_sync: Some(Instant::now()),
            woke_at: now - 1,
            ..Schedule::default()
        };
        let (_tx, rx) = mpsc::channel();
        let mut events = vec![];
        for reason in [SyncReason::Open, SyncReason::Periodic] {
            schedule.request(&store, reason, &mut |r| events.push(r));
        }
        assert!(events.is_empty());
        assert!(matches!(
            schedule.receive(&rx, None),
            Some(CollectorCommand::WakeSync)
        ));
        Timing::load(&store).finish(&store, now - 100, false, true, false);
        schedule.request(&store, SyncReason::Wake, &mut |r| events.push(r));
        assert!(events.is_empty());
        assert!(schedule.wake_sync.is_some());
        schedule.wake_sync = None;
        // A successful manual sync during the wake delay covers this request.
        Timing::load(&store).finish(&store, now, true, true, true);
        schedule.request(&store, SyncReason::Wake, &mut |r| events.push(r));
        assert!(events.is_empty());
        schedule.woke_at = now + 1;
        schedule.request(&store, SyncReason::Wake, &mut |r| events.push(r));
        schedule.request(&store, SyncReason::Open, &mut |r| events.push(r));
        assert_eq!(events, [SyncReason::Wake]);
    }

    #[test]
    fn duplicate_power_notifications_and_repeated_opens_start_only_one_transfer() {
        let store = LocalStore::open_in_memory().unwrap();
        store.set_kv("ingest_endpoint", "https://test").unwrap();
        close_and_persist(&store, "src", sample_session(), 2000, 1100, 0);
        let (tx, rx) = mpsc::channel();
        let now = now_utc_ms();
        let power = |awake| CollectorCommand::PowerChanged {
            awake,
            utc_ms: if awake { now } else { now - 1000 },
            mono_ms: 0,
        };
        let lock = CollectorCommand::LockChanged {
            locked: true,
            utc_ms: now - 2000,
            mono_ms: 0,
        };
        let finished = |reason| CollectorCommand::SyncFinished {
            reason,
            success: true,
        };
        for cmd in [
            CollectorCommand::DashboardShown,
            CollectorCommand::DashboardShown,
            finished(SyncReason::Open),
            lock.clone(),
            finished(SyncReason::Lock),
            lock,
            power(false),
            finished(SyncReason::Suspend),
            power(false),
            power(true),
            power(true),
            CollectorCommand::DashboardShown,
            CollectorCommand::FlushAndShutdown {
                utc_ms: now,
                mono_ms: 0,
                done: None,
            },
        ] {
            tx.send(cmd).unwrap();
        }
        let mut events = vec![];
        run_worker_loop(&store, "src".into(), rx, |r| events.push(r));
        assert_eq!(
            events,
            [SyncReason::Open, SyncReason::Lock, SyncReason::Suspend]
        );
        let states = store.query_device_states(now - 5000, now + 1).unwrap();
        assert_eq!(states.iter().filter(|s| s.state == "sleep").count(), 1);
    }

    #[test]
    fn paused_worker_handles_resume_snapshots_and_ordered_shutdown() {
        let store = LocalStore::open_in_memory().unwrap();
        let now = now_utc_ms();
        store.set_pause(now - 5000, None).unwrap();
        let (tx, rx) = mpsc::channel();
        let (reply, live) = mpsc::channel();
        let (done, ack) = mpsc::channel();
        for cmd in [
            CollectorCommand::LockChanged {
                locked: true,
                utc_ms: now - 2000,
                mono_ms: 0,
            },
            CollectorCommand::Resume,
            CollectorCommand::ActivitySnapshot(reply),
            CollectorCommand::SyncDue,
            CollectorCommand::FlushAndShutdown {
                utc_ms: now,
                mono_ms: 2000,
                done: Some(done),
            },
        ] {
            tx.send(cmd).unwrap();
        }
        drop(tx);
        run_worker_loop(&store, "src".into(), rx, |_| panic!("unconfigured sync"));
        assert!(!store.get_pause_state().unwrap().is_paused);
        let snapshot = live.try_recv().unwrap();
        assert!(snapshot.foreground.is_none());
        assert_eq!(snapshot.states[0].state, "locked");
        ack.try_recv().unwrap();
        let states = store.query_device_states(now - 5000, now + 1).unwrap();
        assert_eq!((states[0].start_at, states[0].end_at), (now - 2000, now));
    }
}
