use pastracker_core::LocalStore;
use serde::{Deserialize, Serialize};

const COOLDOWN_MS: i64 = 300_000;
pub(crate) const RETRY_MS: i64 = 60_000;
const TIMING_KEY: &str = "windows_sync_timing";

fn recent(at: i64, now: i64, duration: i64) -> bool {
    at > 0 && at <= now && now - at < duration
}

// One byte on the inherited pipe. No endpoints, credentials or history in IPC.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum SyncReason {
    Periodic = 1,
    Open = 2,
    Lock = 3,
    Suspend = 4,
    Wake = 5,
}

impl SyncReason {
    pub fn from_byte(value: u8) -> Option<Self> {
        [
            Self::Periodic,
            Self::Open,
            Self::Lock,
            Self::Suspend,
            Self::Wake,
        ]
        .into_iter()
        .find(|reason| *reason as u8 == value)
    }

    pub fn upload_only(self) -> bool {
        matches!(self, Self::Lock | Self::Suspend)
    }
}

#[derive(Default, Serialize, Deserialize)]
pub(crate) struct Timing {
    endpoint: String,
    full: i64,
    upload: i64,
    failed: i64,
}

impl Timing {
    pub fn load(store: &LocalStore) -> Self {
        let endpoint = crate::win_events::cloud_endpoint(store).unwrap_or_default();
        store
            .get_kv(TIMING_KEY)
            .ok()
            .flatten()
            .and_then(|s| serde_json::from_str::<Self>(&s).ok())
            .filter(|t| t.endpoint == endpoint)
            .unwrap_or_else(|| Self {
                endpoint,
                ..Self::default()
            })
    }

    pub fn allows(&self, store: &LocalStore, reason: SyncReason, now: i64) -> bool {
        if recent(self.failed, now, RETRY_MS) {
            return false;
        }
        match reason {
            SyncReason::Open | SyncReason::Periodic => !recent(self.full, now, COOLDOWN_MS),
            SyncReason::Wake => true,
            SyncReason::Lock | SyncReason::Suspend => {
                (reason == SyncReason::Suspend || !self.upload_recent(now))
                    && store
                        .conn()
                        .query_row("SELECT EXISTS(SELECT 1 FROM pending_logs)", [], |r| {
                            r.get(0)
                        })
                        .unwrap_or(false)
            }
        }
    }

    pub fn upload_recent(&self, now: i64) -> bool {
        recent(self.upload, now, COOLDOWN_MS)
    }

    pub fn completed_since(&self, since: i64, now: i64) -> bool {
        self.full >= since && self.full <= now
    }

    // Called while holding the same cross-process lock as the HTTP exchange.
    // A partially applied pull is useful to the UI, but is not a completed sync.
    pub fn finish(mut self, store: &LocalStore, now: i64, full: bool, upload: bool, success: bool) {
        if success {
            self.failed = 0;
            if full {
                self.full = now;
            }
            if upload {
                self.upload = now;
            }
        } else {
            self.failed = now;
        }
        if let Ok(value) = serde_json::to_string(&self) {
            let _ = store.set_kv(TIMING_KEY, &value);
        }
    }
}

// Read the OS hint locally. Unknown and LAN-only connectivity can still reach
// self-hosted endpoints, so only suppress requests when definitely offline.
#[cfg(all(windows, not(test)))]
pub(crate) fn offline() -> bool {
    use windows_sys::Win32::NetworkManagement::IpHelper::GetNetworkConnectivityHint;
    use windows_sys::Win32::Networking::WinSock::{
        NL_NETWORK_CONNECTIVITY_HINT, NetworkConnectivityLevelHintNone,
    };
    unsafe {
        let mut hint: NL_NETWORK_CONNECTIVITY_HINT = std::mem::zeroed();
        GetNetworkConnectivityHint(&mut hint) == 0
            && hint.ConnectivityLevel == NetworkConnectivityLevelHintNone
    }
}

#[cfg(any(not(windows), test))]
pub(crate) fn offline() -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use SyncReason::*;

    #[test]
    fn successful_full_sync_cools_reopens_until_five_minutes_and_is_endpoint_scoped() {
        let store = LocalStore::open_in_memory().unwrap();
        let now = 1_000_000;
        store.set_kv("ingest_endpoint", "https://first").unwrap();
        Timing::load(&store).finish(&store, now, true, true, true);
        for reason in [Open, Periodic] {
            let t = Timing::load(&store);
            assert!(!t.allows(&store, reason, now + 299_999));
            assert!(t.allows(&store, reason, now + 300_000));
            assert!(t.allows(&store, reason, now - 1));
        }
        store.set_kv("ingest_endpoint", "https://second").unwrap();
        assert!(Timing::load(&store).allows(&store, Open, now + 1));
    }

    #[test]
    fn lock_needs_logs_and_does_not_suppress_pull_or_last_chance_suspend() {
        let store = LocalStore::open_in_memory().unwrap();
        let now = 1_000_000;
        store
            .conn()
            .execute_batch("INSERT INTO pending_mutations VALUES ('k','app_name',1,'{}')")
            .unwrap();
        let t = Timing::load(&store);
        assert!(!t.allows(&store, Lock, now));
        assert!(!t.allows(&store, Suspend, now));
        store
            .conn()
            .execute_batch(
                "INSERT INTO pending_logs (record_id,kind,timestamp_ms,schema_version,payload_json)
             VALUES ('id','app_session',1,1,'{}')",
            )
            .unwrap();
        assert!(t.allows(&store, Lock, now));
        t.finish(&store, now, false, true, true);
        let t = Timing::load(&store);
        assert!(!t.allows(&store, Lock, now + 299_999));
        assert!(t.allows(&store, Lock, now + 300_000));
        assert!(t.allows(&store, Suspend, now + 1));
        assert!(t.allows(&store, Open, now + 1));
        t.finish(&store, now + 2, true, true, false);
        let t = Timing::load(&store);
        for reason in [Open, Periodic, Wake, Suspend] {
            assert!(!t.allows(&store, reason, now + 60_001));
            assert!(t.allows(&store, reason, now + 60_002));
            assert_eq!(SyncReason::from_byte(reason as u8), Some(reason));
        }
        assert_eq!(SyncReason::from_byte(0), None);
    }
}
