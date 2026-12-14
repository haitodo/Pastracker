use sha2::{Digest, Sha256};
use uuid::Uuid;

/// Deterministic UUIDv5 record_id anchored to a source UUID namespace.
pub fn deterministic_record_id(source_id: &str, name: &str) -> String {
    let ns = Uuid::parse_str(source_id).unwrap_or(Uuid::NAMESPACE_URL);
    Uuid::new_v5(&ns, name.as_bytes()).to_string()
}

/// Start-time-anchored deterministic session ID:
/// Checkpoints and final session closures for the same `(source_id, kind, key, start_at)`
/// share a single `record_id`, enabling zero-fragmentation Upsert-Supersede in SQLite & D1.
pub fn deterministic_session_id(
    source_id: &str,
    kind: &str,
    entity_key: &str,
    start_at: i64,
) -> String {
    deterministic_record_id(source_id, &format!("{kind}:{entity_key}:{start_at}"))
}

/// Time-ordered UUIDv7 for batch IDs and non-deterministic IDs.
pub fn new_batch_id() -> String {
    Uuid::now_v7().to_string()
}

pub fn new_uuid_v4() -> String {
    Uuid::new_v4().to_string()
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn record_id_is_deterministic() {
        let ns = "0193a000-1111-7000-8000-000000000001";
        let a = deterministic_record_id(ns, "app_session:code.exe:1000:2000");
        let b = deterministic_record_id(ns, "app_session:code.exe:1000:2000");
        let c = deterministic_record_id(ns, "app_session:code.exe:1000:2001");
        assert_eq!(a, b);
        assert_ne!(a, c);
    }

    #[test]
    fn session_id_anchors_on_start_at_for_upsert_supersede() {
        let ns = "0193a000-1111-7000-8000-000000000001";
        let cp = deterministic_session_id(ns, "app_session", "code.exe", 100_000);
        let closed = deterministic_session_id(ns, "app_session", "code.exe", 100_000);
        let next = deterministic_session_id(ns, "app_session", "code.exe", 200_000);
        assert_eq!(cp, closed);
        assert_ne!(cp, next);
    }
}
