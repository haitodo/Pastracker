use std::collections::HashMap;
use std::path::Path;

use percent_encoding::percent_decode_str;
use rusqlite::{params, Connection, OptionalExtension};

pub(crate) fn url_text_matches_query(url: &str, q_lower: &str) -> bool {
    if url.to_lowercase().contains(q_lower) {
        return true;
    }
    let plus_expanded = if let Some((base, q)) = url.split_once('?') {
        format!("{base}?{}", q.replace('+', " "))
    } else {
        url.to_string()
    };
    let decoded = percent_decode_str(&plus_expanded).decode_utf8_lossy();
    decoded.to_lowercase().contains(q_lower)
}

mod app_catalog;
pub use app_catalog::LocalAppIconRow;
use app_catalog::NameSource;
use crate::app_names::{AppNameResolver, matches_app_query, observed_name};
use crate::id::{deterministic_record_id, deterministic_session_id};
use crate::models::*;
use crate::presets::{
    app_preset, default_categories, detect_browser_family, deterministic_brand_color, domain_preset,
};
use crate::privacy::PrivacyEngine;
use crate::sync::{DecryptedPullDelta, PendingMetaMutationRow};

const LOCAL_DB_SCHEMA_VERSION: i32 = 12;
pub const LOCAL_CACHE_RETENTION_MS: i64 = 30 * 86_400_000;
pub const LIVE_WEB_SESSION_STALE_MS: i64 = 390_000; // 6.5m cap (5m MV3 checkpoint + 90s grace)
pub const MAX_CACHED_PSTA_BYTES: i64 = 32 * 1024 * 1024; // 32 MB local LRU cache for cold PSTA v1 blobs

/// Source ID, optional browser family and records waiting for assignment.
pub type PendingSourceBatch = (String, Option<String>, Vec<IngestRecord>);
/// Batch ID, source ID, optional browser family and records to retry.
pub type InflightBatch = (String, String, Option<String>, Vec<IngestRecord>);

pub struct LocalStore {
    conn: Connection,
}

impl LocalStore {
    pub fn open<P: AsRef<Path>>(path: P) -> rusqlite::Result<Self> {
        let conn = Connection::open(path)?;
        Self::init(conn)
    }

    pub fn open_in_memory() -> rusqlite::Result<Self> {
        let conn = Connection::open_in_memory()?;
        Self::init(conn)
    }

    fn init(conn: Connection) -> rusqlite::Result<Self> {
        conn.execute_batch(
            "
            PRAGMA busy_timeout = 5000;
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
            PRAGMA journal_size_limit = 1048576;
            PRAGMA foreign_keys = ON;
            PRAGMA temp_store = MEMORY;
            PRAGMA cache_size = -2000;
            PRAGMA mmap_size = 0;
            PRAGMA auto_vacuum = INCREMENTAL;
            ",
        )?;

        let ver: i32 = conn.query_row("PRAGMA user_version;", [], |r| r.get(0))?;
        if ver < LOCAL_DB_SCHEMA_VERSION {
            let tx = rusqlite::Transaction::new_unchecked(
                &conn,
                rusqlite::TransactionBehavior::Immediate,
            )?;
            // Another process (e.g. the native messaging host) can open the file concurrently.
            let ver: i32 = tx.query_row("PRAGMA user_version", [], |r| r.get(0))?;
            if ver < LOCAL_DB_SCHEMA_VERSION {
                Self::migrate(&tx, ver)?;
                tx.pragma_update(None, "user_version", LOCAL_DB_SCHEMA_VERSION)?;
            }
            tx.commit()?;
        }

        let store = Self { conn };
        store.conn.create_scalar_function(
            "history_url",
            1,
            rusqlite::functions::FunctionFlags::SQLITE_UTF8
                | rusqlite::functions::FunctionFlags::SQLITE_DETERMINISTIC,
            |ctx| {
                let raw = ctx.get::<String>(0)?;
                Ok(crate::web_history::canonical_url(&raw).into_owned())
            },
        )?;
        store.ensure_default_categories()?;
        Ok(store)
    }

    fn migrate(tx: &rusqlite::Transaction<'_>, ver: i32) -> rusqlite::Result<()> {
        if ver > 0 && ver < 9 {
            tx.execute_batch(
                "
                DROP TABLE IF EXISTS sync_state;
                DROP TABLE IF EXISTS pending_logs;
                DROP TABLE IF EXISTS local_browser_sources;
                DROP TABLE IF EXISTS pending_mutations;
                DROP TABLE IF EXISTS quarantine_logs;
                DROP TABLE IF EXISTS active_states;
                DROP TABLE IF EXISTS paused_intervals;
                DROP TABLE IF EXISTS app_metadata_cache;
                DROP TABLE IF EXISTS categories;
                DROP TABLE IF EXISTS apps_meta;
                DROP TABLE IF EXISTS app_custom_names;
                DROP TABLE IF EXISTS domains_meta;
                DROP TABLE IF EXISTS cached_app_sessions;
                DROP TABLE IF EXISTS cached_web_sessions;
                DROP TABLE IF EXISTS cached_web_visits;
                DROP TABLE IF EXISTS cached_device_states;
                DROP TABLE IF EXISTS cached_collection_gaps;
                DROP TABLE IF EXISTS timeline_block_notes;
                DROP TABLE IF EXISTS daily_goals;
                DROP TABLE IF EXISTS local_tombstones;
                ",
            )?;
        }
        tx.execute_batch(
                "
                CREATE TABLE IF NOT EXISTS sync_state (
                    key   TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                ) WITHOUT ROWID;

                CREATE TABLE IF NOT EXISTS pending_logs (
                    record_id         TEXT PRIMARY KEY,
                    kind              TEXT NOT NULL,
                    timestamp_ms      INTEGER NOT NULL,
                    schema_version    INTEGER NOT NULL,
                    assigned_batch_id TEXT NULL,
                    payload_json      TEXT NOT NULL,
                    source_id         TEXT NULL,
                    browser_family    TEXT NULL
                ) WITHOUT ROWID;
                CREATE INDEX IF NOT EXISTS idx_pending_batch ON pending_logs(assigned_batch_id, timestamp_ms);

                CREATE TABLE IF NOT EXISTS local_browser_sources (
                    source_id       TEXT PRIMARY KEY,
                    browser_family  TEXT NOT NULL,
                    name            TEXT NOT NULL,
                    first_linked_at INTEGER NOT NULL,
                    last_seen_at    INTEGER NOT NULL,
                    last_through_at INTEGER NOT NULL DEFAULT 0,
                    total_ingested  INTEGER NOT NULL DEFAULT 0
                ) WITHOUT ROWID;

                CREATE TABLE IF NOT EXISTS pending_mutations (
                    mutation_key TEXT PRIMARY KEY,
                    entity_kind  TEXT NOT NULL,
                    updated_at   INTEGER NOT NULL,
                    payload_json TEXT NOT NULL
                ) WITHOUT ROWID;

                CREATE TABLE IF NOT EXISTS quarantine_logs (
                    record_id      TEXT PRIMARY KEY,
                    kind           TEXT NOT NULL,
                    error_code     TEXT NOT NULL,
                    error_message  TEXT NOT NULL,
                    quarantined_at INTEGER NOT NULL,
                    payload_json   TEXT NOT NULL
                ) WITHOUT ROWID;

                CREATE TABLE IF NOT EXISTS active_states (
                    state_slot         TEXT PRIMARY KEY,
                    source_id          TEXT NOT NULL,
                    payload_json       TEXT NOT NULL,
                    start_at           INTEGER NOT NULL,
                    last_checkpoint_at INTEGER NOT NULL
                ) WITHOUT ROWID;

                CREATE TABLE IF NOT EXISTS paused_intervals (
                    start_at INTEGER NOT NULL,
                    end_at   INTEGER NOT NULL,
                    PRIMARY KEY (start_at, end_at)
                ) WITHOUT ROWID;

                CREATE TABLE IF NOT EXISTS app_metadata_cache (
                    app_key        TEXT PRIMARY KEY,
                    os             TEXT NOT NULL,
                    app_name       TEXT NOT NULL,
                    name_source    INTEGER NOT NULL DEFAULT 1,
                    browser_family TEXT NULL,
                    brand_color    TEXT NULL,
                    resolved_at    INTEGER NOT NULL,
                    is_uninstalled INTEGER NOT NULL DEFAULT 0
                ) WITHOUT ROWID;

                CREATE TABLE IF NOT EXISTS categories (
                    category_id TEXT PRIMARY KEY,
                    name        TEXT NOT NULL,
                    subtitle    TEXT NOT NULL DEFAULT '',
                    color_hex   TEXT NOT NULL,
                    role        TEXT NOT NULL DEFAULT 'neutral',
                    sort_order  INTEGER NOT NULL DEFAULT 0,
                    is_system   INTEGER NOT NULL DEFAULT 0,
                    is_deleted  INTEGER NOT NULL DEFAULT 0,
                    updated_at  INTEGER NOT NULL
                ) WITHOUT ROWID;

                CREATE TABLE IF NOT EXISTS apps_meta (
                    app_key           TEXT PRIMARY KEY,
                    os                TEXT NOT NULL,
                    category          INTEGER NOT NULL DEFAULT 0,
                    category_id       TEXT NULL,
                    category_source   INTEGER NOT NULL DEFAULT 0,
                    brand_color       TEXT NULL,
                    updated_at        INTEGER NOT NULL
                ) WITHOUT ROWID;

                CREATE TABLE IF NOT EXISTS app_custom_names (
                    app_key           TEXT PRIMARY KEY,
                    custom_name       TEXT NULL,
                    name_updated_at   INTEGER NOT NULL
                ) WITHOUT ROWID;

                CREATE TABLE IF NOT EXISTS app_icons (
                    app_key     TEXT PRIMARY KEY,
                    os          TEXT NOT NULL,
                    png_bytes   BLOB NOT NULL,
                    icon_hash   TEXT NOT NULL,
                    updated_at  INTEGER NOT NULL,
                    synced_hash TEXT NULL
                ) WITHOUT ROWID;

                -- Extraction attempts are local. Never advance the synced image version
                -- just because we checked the same image or could not read the app.
                CREATE TABLE IF NOT EXISTS app_icon_checks (
                    app_key     TEXT PRIMARY KEY,
                    checked_at  INTEGER NOT NULL,
                    local_hash  TEXT NULL,
                    failure     TEXT NULL
                ) WITHOUT ROWID;

                CREATE TABLE IF NOT EXISTS domains_meta (
                    domain            TEXT PRIMARY KEY,
                    display_name      TEXT NULL,
                    category          INTEGER NOT NULL DEFAULT 0,
                    category_id       TEXT NULL,
                    category_source   INTEGER NOT NULL DEFAULT 0,
                    brand_color       TEXT NULL,
                    updated_at        INTEGER NOT NULL
                ) WITHOUT ROWID;

                -- 30-day local hot cache for <1.0ms offline analytics views (local + remote pulled)
                CREATE TABLE IF NOT EXISTS cached_app_sessions (
                    source_id      TEXT NOT NULL,
                    start_at       INTEGER NOT NULL,
                    record_id      TEXT NOT NULL,
                    end_at         INTEGER NOT NULL,
                    os             TEXT NOT NULL,
                    app_key        TEXT NOT NULL,
                    app_name       TEXT NULL,
                    browser_family TEXT NULL,
                    window_title   TEXT NULL,
                    quality        INTEGER NOT NULL DEFAULT 0,
                    is_continued   INTEGER NOT NULL DEFAULT 0,
                    PRIMARY KEY (source_id, start_at, record_id)
                ) WITHOUT ROWID;

                CREATE TABLE IF NOT EXISTS cached_web_sessions (
                    source_id      TEXT NOT NULL,
                    start_at       INTEGER NOT NULL,
                    record_id      TEXT NOT NULL,
                    end_at         INTEGER NOT NULL,
                    browser_family TEXT NULL,
                    url            TEXT NOT NULL,
                    domain         TEXT NOT NULL,
                    title          TEXT NULL,
                    quality        INTEGER NOT NULL DEFAULT 0,
                    is_continued   INTEGER NOT NULL DEFAULT 0,
                    PRIMARY KEY (source_id, start_at, record_id)
                ) WITHOUT ROWID;

                CREATE TABLE IF NOT EXISTS cached_web_visits (
                    source_id       TEXT NOT NULL,
                    visited_at      INTEGER NOT NULL,
                    record_id       TEXT NOT NULL,
                    url             TEXT NOT NULL,
                    domain          TEXT NOT NULL,
                    title           TEXT NULL,
                    origin_kind     INTEGER NOT NULL DEFAULT 0,
                    origin_visit_id TEXT NULL,
                    PRIMARY KEY (source_id, visited_at, record_id)
                ) WITHOUT ROWID;
                CREATE INDEX IF NOT EXISTS idx_cached_visits_time ON cached_web_visits(visited_at DESC, domain);

                CREATE TABLE IF NOT EXISTS cached_device_states (
                    source_id    TEXT NOT NULL,
                    start_at     INTEGER NOT NULL,
                    record_id    TEXT NOT NULL,
                    end_at       INTEGER NOT NULL,
                    state_kind   TEXT NOT NULL,
                    state        TEXT NOT NULL,
                    quality      INTEGER NOT NULL DEFAULT 0,
                    is_continued INTEGER NOT NULL DEFAULT 0,
                    PRIMARY KEY (source_id, start_at, record_id)
                ) WITHOUT ROWID;

                CREATE TABLE IF NOT EXISTS cached_collection_gaps (
                    source_id    TEXT NOT NULL,
                    start_at     INTEGER NOT NULL,
                    record_id    TEXT NOT NULL,
                    end_at       INTEGER NOT NULL,
                    stream_kind  TEXT NOT NULL,
                    reason       TEXT NOT NULL,
                    quality      INTEGER NOT NULL DEFAULT 2,
                    is_continued INTEGER NOT NULL DEFAULT 0,
                    PRIMARY KEY (source_id, start_at, record_id)
                ) WITHOUT ROWID;

                -- 32 MB LRU cache for downloaded cold R2 PSTA v1 binary partitions
                CREATE TABLE IF NOT EXISTS cached_psta_blobs (
                    manifest_id      TEXT PRIMARY KEY,
                    sha256_hex       TEXT NOT NULL,
                    byte_size        INTEGER NOT NULL,
                    last_accessed_at INTEGER NOT NULL,
                    data             BLOB NOT NULL
                ) WITHOUT ROWID;
                CREATE INDEX IF NOT EXISTS idx_cached_psta_lru ON cached_psta_blobs(last_accessed_at ASC);
                ",
            )?;
        // Older clients may have progressed past an icon delta without storing it.
        if ver >= 9 {
            tx.execute("INSERT OR REPLACE INTO sync_state VALUES ('replay_icon_meta', '1')", [])?;
        }
        Ok(())
    }

    fn ensure_default_categories(&self) -> rusqlite::Result<()> {
        let count: i64 = self
            .conn
            .query_row("SELECT COUNT(*) FROM categories WHERE is_deleted = 0", [], |r| {
                r.get(0)
            })?;
        if count > 0 {
            return Ok(());
        }
        let tx = self.conn.unchecked_transaction()?;
        for cat in default_categories() {
            tx.execute(
                "INSERT OR IGNORE INTO categories
                   (category_id, name, subtitle, color_hex, role, sort_order, is_system, is_deleted, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, 0)",
                params![
                    cat.id,
                    cat.name,
                    cat.subtitle,
                    cat.color_hex,
                    cat.role.as_str(),
                    cat.sort_order,
                    i32::from(cat.is_system),
                ],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Hybrid Logical Timestamp (HLC) monotonic generator:
    /// Guarantees strictly increasing `updated_at` across rapid same-ms edits or NTP backward steps.
    pub fn next_hlc_timestamp(&self, now_ms: i64) -> rusqlite::Result<i64> {
        let last: i64 = self
            .get_kv("last_hlc_ms")?
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(0);
        let next = now_ms.max(last + 1);
        self.set_kv("last_hlc_ms", &next.to_string())?;
        Ok(next)
    }

    fn witness_hlc_tx(tx: &rusqlite::Transaction<'_>, observed_ms: i64) -> rusqlite::Result<()> {
        let cur: i64 = tx
            .query_row(
                "SELECT value FROM sync_state WHERE key = 'last_hlc_ms'",
                [],
                |r| r.get::<_, String>(0),
            )
            .optional()?
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(0);
        if observed_ms > cur {
            tx.execute(
                "INSERT INTO sync_state (key, value) VALUES ('last_hlc_ms', ?1)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                [observed_ms.to_string()],
            )?;
        }
        Ok(())
    }

    fn queue_mutation_tx(
        tx: &rusqlite::Transaction<'_>,
        mutation_key: &str,
        entity_kind: &str,
        updated_at: i64,
        payload_json: &str,
    ) -> rusqlite::Result<()> {
        tx.execute(
            "INSERT INTO pending_mutations (mutation_key, entity_kind, updated_at, payload_json)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(mutation_key) DO UPDATE SET
               entity_kind = excluded.entity_kind,
               updated_at = excluded.updated_at,
               payload_json = excluded.payload_json",
            params![mutation_key, entity_kind, updated_at, payload_json],
        )?;
        Ok(())
    }

    // ---------- Customizable Categories ----------

    pub fn list_categories(&self) -> rusqlite::Result<Vec<CategoryDef>> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT category_id, name, subtitle, color_hex, role, sort_order, is_system
             FROM categories
             WHERE is_deleted = 0
             ORDER BY sort_order ASC, category_id ASC",
        )?;
        let rows = stmt
            .query_map([], |r| {
                let role_s: String = r.get(4)?;
                let is_sys: i32 = r.get(6)?;
                Ok(CategoryDef {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    subtitle: r.get(2)?,
                    color_hex: r.get(3)?,
                    role: CategoryRole::parse(&role_s),
                    sort_order: r.get(5)?,
                    is_system: is_sys != 0,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        if rows.is_empty() {
            Ok(default_categories())
        } else {
            Ok(rows)
        }
    }

    pub fn load_categories_map(&self) -> rusqlite::Result<HashMap<String, CategoryDef>> {
        Ok(self
            .list_categories()?
            .into_iter()
            .map(|c| (c.id.clone(), c))
            .collect())
    }

    pub fn upsert_category(&self, def: &CategoryDef, now_ms: i64) -> rusqlite::Result<()> {
        let clean_name = def.name.trim();
        if clean_name.is_empty() {
            return Ok(());
        }
        let hlc_ts = self.next_hlc_timestamp(now_ms)?;
        let color = if def.color_hex.starts_with('#') && def.color_hex.len() == 7 {
            def.color_hex.clone()
        } else {
            "#64748B".to_string()
        };
        let tx = self.conn.unchecked_transaction()?;
        tx.execute(
            "INSERT INTO categories
               (category_id, name, subtitle, color_hex, role, sort_order, is_system, is_deleted, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, ?8)
             ON CONFLICT(category_id) DO UPDATE SET
               name = excluded.name,
               subtitle = excluded.subtitle,
               color_hex = excluded.color_hex,
               role = excluded.role,
               sort_order = excluded.sort_order,
               is_deleted = 0,
               updated_at = excluded.updated_at",
            params![
                def.id,
                clean_name,
                def.subtitle.trim(),
                color,
                def.role.as_str(),
                def.sort_order,
                i32::from(def.is_system),
                hlc_ts
            ],
        )?;
        let payload = serde_json::json!({
            "id": def.id,
            "name": clean_name,
            "subtitle": def.subtitle.trim(),
            "color_hex": color,
            "role": def.role.as_str(),
            "sort_order": def.sort_order,
            "is_system": def.is_system,
            "is_deleted": false,
            "updated_at": hlc_ts,
        })
        .to_string();
        Self::queue_mutation_tx(&tx, &format!("cat:{}", def.id), "category", hlc_ts, &payload)?;
        tx.commit()?;
        Ok(())
    }

    pub fn delete_category(&self, category_id: &str, now_ms: i64) -> rusqlite::Result<bool> {
        if category_id == "other" {
            return Ok(false);
        }
        let existing: Option<(String, String, String, String, i32, i32)> = self
            .conn
            .query_row(
                "SELECT name, subtitle, color_hex, role, sort_order, is_system
                 FROM categories WHERE category_id = ?1 AND is_deleted = 0",
                [category_id],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                    ))
                },
            )
            .optional()?;
        let Some((name, subtitle, color_hex, role, sort_order, is_sys)) = existing else {
            return Ok(false);
        };
        if is_sys != 0 {
            return Ok(false);
        }
        let hlc_ts = self.next_hlc_timestamp(now_ms)?;
        let tx = self.conn.unchecked_transaction()?;
        tx.execute(
            "UPDATE apps_meta SET category_id = 'other', category = 0, updated_at = ?2 WHERE category_id = ?1",
            params![category_id, hlc_ts],
        )?;
        tx.execute(
            "UPDATE domains_meta SET category_id = 'other', category = 0, updated_at = ?2 WHERE category_id = ?1",
            params![category_id, hlc_ts],
        )?;
        let updated = tx.execute(
            "UPDATE categories SET is_deleted = 1, updated_at = ?2 WHERE category_id = ?1",
            params![category_id, hlc_ts],
        )?;
        let payload = serde_json::json!({
            "id": category_id,
            "name": name,
            "subtitle": subtitle,
            "color_hex": color_hex,
            "role": role,
            "sort_order": sort_order,
            "is_system": false,
            "is_deleted": true,
            "updated_at": hlc_ts,
        })
        .to_string();
        Self::queue_mutation_tx(&tx, &format!("cat:{category_id}"), "category", hlc_ts, &payload)?;
        tx.commit()?;
        Ok(updated > 0)
    }

    pub fn reorder_categories(&self, ordered_ids: &[String], now_ms: i64) -> rusqlite::Result<()> {
        let hlc_ts = self.next_hlc_timestamp(now_ms)?;
        let current = self.load_categories_map()?;
        let tx = self.conn.unchecked_transaction()?;
        for (idx, id) in ordered_ids.iter().enumerate() {
            let order = idx as i32;
            tx.execute(
                "UPDATE categories SET sort_order = ?1, updated_at = ?2 WHERE category_id = ?3",
                params![order, hlc_ts, id],
            )?;
            if let Some(cat) = current.get(id) {
                let payload = serde_json::json!({
                    "id": cat.id,
                    "name": cat.name,
                    "subtitle": cat.subtitle,
                    "color_hex": cat.color_hex,
                    "role": cat.role.as_str(),
                    "sort_order": order,
                    "is_system": cat.is_system,
                    "is_deleted": false,
                    "updated_at": hlc_ts,
                })
                .to_string();
                Self::queue_mutation_tx(&tx, &format!("cat:{id}"), "category", hlc_ts, &payload)?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    pub fn conn(&self) -> &Connection {
        &self.conn
    }

    // ---------- Key-Value Sync State ----------

    pub fn get_kv(&self, key: &str) -> rusqlite::Result<Option<String>> {
        let mut stmt = self
            .conn
            .prepare_cached("SELECT value FROM sync_state WHERE key = ?1")?;
        stmt.query_row([key], |r| r.get(0)).optional()
    }

    /// Unset cutoffs use local midnight. Keep any explicitly chosen hour.
    pub fn day_cutoff_hour(&self) -> rusqlite::Result<u8> {
        Ok(self
            .get_kv("day_cutoff_hour")?
            .and_then(|value| value.parse::<u8>().ok())
            .filter(|&hour| hour <= 12)
            .unwrap_or(0))
    }

    pub fn set_kv(&self, key: &str, value: &str) -> rusqlite::Result<()> {
        let mut stmt = self.conn.prepare_cached(
            "INSERT INTO sync_state (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        )?;
        stmt.execute(params![key, value])?;
        Ok(())
    }

    /// Update cloud endpoint and reset pull cursors / unassigned pending batches when switching
    /// cloud endpoint or E2EE master key during device pairing so local pre-pairing history
    /// encrypts cleanly under the shared key and remote history catches up immediately.
    pub fn prepare_for_paired_cloud(
        &self,
        new_endpoint: &str,
        new_key_id: &str,
        previous_key_id: Option<&str>,
    ) -> rusqlite::Result<bool> {
        let trimmed = new_endpoint.trim();
        let prev_endpoint = self
            .get_kv("ingest_endpoint")?
            .unwrap_or_default()
            .trim()
            .trim_end_matches('/')
            .to_string();
        let next_norm = trimmed.trim_end_matches('/');
        let endpoint_changed = prev_endpoint.is_empty() || prev_endpoint != next_norm;
        let key_changed = previous_key_id != Some(new_key_id);
        let needs_reset = endpoint_changed || key_changed;

        let tx = self.conn.unchecked_transaction()?;
        tx.execute(
            "INSERT INTO sync_state (key, value) VALUES ('ingest_endpoint', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![trimmed],
        )?;
        if needs_reset {
            // Acknowledgements belong to the previous cloud. Only requeue icons
            // we actually captured here, never another device's downloaded apps.
            tx.execute(
                "UPDATE app_icons SET synced_hash = NULL WHERE EXISTS
                 (SELECT 1 FROM app_icon_checks c WHERE c.app_key = app_icons.app_key
                  AND c.local_hash = app_icons.icon_hash)",
                [],
            )?;
            for (k, v) in [("last_pull_batch_seq", "0"), ("last_pull_meta_seq", "0"), ("pull_cursor", "")] {
                tx.execute(
                    "INSERT INTO sync_state (key, value) VALUES (?1, ?2)
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    params![k, v],
                )?;
            }
            tx.execute(
                "UPDATE pending_logs SET assigned_batch_id = NULL WHERE assigned_batch_id IS NOT NULL",
                [],
            )?;
        }
        tx.commit()?;
        Ok(needs_reset)
    }

    // ---------- Active Session Checkpoints & Crash Recovery ----------

    pub fn save_active_checkpoint(&self, cp: &ActiveSessionCheckpoint) -> rusqlite::Result<()> {
        let tx = self.conn.unchecked_transaction()?;
        let mut normalized;
        let mut checkpoint = cp;
        if cp.kind == "app_session"
            && let Some(raw) = cp.display_name.as_deref()
        {
            let name = observed_name(&cp.key, raw);
            if let Some(name) = name {
                Self::cache_name(
                    &tx,
                    &cp.key,
                    &cp.os,
                    name,
                    cp.last_checkpoint_at,
                    NameSource::Local,
                )?;
            }
            if name != Some(raw) {
                normalized = cp.clone();
                normalized.display_name = name.map(str::to_owned);
                checkpoint = &normalized;
            }
        }
        let json = serde_json::to_string(checkpoint).unwrap_or_default();
        tx.prepare_cached(
            "INSERT INTO active_states (state_slot, source_id, payload_json, start_at, last_checkpoint_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(state_slot) DO UPDATE SET
               source_id = excluded.source_id,
               payload_json = excluded.payload_json,
               start_at = excluded.start_at,
               last_checkpoint_at = excluded.last_checkpoint_at",
        )?.execute(params![
            cp.state_slot,
            cp.source_id,
            json,
            cp.start_at,
            cp.last_checkpoint_at
        ])?;
        tx.commit()
    }

    pub fn load_active_checkpoint(
        &self,
        state_slot: &str,
    ) -> rusqlite::Result<Option<ActiveSessionCheckpoint>> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT payload_json FROM active_states WHERE state_slot = ?1",
        )?;
        let raw: Option<String> = stmt.query_row([state_slot], |r| r.get(0)).optional()?;
        Ok(raw.and_then(|s| serde_json::from_str(&s).ok()))
    }

    pub fn clear_active_checkpoint(&self, state_slot: &str) -> rusqlite::Result<()> {
        let mut stmt = self
            .conn
            .prepare_cached("DELETE FROM active_states WHERE state_slot = ?1")?;
        stmt.execute([state_slot])?;
        Ok(())
    }

    /// Recover any unclosed `active_states` left behind by an unexpected OS crash, BSOD, or power loss:
    ///   1. Flushes the open interval up to `last_checkpoint_at` with `quality = 1` (recovered)
    ///   2. Emits an honest `unexpected_shutdown` `collection_gap` from `last_checkpoint_at` to `startup_ms`
    ///   3. Clears stale `active_states` rows atomically
    pub fn recover_crashed_checkpoints(
        &self,
        source_id: &str,
        os: &str,
        startup_ms: i64,
    ) -> rusqlite::Result<usize> {
        let mut stmt = self.conn.prepare(
            "SELECT state_slot, payload_json FROM active_states WHERE source_id = ?1",
        )?;
        let rows: Vec<(String, String)> = stmt
            .query_map([source_id], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        if rows.is_empty() {
            return Ok(0);
        }

        let mut recovered = Vec::new();
        let mut latest_app_cp: Option<i64> = None;

        for (_slot, json) in &rows {
            let Some(cp) = serde_json::from_str::<ActiveSessionCheckpoint>(json).ok() else {
                continue;
            };
            if cp.last_checkpoint_at <= cp.start_at {
                continue;
            }
            if cp.kind == "app_session" {
                latest_app_cp = Some(
                    latest_app_cp.map_or(cp.last_checkpoint_at, |p| p.max(cp.last_checkpoint_at)),
                );
                let mut cur = cp.start_at;
                let mut cont = cp.is_continued;
                while cur < cp.last_checkpoint_at {
                    let chunk_end = (cur + MAX_INTERVAL_MS).min(cp.last_checkpoint_at);
                    let rec_id =
                        deterministic_session_id(source_id, "app_session", &cp.key, cur);
                    recovered.push(IngestRecord::AppSession {
                        record_id: rec_id,
                        app_key: cp.key.clone(),
                        app_name: cp.display_name.clone(),
                        browser_family: cp.browser_family.clone(),
                        window_title: cp.window_title.clone(),
                        start_at: cur,
                        end_at: chunk_end,
                        quality: cp.quality.max(1),
                        is_continued: cont,
                    });
                    cur = chunk_end;
                    cont = 1;
                }
            } else if cp.kind == "device_state"
                && let Some((sk, st)) = cp.key.split_once(':')
            {
                let mut cur = cp.start_at;
                let mut cont = cp.is_continued;
                while cur < cp.last_checkpoint_at {
                    let chunk_end = (cur + MAX_INTERVAL_MS).min(cp.last_checkpoint_at);
                    let rec_id = deterministic_session_id(source_id, "device_state", &cp.key, cur);
                    recovered.push(IngestRecord::DeviceState {
                        record_id: rec_id,
                        state_kind: sk.to_string(),
                        state: st.to_string(),
                        start_at: cur,
                        end_at: chunk_end,
                        quality: cp.quality.max(1),
                        is_continued: cont,
                    });
                    cur = chunk_end;
                    cont = 1;
                }
            }
        }

        if let Some(cp_end) = latest_app_cp {
            let downtime = startup_ms - cp_end;
            if (60_000..=7 * MAX_INTERVAL_MS).contains(&downtime) {
                let mut cur = cp_end;
                let mut cont = 0u8;
                while cur < startup_ms {
                    let chunk_end = (cur + MAX_INTERVAL_MS).min(startup_ms);
                    let rec_id = deterministic_session_id(
                        source_id,
                        "collection_gap",
                        "app:unexpected_shutdown",
                        cur,
                    );
                    recovered.push(IngestRecord::CollectionGap {
                        record_id: rec_id,
                        stream_kind: "app".to_string(),
                        reason: "unexpected_shutdown".to_string(),
                        start_at: cur,
                        end_at: chunk_end,
                        quality: 2,
                        is_continued: cont,
                    });
                    cur = chunk_end;
                    cont = 1;
                }
            }
        }

        if !recovered.is_empty() {
            self.enqueue_and_cache_batch(source_id, os, None, &recovered)?;
        }
        self.conn
            .execute("DELETE FROM active_states WHERE source_id = ?1", [source_id])?;
        Ok(recovered.len())
    }

    // ---------- Built-In Sanitizer Engine ----------

    pub fn load_privacy_engine(&self) -> PrivacyEngine {
        PrivacyEngine::default_engine()
    }

    // ---------- Timed Pause with Retroactive Shielding ----------

    pub fn set_pause(&self, now_ms: i64, duration_ms: Option<i64>) -> rusqlite::Result<PauseState> {
        let _ = self.flush_and_clear_live_web_sessions(now_ms);
        let until = duration_ms.map(|d| now_ms + d);
        let state = PauseState {
            is_paused: true,
            pause_started_at: Some(now_ms),
            pause_until: until,
        };
        let json = serde_json::to_string(&state).unwrap();
        self.set_kv("pause_state", &json)?;
        Ok(state)
    }

    pub fn resume_if_due_or_manual(
        &self,
        source_id: &str,
        os: &str,
        now_ms: i64,
        force_manual: bool,
    ) -> rusqlite::Result<PauseState> {
        let mut st = self.get_pause_state()?;
        if !st.is_paused {
            return Ok(st);
        }
        let expired = st.pause_until.is_some_and(|u| now_ms >= u);
        if force_manual || expired {
            let end_at = if force_manual {
                now_ms
            } else {
                st.pause_until.unwrap_or(now_ms).min(now_ms)
            };
            if let Some(start_at) = st.pause_started_at
                && end_at > start_at
            {
                self.conn.execute(
                    "INSERT OR IGNORE INTO paused_intervals (start_at, end_at) VALUES (?1, ?2)",
                    params![start_at, end_at],
                )?;
                let mut cur = start_at;
                let mut cont = 0u8;
                while cur < end_at {
                    let chunk_end = (cur + MAX_INTERVAL_MS).min(end_at);
                    let rec_id = deterministic_session_id(
                        source_id,
                        "collection_gap",
                        "all:user_paused",
                        cur,
                    );
                    let gap = IngestRecord::CollectionGap {
                        record_id: rec_id,
                        stream_kind: "all".to_string(),
                        reason: "user_paused".to_string(),
                        start_at: cur,
                        end_at: chunk_end,
                        quality: 0,
                        is_continued: cont,
                    };
                    self.enqueue_and_cache(source_id, os, None, &gap)?;
                    cur = chunk_end;
                    cont = 1;
                }
            }
            st = PauseState {
                is_paused: false,
                pause_started_at: None,
                pause_until: None,
            };
            self.set_kv("pause_state", &serde_json::to_string(&st).unwrap())?;
        }
        Ok(st)
    }

    pub fn get_pause_state(&self) -> rusqlite::Result<PauseState> {
        Ok(self
            .get_kv("pause_state")?
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or(PauseState {
                is_paused: false,
                pause_started_at: None,
                pause_until: None,
            }))
    }

    pub fn load_paused_intervals(&self, since_ms: i64) -> rusqlite::Result<Vec<(i64, i64)>> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT start_at, end_at FROM paused_intervals WHERE end_at >= ?1 ORDER BY start_at ASC",
        )?;
        let rows = stmt
            .query_map([since_ms], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    // ---------- Local Enqueue + Hot Cache Insertion (Upsert-Supersede) ----------

    pub fn enqueue_and_cache(
        &self,
        source_id: &str,
        os: &str,
        browser_family: Option<&str>,
        rec: &IngestRecord,
    ) -> rusqlite::Result<()> {
        let tx = self.conn.unchecked_transaction()?;
        Self::enqueue_pending_tx(&tx, Some(source_id), browser_family, rec)?;
        Self::insert_cached_record(&tx, source_id, os, browser_family, rec, NameSource::Local)?;
        tx.commit()?;
        Ok(())
    }

    pub fn enqueue_and_cache_batch(
        &self,
        source_id: &str,
        os: &str,
        browser_family: Option<&str>,
        records: &[IngestRecord],
    ) -> rusqlite::Result<usize> {
        if records.is_empty() {
            return Ok(0);
        }
        let tx = self.conn.unchecked_transaction()?;
        for rec in records {
            Self::enqueue_pending_tx(&tx, Some(source_id), browser_family, rec)?;
            Self::insert_cached_record(&tx, source_id, os, browser_family, rec, NameSource::Local)?;
        }
        tx.commit()?;
        Ok(records.len())
    }

    fn enqueue_pending_tx(
        tx: &rusqlite::Transaction<'_>,
        source_id: Option<&str>,
        browser_family: Option<&str>,
        rec: &IngestRecord,
    ) -> rusqlite::Result<()> {
        let mut clean;
        let rec = if let IngestRecord::AppSession {
            app_key, app_name, ..
        } = rec
        {
            let name = app_name.as_deref().and_then(|s| observed_name(app_key, s));
            let cached: Option<String> = tx.prepare_cached(
                "SELECT app_name FROM app_metadata_cache WHERE app_key = ?1 AND name_source >= ?2",
            )?.query_row(params![app_key, if name.is_some() { 3 } else { 2 }], |r| r.get(0)).optional()?;
            let resolved = cached.as_deref().or(name);
            if resolved != app_name.as_deref() {
                clean = rec.clone();
                if let IngestRecord::AppSession { app_name, .. } = &mut clean {
                    *app_name = resolved.map(str::to_owned);
                }
                &clean
            } else {
                rec
            }
        } else {
            rec
        };
        let payload_json = serde_json::to_string(rec).unwrap_or_default();
        // Upsert-Supersede unassigned pending checkpoints in-place; never mutate already-assigned inflight batches
        tx.execute(
            "INSERT INTO pending_logs
               (record_id, kind, timestamp_ms, schema_version, assigned_batch_id, payload_json, source_id, browser_family)
             VALUES (?1, ?2, ?3, ?4, NULL, ?5, ?6, ?7)
             ON CONFLICT(record_id) DO UPDATE SET
               payload_json = excluded.payload_json,
               source_id = COALESCE(excluded.source_id, pending_logs.source_id),
               browser_family = COALESCE(excluded.browser_family, pending_logs.browser_family)
             WHERE pending_logs.assigned_batch_id IS NULL",
            params![
                rec.record_id(),
                rec.kind_str(),
                rec.timestamp_ms(),
                INGEST_SCHEMA_VERSION,
                payload_json,
                source_id,
                browser_family
            ],
        )?;
        Ok(())
    }

    fn insert_cached_record(
        tx: &rusqlite::Transaction<'_>,
        source_id: &str,
        os: &str,
        browser_family: Option<&str>,
        rec: &IngestRecord,
        source: NameSource,
    ) -> rusqlite::Result<()> {
        if matches!(os, "windows" | "android") {
            tx.execute(
                "INSERT OR IGNORE INTO sync_state (key, value) VALUES (?1, ?2)",
                params![format!("source_os:{source_id}"), os],
            )?;
        }
        match rec {
            IngestRecord::AppSession {
                record_id,
                app_key,
                app_name,
                window_title,
                start_at,
                end_at,
                quality,
                is_continued,
                ..
            } => {
                let bf = detect_browser_family(app_key);
                let app_name = app_name.as_deref().and_then(|n| observed_name(app_key, n));
                if let Some(name) = app_name {
                    Self::cache_name(tx, app_key, os, name, *end_at, source)?;
                }
                tx.execute(
                    "INSERT INTO cached_app_sessions
                       (source_id, start_at, record_id, end_at, os, app_key, app_name, browser_family, window_title, quality, is_continued)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
                     ON CONFLICT(source_id, start_at, record_id) DO UPDATE SET
                       end_at = MAX(cached_app_sessions.end_at, excluded.end_at),
                       app_name = COALESCE(excluded.app_name, cached_app_sessions.app_name),
                       browser_family = excluded.browser_family,
                       window_title = COALESCE(excluded.window_title, cached_app_sessions.window_title),
                       quality = MIN(cached_app_sessions.quality, excluded.quality),
                       is_continued = MIN(cached_app_sessions.is_continued, excluded.is_continued)
                     WHERE excluded.end_at > cached_app_sessions.end_at
                        OR excluded.quality < cached_app_sessions.quality
                         OR (cached_app_sessions.app_name IS NULL AND excluded.app_name IS NOT NULL)
                        OR (cached_app_sessions.window_title IS NULL AND excluded.window_title IS NOT NULL)",
                    params![
                        source_id,
                        start_at,
                        record_id,
                        end_at,
                        os,
                        app_key,
                        app_name,
                        bf,
                        window_title,
                        quality,
                        is_continued
                    ],
                )?;
            }
            IngestRecord::WebSession {
                record_id,
                browser_family: rec_bf,
                url,
                domain,
                title,
                start_at,
                end_at,
                quality,
                is_continued,
            } => {
                let bf = rec_bf.as_deref().or(browser_family);
                tx.execute(
                    "INSERT INTO cached_web_sessions
                       (source_id, start_at, record_id, end_at, browser_family, url, domain, title, quality, is_continued)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
                     ON CONFLICT(source_id, start_at, record_id) DO UPDATE SET
                       end_at = MAX(cached_web_sessions.end_at, excluded.end_at),
                       browser_family = COALESCE(excluded.browser_family, cached_web_sessions.browser_family),
                       title = COALESCE(excluded.title, cached_web_sessions.title),
                       quality = MIN(cached_web_sessions.quality, excluded.quality),
                       is_continued = MIN(cached_web_sessions.is_continued, excluded.is_continued)
                     WHERE excluded.end_at > cached_web_sessions.end_at
                        OR excluded.quality < cached_web_sessions.quality
                        OR (cached_web_sessions.browser_family IS NULL AND excluded.browser_family IS NOT NULL)
                        OR (cached_web_sessions.title IS NULL AND excluded.title IS NOT NULL)",
                    params![
                        source_id,
                        start_at,
                        record_id,
                        end_at,
                        bf,
                        url,
                        domain,
                        title,
                        quality,
                        is_continued
                    ],
                )?;
            }
            IngestRecord::WebVisit {
                record_id,
                url,
                domain,
                title,
                visited_at,
                origin_kind,
                origin_visit_id,
            } => {
                tx.execute(
                    "INSERT INTO cached_web_visits
                       (source_id, visited_at, record_id, url, domain, title, origin_kind, origin_visit_id)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                     ON CONFLICT(source_id, visited_at, record_id) DO UPDATE SET
                       title = COALESCE(excluded.title, cached_web_visits.title)
                     WHERE cached_web_visits.title IS NULL AND excluded.title IS NOT NULL",
                    params![
                        source_id,
                        visited_at,
                        record_id,
                        url,
                        domain,
                        title,
                        origin_kind,
                        origin_visit_id
                    ],
                )?;
            }
            IngestRecord::DeviceState {
                record_id,
                state_kind,
                state,
                start_at,
                end_at,
                quality,
                is_continued,
            } => {
                tx.execute(
                    "INSERT INTO cached_device_states
                       (source_id, start_at, record_id, end_at, state_kind, state, quality, is_continued)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                     ON CONFLICT(source_id, start_at, record_id) DO UPDATE SET
                       end_at = MAX(cached_device_states.end_at, excluded.end_at),
                       quality = MIN(cached_device_states.quality, excluded.quality)
                     WHERE excluded.end_at > cached_device_states.end_at
                        OR excluded.quality < cached_device_states.quality",
                    params![
                        source_id,
                        start_at,
                        record_id,
                        end_at,
                        state_kind,
                        state,
                        quality,
                        is_continued
                    ],
                )?;
            }
            IngestRecord::CollectionGap {
                record_id,
                stream_kind,
                reason,
                start_at,
                end_at,
                quality,
                is_continued,
            } => {
                tx.execute(
                    "INSERT INTO cached_collection_gaps
                       (source_id, start_at, record_id, end_at, stream_kind, reason, quality, is_continued)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                     ON CONFLICT(source_id, start_at, record_id) DO UPDATE SET
                       end_at = MAX(cached_collection_gaps.end_at, excluded.end_at),
                       quality = MIN(cached_collection_gaps.quality, excluded.quality)
                     WHERE excluded.end_at > cached_collection_gaps.end_at
                        OR excluded.quality < cached_collection_gaps.quality",
                    params![
                        source_id,
                        start_at,
                        record_id,
                        end_at,
                        stream_kind,
                        reason,
                        quality,
                        is_continued
                    ],
                )?;
            }
        }
        Ok(())
    }

    // ---------- Sync Queue & Bidirectional Conflict-Free Merge ----------

    pub fn load_inflight_batch(&self) -> rusqlite::Result<Option<(String, Vec<IngestRecord>)>> {
        Ok(self
            .load_inflight_batch_with_source("")?
            .map(|(bid, _sid, _bf, recs)| (bid, recs)))
    }

    pub fn load_inflight_batch_with_source(
        &self,
        default_source_id: &str,
    ) -> rusqlite::Result<Option<InflightBatch>> {
        let row: Option<(String, Option<String>, Option<String>)> = self
            .conn
            .query_row(
                "SELECT assigned_batch_id, source_id, browser_family
                 FROM pending_logs
                 WHERE assigned_batch_id IS NOT NULL
                 ORDER BY timestamp_ms ASC
                 LIMIT 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        let Some((batch_id, opt_sid, opt_bf)) = row else {
            return Ok(None);
        };
        let eff_sid = opt_sid
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| default_source_id.to_string());
        let mut stmt = self.conn.prepare_cached(
            "SELECT payload_json FROM pending_logs WHERE assigned_batch_id = ?1 ORDER BY timestamp_ms ASC",
        )?;
        let mut records = Vec::new();
        for row in stmt.query_map([&batch_id], |r| r.get::<_, String>(0))? {
            if let Ok(rec) = serde_json::from_str::<IngestRecord>(&row?) {
                records.push(rec);
            }
        }
        Ok(Some((batch_id, eff_sid, opt_bf, records)))
    }

    pub fn take_unassigned_pending(&self, limit: usize) -> rusqlite::Result<Vec<IngestRecord>> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT payload_json FROM pending_logs
             WHERE assigned_batch_id IS NULL
             ORDER BY timestamp_ms ASC
             LIMIT ?1",
        )?;
        let mut records = Vec::new();
        for row in stmt.query_map([limit as i64], |r| r.get::<_, String>(0))? {
            if let Ok(rec) = serde_json::from_str::<IngestRecord>(&row?) {
                records.push(rec);
            }
        }
        Ok(records)
    }

    /// Select up to `limit` unassigned pending logs belonging to the oldest pending `source_id`
    /// so each cloud `POST /v1/ingest` batch remains strictly single-source while draining both
    /// host OS logs and locally-bridged browser extension logs.
    pub fn take_unassigned_pending_for_next_source(
        &self,
        default_source_id: &str,
        limit: usize,
    ) -> rusqlite::Result<Option<PendingSourceBatch>> {
        self.remove_pending_browser_replays()?;
        let head: Option<(Option<String>, Option<String>)> = self
            .conn
            .query_row(
                "SELECT source_id, browser_family
                 FROM pending_logs
                 WHERE assigned_batch_id IS NULL
                 ORDER BY CASE WHEN COALESCE(NULLIF(source_id, ''), ?1) = ?1 THEN 0 ELSE 1 END ASC,
                          timestamp_ms ASC
                 LIMIT 1",
                [default_source_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some((opt_sid, opt_bf)) = head else {
            return Ok(None);
        };
        let target_sid = opt_sid
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or(default_source_id)
            .to_string();

        let mut stmt = self.conn.prepare_cached(
            "SELECT payload_json FROM pending_logs
             WHERE assigned_batch_id IS NULL
               AND COALESCE(NULLIF(source_id, ''), ?1) = ?2
             ORDER BY timestamp_ms ASC
             LIMIT ?3",
        )?;
        let mut records = Vec::new();
        for row in stmt.query_map(params![default_source_id, &target_sid, limit as i64], |r| {
            r.get::<_, String>(0)
        })? {
            if let Ok(rec) = serde_json::from_str::<IngestRecord>(&row?) {
                records.push(rec);
            }
        }
        if records.is_empty() {
            return Ok(None);
        }
        Ok(Some((target_sid, opt_bf, records)))
    }

    pub fn load_inflight_batches_all(
        &self,
        default_source_id: &str,
        max_batches: usize,
    ) -> rusqlite::Result<Vec<InflightBatch>> {
        let mut head_stmt = self.conn.prepare_cached(
            "SELECT assigned_batch_id, MIN(COALESCE(source_id, '')), MAX(browser_family)
             FROM pending_logs
             WHERE assigned_batch_id IS NOT NULL
             GROUP BY assigned_batch_id
             ORDER BY MIN(timestamp_ms) ASC
             LIMIT ?1",
        )?;
        let heads: Vec<(String, String, Option<String>)> = head_stmt
            .query_map([max_batches as i64], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        if heads.is_empty() {
            return Ok(Vec::new());
        }

        let mut out = Vec::with_capacity(heads.len());
        let mut rec_stmt = self.conn.prepare_cached(
            "SELECT payload_json FROM pending_logs WHERE assigned_batch_id = ?1 ORDER BY timestamp_ms ASC",
        )?;
        for (bid, raw_sid, opt_bf) in heads {
            let eff_sid = if raw_sid.trim().is_empty() {
                default_source_id.to_string()
            } else {
                raw_sid
            };
            let mut records = Vec::new();
            for row in rec_stmt.query_map([&bid], |r| r.get::<_, String>(0))? {
                if let Ok(rec) = serde_json::from_str::<IngestRecord>(&row?) {
                    records.push(rec);
                }
            }
            if !records.is_empty() {
                out.push((bid, eff_sid, opt_bf, records));
            }
        }
        Ok(out)
    }

    /// Coalesce up to `max_sources` distinct sources (e.g. `windows_os` + local browser extensions)
    /// in a single read pass so `/v2/ingest` uploads all sources in 1 HTTP roundtrip!
    pub fn take_unassigned_pending_multi_source(
        &self,
        default_source_id: &str,
        max_sources: usize,
        limit_per_source: usize,
    ) -> rusqlite::Result<Vec<PendingSourceBatch>> {
        self.remove_pending_browser_replays()?;
        let mut src_stmt = self.conn.prepare_cached(
            "SELECT COALESCE(NULLIF(source_id, ''), ?1) AS eff_sid, MAX(browser_family)
             FROM pending_logs
             WHERE assigned_batch_id IS NULL
             GROUP BY eff_sid
             ORDER BY CASE WHEN eff_sid = ?1 THEN 0 ELSE 1 END ASC, MIN(timestamp_ms) ASC
             LIMIT ?2",
        )?;
        let sources: Vec<(String, Option<String>)> = src_stmt
            .query_map(params![default_source_id, max_sources as i64], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        if sources.is_empty() {
            return Ok(Vec::new());
        }

        let mut out = Vec::with_capacity(sources.len());
        let mut rec_stmt = self.conn.prepare_cached(
            "SELECT payload_json FROM pending_logs
             WHERE assigned_batch_id IS NULL
               AND COALESCE(NULLIF(source_id, ''), ?1) = ?2
             ORDER BY timestamp_ms ASC
             LIMIT ?3",
        )?;
        for (sid, opt_bf) in sources {
            let mut records = Vec::new();
            for row in rec_stmt.query_map(params![default_source_id, &sid, limit_per_source as i64], |r| {
                r.get::<_, String>(0)
            })? {
                if let Ok(rec) = serde_json::from_str::<IngestRecord>(&row?) {
                    records.push(rec);
                }
            }
            if !records.is_empty() {
                out.push((sid, opt_bf, records));
            }
        }
        Ok(out)
    }

    // ---------- Local 32 MB LRU Cache for Cold PSTA v1 Archive Blobs ----------

    pub fn get_cached_psta_blob(
        &self,
        manifest_id: &str,
        expected_sha256_hex: &str,
        now_ms: i64,
    ) -> rusqlite::Result<Option<Vec<u8>>> {
        let row: Option<(String, Vec<u8>)> = self
            .conn
            .query_row(
                "SELECT sha256_hex, data FROM cached_psta_blobs WHERE manifest_id = ?1",
                [manifest_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some((sha, data)) = row else {
            return Ok(None);
        };
        if !expected_sha256_hex.trim().is_empty()
            && !sha.eq_ignore_ascii_case(expected_sha256_hex.trim())
        {
            let _ = self.conn.execute(
                "DELETE FROM cached_psta_blobs WHERE manifest_id = ?1",
                [manifest_id],
            );
            return Ok(None);
        }
        let _ = self.conn.execute(
            "UPDATE cached_psta_blobs SET last_accessed_at = ?1 WHERE manifest_id = ?2",
            params![now_ms, manifest_id],
        );
        Ok(Some(data))
    }

    pub fn put_cached_psta_blob(
        &self,
        manifest_id: &str,
        sha256_hex: &str,
        data: &[u8],
        now_ms: i64,
    ) -> rusqlite::Result<()> {
        if data.len() as i64 > MAX_CACHED_PSTA_BYTES / 2 {
            return Ok(());
        }
        let tx = self.conn.unchecked_transaction()?;
        tx.execute(
            "INSERT INTO cached_psta_blobs (manifest_id, sha256_hex, byte_size, last_accessed_at, data)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(manifest_id) DO UPDATE SET
               sha256_hex = excluded.sha256_hex,
               byte_size = excluded.byte_size,
               last_accessed_at = excluded.last_accessed_at,
               data = excluded.data",
            params![
                manifest_id,
                sha256_hex.trim().to_ascii_lowercase(),
                data.len() as i64,
                now_ms,
                data
            ],
        )?;

        let mut total_bytes: i64 = tx.query_row(
            "SELECT COALESCE(SUM(byte_size), 0) FROM cached_psta_blobs",
            [],
            |r| r.get(0),
        )?;
        if total_bytes > MAX_CACHED_PSTA_BYTES {
            let victims: Vec<(String, i64)> = {
                let mut stmt = tx.prepare(
                    "SELECT manifest_id, byte_size FROM cached_psta_blobs
                     WHERE manifest_id != ?1
                     ORDER BY last_accessed_at ASC",
                )?;
                let iter = stmt.query_map([manifest_id], |r| Ok((r.get(0)?, r.get(1)?)))?;
                iter.collect::<Result<Vec<_>, _>>()?
            };
            for (vid, sz) in victims {
                if total_bytes <= MAX_CACHED_PSTA_BYTES {
                    break;
                }
                tx.execute(
                    "DELETE FROM cached_psta_blobs WHERE manifest_id = ?1",
                    [&vid],
                )?;
                total_bytes -= sz;
            }
        }
        tx.commit()?;
        Ok(())
    }

    // ---------- Local Native Messaging Browser Sources & Live Web Sessions ----------

    // A fresh extension can talk to an older native host during an upgrade.
    // Only discard a pre-link copy while an earlier, equivalent local visit
    // exists. Never alter the contents of an assigned batch (including retries).
    fn remove_pending_browser_replays(&self) -> rusqlite::Result<()> {
        let possible: bool = self.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM pending_logs p JOIN local_browser_sources b USING(source_id)
             WHERE p.assigned_batch_id IS NULL AND p.kind='web_visit'
               AND p.timestamp_ms < b.first_linked_at)",
            [], |r| r.get(0),
        )?;
        if !possible {
            return Ok(());
        }
        let tx = rusqlite::Transaction::new_unchecked(
            &self.conn, rusqlite::TransactionBehavior::Immediate,
        )?;
        let mut find = tx.prepare(
            "SELECT p.source_id, p.timestamp_ms, p.record_id
             FROM pending_logs p JOIN local_browser_sources b USING(source_id)
             JOIN cached_web_visits v ON v.source_id=p.source_id AND v.visited_at=p.timestamp_ms
                AND v.record_id=p.record_id
             WHERE p.assigned_batch_id IS NULL AND p.kind='web_visit'
               AND p.timestamp_ms < b.first_linked_at
               AND v.origin_visit_id<>'' AND v.origin_visit_id NOT GLOB '*[^0-9]*'
               AND EXISTS (
                   SELECT 1 FROM cached_web_visits old
                   JOIN local_browser_sources prior ON prior.source_id=old.source_id
                   WHERE old.visited_at=v.visited_at
                     AND old.origin_kind=v.origin_kind AND old.origin_visit_id=v.origin_visit_id
                     AND prior.browser_family=b.browser_family AND prior.first_linked_at<b.first_linked_at
                     AND (old.title IS v.title OR v.title IS NULL)
                     AND (old.url=v.url OR history_url(old.url)=history_url(v.url))
                     AND NOT EXISTS(SELECT 1 FROM quarantine_logs q WHERE q.record_id=old.record_id)
               )",
        )?;
        let copies = find.query_map([], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, String>(2)?))
        })?.collect::<rusqlite::Result<Vec<_>>>()?;
        drop(find);
        for (source, at, id) in copies {
            tx.prepare_cached("DELETE FROM pending_logs WHERE record_id=?1 AND assigned_batch_id IS NULL")?
                .execute([&id])?;
            tx.prepare_cached("DELETE FROM cached_web_visits WHERE source_id=?1 AND visited_at=?2 AND record_id=?3")?
                .execute(params![source, at, id])?;
        }
        tx.commit()
    }

    pub(crate) fn ingest_local_browser_batch(
        &self,
        source_id: &str,
        browser_family: &str,
        name: &str,
        now_ms: i64,
        through_at: i64,
        records: &[IngestRecord],
    ) -> rusqlite::Result<usize> {
        // Serialize the lookup and both writes even if two native hosts start together.
        let tx = rusqlite::Transaction::new_unchecked(
            &self.conn,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        let mut persisted = 0;
        for rec in records {
            if let IngestRecord::WebVisit {
                visited_at,
                domain: _,
                url,
                origin_kind,
                origin_visit_id,
                record_id,
                title,
            } = rec
            {
                // A reinstall changes source_id and record_id, but reimports the same
                // browser visits. Seek idx_cached_visits_time, never scan the backfill.
                // Match on canonical URL rather than raw domain so host aliases
                // (e.g. amazon.co.jp -> www.amazon.co.jp, youtu.be -> www.youtube.com) still dedup.
                let mut lookup = tx.prepare_cached(
                    "SELECT EXISTS (
                       SELECT 1 FROM cached_web_visits v
                       WHERE v.visited_at = ?1 AND v.origin_kind = ?3
                         AND (v.url = ?2 OR history_url(v.url) = ?2)
                         AND ((v.source_id = ?4 AND v.record_id = ?5 AND (v.title IS NOT NULL OR ?6 IS NULL))
                           OR (v.origin_visit_id = NULLIF(?7, '') AND v.source_id = ?4 AND v.record_id <> ?5)
                           OR (v.origin_visit_id = NULLIF(?7, '') AND v.source_id <> ?4
                               AND EXISTS (SELECT 1 FROM local_browser_sources b
                                           WHERE b.source_id = v.source_id AND b.browser_family = ?8)))
                     )",
                )?;
                let replay: bool = lookup.query_row(
                    params![
                        visited_at,
                        url,
                        origin_kind,
                        source_id,
                        record_id,
                        title,
                        origin_visit_id,
                        browser_family
                    ],
                    |row| row.get(0),
                )?;
                if replay {
                    continue;
                }
            }
            Self::enqueue_pending_tx(&tx, Some(source_id), Some(browser_family), rec)?;
            Self::insert_cached_record(
                &tx,
                source_id,
                "windows",
                Some(browser_family),
                rec,
                NameSource::Local,
            )?;
            persisted += 1;
        }
        Self::upsert_local_browser_source_tx(
            &tx,
            source_id,
            browser_family,
            name,
            now_ms,
            through_at,
            persisted,
        )?;
        tx.commit()?;
        Ok(persisted)
    }

    pub fn upsert_local_browser_source(
        &self,
        source_id: &str,
        browser_family: &str,
        name: &str,
        now_ms: i64,
        through_at: i64,
        ingested_delta: usize,
    ) -> rusqlite::Result<()> {
        let tx = self.conn.unchecked_transaction()?;
        Self::upsert_local_browser_source_tx(
            &tx,
            source_id,
            browser_family,
            name,
            now_ms,
            through_at,
            ingested_delta,
        )?;
        tx.commit()
    }

    fn upsert_local_browser_source_tx(
        tx: &rusqlite::Transaction<'_>,
        source_id: &str,
        browser_family: &str,
        name: &str,
        now_ms: i64,
        through_at: i64,
        ingested_delta: usize,
    ) -> rusqlite::Result<()> {
        tx.execute(
            "INSERT INTO local_browser_sources
               (source_id, browser_family, name, first_linked_at, last_seen_at, last_through_at, total_ingested)
             VALUES (?1, ?2, ?3, ?4, ?4, ?5, ?6)
             ON CONFLICT(source_id) DO UPDATE SET
               browser_family = excluded.browser_family,
               name = excluded.name,
               last_seen_at = MAX(local_browser_sources.last_seen_at, excluded.last_seen_at),
               last_through_at = MAX(local_browser_sources.last_through_at, excluded.last_through_at),
               total_ingested = local_browser_sources.total_ingested + excluded.total_ingested",
            params![
                source_id,
                browser_family,
                name,
                now_ms,
                through_at,
                ingested_delta as i64
            ],
        )?;
        tx.execute(
            "INSERT OR IGNORE INTO sync_state (key, value) VALUES (?1, 'windows')",
            [format!("source_os:{source_id}")],
        )?;
        Ok(())
    }

    pub fn list_local_browser_sources(&self) -> rusqlite::Result<Vec<LocalBrowserSourceInfo>> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT source_id, browser_family, name, first_linked_at, last_seen_at, last_through_at, total_ingested
             FROM local_browser_sources
             ORDER BY last_seen_at DESC",
        )?;
        let rows = stmt
            .query_map([], |r| {
                Ok(LocalBrowserSourceInfo {
                    source_id: r.get(0)?,
                    browser_family: r.get(1)?,
                    name: r.get(2)?,
                    first_linked_at: r.get(3)?,
                    last_seen_at: r.get(4)?,
                    last_through_at: r.get(5)?,
                    total_ingested: r.get::<_, i64>(6)?.max(0) as u64,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn get_local_browser_source(
        &self,
        source_id: &str,
    ) -> rusqlite::Result<Option<LocalBrowserSourceInfo>> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT source_id, browser_family, name, first_linked_at, last_seen_at, last_through_at, total_ingested
             FROM local_browser_sources
             WHERE source_id = ?1",
        )?;
        stmt.query_row([source_id], |r| {
            Ok(LocalBrowserSourceInfo {
                source_id: r.get(0)?,
                browser_family: r.get(1)?,
                name: r.get(2)?,
                first_linked_at: r.get(3)?,
                last_seen_at: r.get(4)?,
                last_through_at: r.get(5)?,
                total_ingested: r.get::<_, i64>(6)?.max(0) as u64,
            })
        })
        .optional()
    }

    pub fn get_browser_cloud_covered_at(&self, source_id: &str) -> rusqlite::Result<i64> {
        let key = format!("browser_cloud_covered:{source_id}");
        Ok(self
            .get_kv(&key)?
            .and_then(|v| v.parse::<i64>().ok())
            .unwrap_or(0))
    }

    pub fn mark_browser_cloud_covered(
        &self,
        source_id: &str,
        through_at: i64,
    ) -> rusqlite::Result<()> {
        if through_at <= 0 {
            return Ok(());
        }
        let existing = self.get_browser_cloud_covered_at(source_id)?;
        if through_at > existing {
            self.set_kv(
                &format!("browser_cloud_covered:{source_id}"),
                &through_at.to_string(),
            )?;
        }
        Ok(())
    }

    pub fn save_live_web_session(
        &self,
        source_id: &str,
        browser_family: &str,
        session: ActiveWebSessionPayload,
        checkpoint_at: i64,
    ) -> rusqlite::Result<()> {
        let slot = format!("web_active:{source_id}");
        self.save_active_checkpoint(&ActiveSessionCheckpoint {
            state_slot: slot,
            source_id: source_id.to_string(),
            os: "windows".to_string(),
            kind: "web_session".to_string(),
            key: session.url,
            display_name: session.title,
            browser_family: Some(browser_family.to_string()),
            window_title: Some(session.domain),
            start_at: session.start_at,
            last_checkpoint_at: checkpoint_at,
            quality: 0,
            is_continued: session.is_continued,
        })
    }

    pub fn clear_live_web_session(&self, source_id: &str) -> rusqlite::Result<()> {
        self.clear_active_checkpoint(&format!("web_active:{source_id}"))
    }

    pub fn flush_and_clear_live_web_sessions(&self, end_at_ms: i64) -> rusqlite::Result<usize> {
        let mut stmt = self.conn.prepare(
            "SELECT state_slot, payload_json FROM active_states WHERE state_slot GLOB 'web_active:*'",
        )?;
        let rows: Vec<(String, String)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        let mut flushed = 0usize;
        for (slot, json) in rows {
            if let Ok(cp) = serde_json::from_str::<ActiveSessionCheckpoint>(&json) {
                let capped_end = end_at_ms.min(cp.last_checkpoint_at + LIVE_WEB_SESSION_STALE_MS);
                if cp.kind == "web_session" && capped_end - cp.start_at >= 500 {
                    let domain = cp
                        .window_title
                        .clone()
                        .unwrap_or_else(|| "unknown".to_string());
                    let bf = cp.browser_family.clone();
                    let mut cur = cp.start_at;
                    let mut cont = cp.is_continued;
                    let mut batch = Vec::new();
                    while cur < capped_end {
                        let chunk_end = (cur + MAX_INTERVAL_MS).min(capped_end);
                        let rec_id =
                            deterministic_session_id(&cp.source_id, "web_session", &cp.key, cur);
                        batch.push(IngestRecord::WebSession {
                            record_id: rec_id,
                            browser_family: bf.clone(),
                            url: cp.key.clone(),
                            domain: domain.clone(),
                            title: cp.display_name.clone(),
                            start_at: cur,
                            end_at: chunk_end,
                            quality: 0,
                            is_continued: cont,
                        });
                        cur = chunk_end;
                        cont = 1;
                    }
                    flushed +=
                        self.enqueue_and_cache_batch(&cp.source_id, "windows", bf.as_deref(), &batch)?;
                }
            }
            let _ = self.clear_active_checkpoint(&slot);
        }
        Ok(flushed)
    }

    pub fn load_live_web_sessions(
        &self,
        from_ms: i64,
        to_ms: i64,
        as_of_ms: i64,
    ) -> rusqlite::Result<Vec<WebSessionRecord>> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT payload_json FROM active_states WHERE state_slot GLOB 'web_active:*'",
        )?;
        let rows: Vec<String> = stmt
            .query_map([], |r| r.get(0))?
            .collect::<Result<Vec<_>, _>>()?;
        let mut out = Vec::new();
        for json in rows {
            let Ok(cp) = serde_json::from_str::<ActiveSessionCheckpoint>(&json) else {
                continue;
            };
            if cp.kind != "web_session" {
                continue;
            }
            if as_of_ms - cp.last_checkpoint_at > LIVE_WEB_SESSION_STALE_MS {
                continue;
            }
            let eff_end = as_of_ms
                .max(cp.last_checkpoint_at)
                .min(to_ms)
                .min(cp.start_at + MAX_INTERVAL_MS);
            if eff_end <= cp.start_at || eff_end <= from_ms || cp.start_at >= to_ms {
                continue;
            }
            let domain = cp
                .window_title
                .unwrap_or_else(|| "unknown".to_string());
            let rec_id =
                deterministic_session_id(&cp.source_id, "web_session", &cp.key, cp.start_at);
            out.push(WebSessionRecord {
                record_id: rec_id,
                source_id: cp.source_id,
                browser_family: cp.browser_family,
                url: cp.key,
                domain,
                title: cp.display_name,
                start_at: cp.start_at,
                end_at: eff_end,
                quality: cp.quality,
                is_continued: cp.is_continued,
            });
        }
        Ok(out)
    }

    /// Only after the Worker confirms it has no commit for this exact batch.
    /// Keep every original record and let the next send assign smaller batches.
    pub fn retry_uncommitted_batch(&self, batch_id: &str) -> rusqlite::Result<()> {
        self.conn.execute(
            "UPDATE pending_logs SET assigned_batch_id=NULL WHERE assigned_batch_id=?1",
            [batch_id],
        )?;
        Ok(())
    }

    pub fn assign_batch_id(&self, batch_id: &str, record_ids: &[String]) -> rusqlite::Result<()> {
        let tx = self.conn.unchecked_transaction()?;
        {
            let mut stmt = tx.prepare(
                "UPDATE pending_logs SET assigned_batch_id = ?1 WHERE record_id = ?2",
            )?;
            for id in record_ids {
                stmt.execute(params![batch_id, id])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    pub fn finalize_committed_batch(
        &self,
        batch_id: &str,
        rejected: &[RejectedRecordInfo],
        now_ms: i64,
    ) -> rusqlite::Result<()> {
        let tx = self.conn.unchecked_transaction()?;
        for rej in rejected {
            let row: Option<(String, String)> = tx
                .query_row(
                    "SELECT kind, payload_json FROM pending_logs WHERE record_id = ?1",
                    [&rej.record_id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            if let Some((kind, payload)) = row {
                tx.execute(
                    "INSERT OR REPLACE INTO quarantine_logs
                       (record_id, kind, error_code, error_message, quarantined_at, payload_json)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    params![&rej.record_id, kind, &rej.code, &rej.message, now_ms, payload],
                )?;
            }
        }
        tx.execute(
            "DELETE FROM pending_logs WHERE assigned_batch_id = ?1",
            [batch_id],
        )?;
        tx.execute(
            "INSERT INTO sync_state (key, value) VALUES ('last_push_at', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            [now_ms.to_string()],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn list_pending_meta_mutations(&self) -> rusqlite::Result<Vec<PendingMetaMutationRow>> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT mutation_key, entity_kind, updated_at, payload_json
             FROM pending_mutations
             ORDER BY updated_at ASC",
        )?;
        let rows = stmt
            .query_map([], |r| {
                Ok(PendingMetaMutationRow {
                    mutation_key: r.get(0)?,
                    entity_kind: r.get(1)?,
                    updated_at: r.get(2)?,
                    payload_json: r.get(3)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn clear_pending_mutations(&self, keys: &[String]) -> rusqlite::Result<()> {
        if keys.is_empty() {
            return Ok(());
        }
        let tx = self.conn.unchecked_transaction()?;
        {
            let mut stmt =
                tx.prepare("DELETE FROM pending_mutations WHERE mutation_key = ?1")?;
            for k in keys {
                stmt.execute([k])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    /// Merge activity, metadata and alerts atomically with both pull cursors.
    pub fn apply_decrypted_remote_delta(
        &self,
        delta: &DecryptedPullDelta,
        now_ms: i64,
    ) -> rusqlite::Result<usize> {
        let tx = self.conn.unchecked_transaction()?;
        let mut max_remote_hlc = 0i64;

        for item in &delta.records {
            Self::insert_cached_record(
                &tx,
                &item.source_id,
                &item.os,
                item.browser_family.as_deref(),
                &item.record,
                NameSource::Synced,
            )?;
        }

        // Apply decrypted remote categories (HLC LWW + soft-deletion reassignment)
        for cat in &delta.categories {
            max_remote_hlc = max_remote_hlc.max(cat.updated_at);
            let is_sys = if cat.category_id == "other" || cat.plain.is_system != 0 {
                1
            } else {
                0
            };
            let is_del = if is_sys == 0 && cat.is_deleted != 0 {
                1
            } else {
                0
            };
            tx.execute(
                "INSERT INTO categories
                   (category_id, name, subtitle, color_hex, role, sort_order, is_system, is_deleted, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                 ON CONFLICT(category_id) DO UPDATE SET
                   name = excluded.name,
                   subtitle = excluded.subtitle,
                   color_hex = excluded.color_hex,
                   role = excluded.role,
                   sort_order = excluded.sort_order,
                   is_deleted = CASE WHEN categories.is_system = 1 THEN 0 ELSE excluded.is_deleted END,
                   updated_at = excluded.updated_at
                 WHERE excluded.updated_at >= categories.updated_at",
                params![
                    cat.category_id,
                    cat.plain.name,
                    cat.plain.subtitle,
                    cat.plain.color_hex,
                    cat.plain.role,
                    cat.plain.sort_order,
                    is_sys,
                    is_del,
                    cat.updated_at
                ],
            )?;
            if is_del == 1 {
                tx.execute(
                    "UPDATE apps_meta SET category_id = 'other', category = 0 WHERE category_id = ?1",
                    [&cat.category_id],
                )?;
                tx.execute(
                    "UPDATE domains_meta SET category_id = 'other', category = 0 WHERE category_id = ?1",
                    [&cat.category_id],
                )?;
            }
        }

        // Apply decrypted remote apps_meta (Priority Lattice `category_source` + HLC LWW)
        for app in &delta.apps_meta {
            max_remote_hlc = max_remote_hlc.max(app.updated_at);
            if let Some(name) = app
                .observed_name
                .as_deref()
                .and_then(|s| observed_name(&app.app_key, s))
            {
                Self::cache_name(
                    &tx,
                    &app.app_key,
                    &app.os,
                    name,
                    app.updated_at,
                    NameSource::Synced,
                )?;
            }
            if let Some((at, name)) = &app.name_edit {
                max_remote_hlc = max_remote_hlc.max(*at);
                Self::write_custom_name(&tx, &app.app_key, name.as_deref(), *at, false)?;
            }
            if let Some((icon_at, png)) = &app.icon_png {
                max_remote_hlc = max_remote_hlc.max(*icon_at);
                Self::upsert_synced_app_icon_tx(&tx, &app.app_key, &app.os, png, *icon_at)?;
            }
            let Some(settings) = &app.settings else {
                continue;
            };
            let cat_id = if settings.category_id.trim().is_empty() {
                Category::from_u8(settings.category).default_category_id()
            } else {
                settings.category_id.trim()
            };
            tx.execute(
                "INSERT INTO apps_meta
                   (app_key, os, category, category_id, category_source, brand_color, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                 ON CONFLICT(app_key) DO UPDATE SET
                   os = excluded.os,
                   category = excluded.category,
                   category_id = excluded.category_id,
                   category_source = MAX(apps_meta.category_source, excluded.category_source),
                   brand_color = COALESCE(excluded.brand_color, apps_meta.brand_color),
                   updated_at = excluded.updated_at
                 WHERE excluded.category_source > apps_meta.category_source
                    OR (excluded.category_source = apps_meta.category_source AND excluded.updated_at >= apps_meta.updated_at)",
                params![
                    app.app_key,
                    app.os,
                    settings.category,
                    cat_id,
                    app.category_source,
                    settings.brand_color,
                    app.updated_at
                ],
            )?;
        }

        // Apply decrypted remote domains_meta (Priority Lattice `category_source` + HLC LWW)
        for dom in &delta.domains_meta {
            max_remote_hlc = max_remote_hlc.max(dom.updated_at);
            let cat_id = if dom.category_id.trim().is_empty() {
                Category::from_u8(dom.category).default_category_id()
            } else {
                dom.category_id.trim()
            };
            tx.execute(
                "INSERT INTO domains_meta
                   (domain, display_name, category, category_id, category_source, brand_color, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                 ON CONFLICT(domain) DO UPDATE SET
                   display_name = COALESCE(excluded.display_name, domains_meta.display_name),
                   category = excluded.category,
                   category_id = excluded.category_id,
                   category_source = MAX(domains_meta.category_source, excluded.category_source),
                   brand_color = COALESCE(excluded.brand_color, domains_meta.brand_color),
                   updated_at = excluded.updated_at
                 WHERE excluded.category_source > domains_meta.category_source
                    OR (excluded.category_source = domains_meta.category_source AND excluded.updated_at >= domains_meta.updated_at)",
                params![
                    dom.domain.to_ascii_lowercase(),
                    dom.display_name,
                    dom.category,
                    cat_id,
                    dom.category_source,
                    dom.brand_color,
                    dom.updated_at
                ],
            )?;
        }

        if max_remote_hlc > 0 {
            Self::witness_hlc_tx(&tx, max_remote_hlc)?;
        }

        // Persist monotonic pull cursors & health alerts snapshot
        tx.execute("DELETE FROM sync_state WHERE key = 'replay_icon_meta'", [])?;
        for (k, v) in [
            ("pull_cursor", delta.pull_cursor.clone().unwrap_or_default()),
            ("last_pull_batch_seq", delta.latest_batch_seq.to_string()),
            ("last_pull_meta_seq", delta.latest_meta_seq.to_string()),
            ("last_pull_at", now_ms.to_string()),
            (
                "remote_health_alerts",
                serde_json::to_string(&delta.health_alerts).unwrap_or_else(|_| "[]".to_string()),
            ),
        ] {
            tx.execute(
                "INSERT INTO sync_state (key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![k, v],
            )?;
        }

        tx.commit()?;
        // Defer full-table cache pruning until the final page so multi-page pulls
        // do not scan all cached tables on every page or fail a committed delta.
        if !delta.has_more_batches {
            let _ = self.prune_old_cache(now_ms);
        }
        Ok(delta.records.len())
    }

    pub fn prune_old_cache(&self, now_ms: i64) -> rusqlite::Result<()> {
        let cutoff = now_ms - LOCAL_CACHE_RETENTION_MS;
        let tx = self.conn.unchecked_transaction()?;
        tx.execute("DELETE FROM cached_app_sessions WHERE end_at < ?1", [cutoff])?;
        tx.execute("DELETE FROM cached_web_sessions WHERE end_at < ?1", [cutoff])?;
        tx.execute("DELETE FROM cached_web_visits WHERE visited_at < ?1", [cutoff])?;
        tx.execute("DELETE FROM cached_device_states WHERE end_at < ?1", [cutoff])?;
        tx.execute(
            "DELETE FROM cached_collection_gaps WHERE end_at < ?1",
            [cutoff],
        )?;
        tx.execute(
            "DELETE FROM paused_intervals WHERE end_at < ?1",
            [cutoff],
        )?;
        tx.commit()?;
        let _ = self.conn.execute_batch("PRAGMA incremental_vacuum(64);");
        Ok(())
    }

    /// Pending activity records, pending metadata changes and quarantined records.
    pub fn queue_counts(&self) -> rusqlite::Result<(usize, usize, usize)> {
        self.conn.query_row(
            "SELECT (SELECT COUNT(*) FROM pending_logs),
                    (SELECT COUNT(*) FROM pending_mutations),
                    (SELECT COUNT(*) FROM quarantine_logs)",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
    }

    /// Stop reading as soon as the sync threshold is reached, even during a long offline backlog.
    pub fn has_pending_at_least(&self, threshold: u32) -> rusqlite::Result<bool> {
        if threshold == 0 {
            return Ok(true);
        }
        self.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM pending_logs UNION ALL SELECT 1 FROM pending_mutations
                           LIMIT 1 OFFSET ?1)",
            [threshold - 1],
            |row| row.get(0),
        )
    }

    pub fn pending_and_quarantine_counts(&self) -> rusqlite::Result<(usize, usize)> {
        let (records, meta, quarantine) = self.queue_counts()?;
        Ok((records + meta, quarantine))
    }

    pub fn load_remote_health_alerts(&self) -> Vec<RemoteHealthAlert> {
        self.get_kv("remote_health_alerts")
            .ok()
            .flatten()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    }

    // ---------- Entity Metadata (Apps & Domains) ----------

    #[allow(clippy::too_many_arguments)]
    pub fn upsert_entity_meta(
        &self,
        entity_type: &str,
        key: &str,
        os: Option<&str>,
        display_name: Option<&str>,
        category: u8,
        category_id: Option<&str>,
        brand_color: Option<&str>,
        now_ms: i64,
    ) -> rusqlite::Result<()> {
        let hlc_ts = self.next_hlc_timestamp(now_ms)?;
        let cats = self.load_categories_map().unwrap_or_default();
        let resolved_cat_id = category_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| Category::from_u8(category).default_category_id().to_string());
        let resolved_legacy_cat = cats
            .get(&resolved_cat_id)
            .map(|c| c.role.legacy_category() as u8)
            .unwrap_or(category);

        let tx = self.conn.unchecked_transaction()?;
        if entity_type == "website" {
            let norm_dom = key.to_ascii_lowercase();
            tx.execute(
                "INSERT INTO domains_meta
                   (domain, display_name, category, category_id, category_source, brand_color, updated_at)
                 VALUES (?1, ?2, ?3, ?4, 1, ?5, ?6)
                 ON CONFLICT(domain) DO UPDATE SET
                   display_name = COALESCE(excluded.display_name, domains_meta.display_name),
                   category = excluded.category,
                   category_id = excluded.category_id,
                   category_source = 1,
                   brand_color = COALESCE(excluded.brand_color, domains_meta.brand_color),
                   updated_at = excluded.updated_at",
                params![
                    norm_dom,
                    display_name,
                    resolved_legacy_cat,
                    resolved_cat_id,
                    brand_color,
                    hlc_ts
                ],
            )?;
            let payload = serde_json::json!({
                "domain": norm_dom,
                "display_name": display_name,
                "category": resolved_legacy_cat,
                "category_id": resolved_cat_id,
                "category_source": 1,
                "brand_color": brand_color,
                "updated_at": hlc_ts,
            })
            .to_string();
            Self::queue_mutation_tx(
                &tx,
                &format!("domain:{norm_dom}"),
                "domain_meta",
                hlc_ts,
                &payload,
            )?;
        } else {
            let resolved_os = if key.starts_with("android:") {
                "android"
            } else {
                os.unwrap_or("windows")
            };
            if let Some(name) = display_name.and_then(|s| crate::app_names::valid_name(key, s)) {
                Self::write_custom_name(&tx, key, Some(name), hlc_ts, true)?;
            }
            tx.execute(
                "INSERT INTO apps_meta
                   (app_key, os, category, category_id, category_source, brand_color, updated_at)
                 VALUES (?1, ?2, ?3, ?4, 1, ?5, ?6)
                 ON CONFLICT(app_key) DO UPDATE SET
                   category = excluded.category,
                   category_id = excluded.category_id,
                   category_source = 1,
                   brand_color = COALESCE(excluded.brand_color, apps_meta.brand_color),
                   updated_at = excluded.updated_at",
                params![
                    key,
                    resolved_os,
                    resolved_legacy_cat,
                    resolved_cat_id,
                    brand_color,
                    hlc_ts
                ],
            )?;
            let payload = serde_json::json!({
                "os": resolved_os,
                "app_key": key,
                "category": resolved_legacy_cat,
                "category_id": resolved_cat_id,
                "category_source": 1,
                "brand_color": brand_color,
                "updated_at": hlc_ts,
            })
            .to_string();
            Self::queue_mutation_tx(&tx, &format!("app:{key}"), "app_meta", hlc_ts, &payload)?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn load_apps_meta_map(&self) -> rusqlite::Result<HashMap<String, EntityMeta>> {
        self.load_app_categories(&self.load_app_names()?)
    }

    pub(crate) fn load_app_categories(
        &self,
        names: &AppNameResolver,
    ) -> rusqlite::Result<HashMap<String, EntityMeta>> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT app_key, os, category, category_id, category_source, brand_color
             FROM apps_meta",
        )?;
        let mut map = HashMap::new();
        for row in stmt.query_map([], |r| {
            let key: String = r.get(0)?;
            let os: String = r.get(1)?;
            let cat: u8 = r.get(2)?;
            let cat_id: Option<String> = r.get(3)?;
            let cat_src: u8 = r.get(4)?;
            let color: Option<String> = r.get(5)?;
            Ok((key, os, cat, cat_id, cat_src, color))
        })? {
            let (key, os, cat, cat_id, cat_src, color) = row?;
            let name = names.resolve(&key, None, None);
            let preset = app_preset(&key);
            let resolved_color = color
                .or_else(|| preset.as_ref().map(|p| p.brand_color.to_string()))
                .unwrap_or_else(|| deterministic_brand_color(&key));
            let resolved_cat_id =
                cat_id.unwrap_or_else(|| Category::from_u8(cat).default_category_id().to_string());
            map.insert(
                key.clone(),
                EntityMeta {
                    key,
                    entity_type: "app".to_string(),
                    display_name: name,
                    os: Some(os),
                    category: cat,
                    category_id: resolved_cat_id,
                    category_source: cat_src,
                    brand_color: resolved_color,
                },
            );
        }
        Ok(map)
    }

    pub fn load_domains_meta_map(&self) -> rusqlite::Result<HashMap<String, EntityMeta>> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT domain, display_name, category, category_id, category_source, brand_color
             FROM domains_meta",
        )?;
        let mut map = HashMap::new();
        for row in stmt.query_map([], |r| {
            let domain: String = r.get(0)?;
            let name: Option<String> = r.get(1)?;
            let cat: u8 = r.get(2)?;
            let cat_id: Option<String> = r.get(3)?;
            let cat_src: u8 = r.get(4)?;
            let color: Option<String> = r.get(5)?;
            Ok((domain, name, cat, cat_id, cat_src, color))
        })? {
            let (domain, name, cat, cat_id, cat_src, color) = row?;
            let preset = domain_preset(&domain);
            let resolved_name = name
                .or_else(|| preset.as_ref().map(|p| p.display_name.to_string()))
                .unwrap_or_else(|| domain.clone());
            let resolved_color = color
                .or_else(|| preset.as_ref().map(|p| p.brand_color.to_string()))
                .unwrap_or_else(|| deterministic_brand_color(&domain));
            let resolved_cat_id =
                cat_id.unwrap_or_else(|| Category::from_u8(cat).default_category_id().to_string());
            map.insert(
                domain.clone(),
                EntityMeta {
                    key: domain,
                    entity_type: "website".to_string(),
                    display_name: resolved_name,
                    os: None,
                    category: cat,
                    category_id: resolved_cat_id,
                    category_source: cat_src,
                    brand_color: resolved_color,
                },
            );
        }
        Ok(map)
    }

    // ---------- Range Query Helpers ----------

    fn read_app_session(row: &rusqlite::Row<'_>) -> rusqlite::Result<AppSessionRecord> {
        let app_key: String = row.get(3)?;
        // Cached rows from older sync clients may carry another app's browser family.
        // Resolve it from the same identifier as the collectors, including for old history.
        Ok(AppSessionRecord {
            record_id: row.get(0)?,
            source_id: row.get(1)?,
            os: row.get(2)?,
            browser_family: detect_browser_family(&app_key).map(str::to_owned),
            app_key,
            app_name: row.get(4)?,
            window_title: row.get(5)?,
            start_at: row.get(6)?,
            end_at: row.get(7)?,
            quality: row.get(8)?,
            is_continued: row.get(9)?,
        })
    }

    pub fn query_app_sessions(
        &self,
        from_ms: i64,
        to_ms: i64,
    ) -> rusqlite::Result<Vec<AppSessionRecord>> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT record_id, source_id, os, app_key, app_name, window_title, start_at, end_at, quality, is_continued
             FROM cached_app_sessions
             WHERE start_at > ?1 AND start_at < ?2 AND end_at > ?3
             ORDER BY start_at ASC",
        )?;
        let rows = stmt
            .query_map(params![from_ms - MAX_INTERVAL_MS, to_ms, from_ms], Self::read_app_session)?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn query_web_sessions(
        &self,
        from_ms: i64,
        to_ms: i64,
    ) -> rusqlite::Result<Vec<WebSessionRecord>> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT record_id, source_id, browser_family, url, domain, title, start_at, end_at, quality, is_continued
             FROM cached_web_sessions
             WHERE start_at > ?1 AND start_at < ?2 AND end_at > ?3
             ORDER BY start_at ASC",
        )?;
        let rows = stmt
            .query_map(params![from_ms - MAX_INTERVAL_MS, to_ms, from_ms], |r| {
                Ok(WebSessionRecord {
                    record_id: r.get(0)?,
                    source_id: r.get(1)?,
                    browser_family: r.get(2)?,
                    url: r.get(3)?,
                    domain: r.get(4)?,
                    title: r.get(5)?,
                    start_at: r.get(6)?,
                    end_at: r.get(7)?,
                    quality: r.get(8)?,
                    is_continued: r.get(9)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn query_web_visits(
        &self,
        from_ms: i64,
        to_ms: i64,
        query: Option<&str>,
        domain_filter: Option<&str>,
        origin_kind_filter: Option<u8>,
        limit: usize,
    ) -> rusqlite::Result<Vec<WebVisitRecord>> {
        let mut out = Vec::new();
        if limit == 0 {
            return Ok(out);
        }
        self.scan_web_visits(
            from_ms,
            to_ms,
            query,
            domain_filter,
            origin_kind_filter,
            |rec, matches| {
                if matches {
                    out.push(rec);
                }
                out.len() < limit
            },
        )?;
        Ok(out)
    }

    // Keep non-matches visible to history grouping: a filtered-out navigation
    // between two matching URLs still separates two genuine visits.
    pub(crate) fn scan_web_visits(
        &self,
        from_ms: i64,
        to_ms: i64,
        query: Option<&str>,
        domain_filter: Option<&str>,
        origin_kind_filter: Option<u8>,
        mut consume: impl FnMut(WebVisitRecord, bool) -> bool,
    ) -> rusqlite::Result<bool> {
        // Uses idx_cached_visits_time (visited_at DESC, domain) for O(log N) reverse chronological seek!
        let mut stmt = self.conn.prepare_cached(
            "SELECT record_id, source_id, url, domain, title, visited_at, origin_kind, origin_visit_id
             FROM cached_web_visits
             WHERE visited_at >= ?1 AND visited_at < ?2
               AND (?3 IS NULL OR origin_kind = ?3)
             ORDER BY visited_at DESC, domain, source_id, record_id",
        )?;
        let q_lower = query
            .map(|s| s.trim().to_lowercase())
            .filter(|s| !s.is_empty());
        let d_lower = domain_filter
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty());

        for row in stmt.query_map(params![from_ms, to_ms, origin_kind_filter], |r| {
            Ok(WebVisitRecord {
                record_id: r.get(0)?,
                source_id: r.get(1)?,
                url: r.get(2)?,
                domain: r.get(3)?,
                title: r.get(4)?,
                visited_at: r.get(5)?,
                origin_kind: r.get(6)?,
                origin_visit_id: r.get(7)?,
            })
        })? {
            let rec = row?;
            let matches_domain = d_lower
                .as_ref()
                .is_none_or(|d| crate::web_history::domain_matches_filter(&rec.domain, d));
            let matches = matches_domain
                && q_lower.as_ref().is_none_or(|q| {
                    let hay_title = rec.title.as_deref().unwrap_or("").to_lowercase();
                    url_text_matches_query(&rec.url, q) || hay_title.contains(q)
                });
            if !consume(rec, matches) {
                return Ok(false);
            }
        }
        Ok(true)
    }

    pub(crate) fn query_history_app_sessions(
        &self,
        from_ms: i64,
        to_ms: i64,
        origin_kind: Option<u8>,
        query: Option<&str>,
        limit: usize,
    ) -> rusqlite::Result<Vec<AppSessionRecord>> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT record_id, source_id, os, app_key, app_name, window_title, start_at, end_at, quality, is_continued
             FROM cached_app_sessions
             WHERE start_at > ?1 AND start_at < ?2 AND end_at > ?3
               AND os = ?4
               AND (os = 'android' OR trim(window_title) != '')
               AND (?5 IS NULL OR app_key IN (SELECT value FROM json_each(?5)))
             ORDER BY start_at DESC",
        )?;
        // Limit matches per OS, not scanned rows. Windows titles and custom
        // names need the same Unicode matching as the final result list.
        let query = query.map(str::trim).filter(|q| !q.is_empty());
        let mut rows = Vec::new();
        for (origin, os) in [(0, "windows"), (1, "android")] {
            if origin_kind.is_some_and(|k| k != origin) {
                continue;
            }
            let mut packages = None;
            let mut windows_filter = None;
            if let Some(q) = query {
                if os == "android" {
                    let keys = self.matching_android_keys(q)?;
                    if keys.is_empty() {
                        continue;
                    }
                    packages = Some(serde_json::Value::from(keys).to_string());
                } else {
                    windows_filter = Some((self.load_app_names()?, q.to_lowercase()));
                }
            }
            let mut candidates = stmt.query(params![
                from_ms - MAX_INTERVAL_MS, to_ms, from_ms, os, packages
            ])?;
            // Borrow text directly from the cursor for rejected rows. Most
            // consecutive sessions share a small set of app names.
            let mut name_matches: HashMap<String, (Option<String>, bool)> = HashMap::new();
            let start = rows.len();
            while rows.len() - start < limit {
                let Some(row) = candidates.next()? else { break };
                if let Some((names, q)) = &windows_filter {
                    let key = row.get_ref(3)?.as_str()?;
                    let observed = row.get_ref(4)?.as_str_or_null()?;
                    let matches_name = match name_matches.get(key) {
                        Some((last, matched)) if last.as_deref() == observed => *matched,
                        _ => {
                            let name = names.resolve(key, observed, detect_browser_family(key));
                            let matched = matches_app_query(key, &name, None, q);
                            name_matches.insert(key.to_owned(), (observed.map(str::to_owned), matched));
                            matched
                        }
                    };
                    if !matches_name && !row.get_ref(5)?.as_str()?.to_lowercase().contains(q) {
                        continue;
                    }
                }
                rows.push(Self::read_app_session(row)?);
            }
        }
        Ok(rows)
    }

    pub fn query_device_states(
        &self,
        from_ms: i64,
        to_ms: i64,
    ) -> rusqlite::Result<Vec<DeviceStateRecord>> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT record_id, source_id, state_kind, state, start_at, end_at, quality, is_continued
             FROM cached_device_states
             WHERE start_at > ?1 AND start_at < ?2 AND end_at > ?3
             ORDER BY start_at ASC",
        )?;
        let rows = stmt
            .query_map(params![from_ms - MAX_INTERVAL_MS, to_ms, from_ms], |r| {
                Ok(DeviceStateRecord {
                    record_id: r.get(0)?,
                    source_id: r.get(1)?,
                    state_kind: r.get(2)?,
                    state: r.get(3)?,
                    start_at: r.get(4)?,
                    end_at: r.get(5)?,
                    quality: r.get(6)?,
                    is_continued: r.get(7)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub(crate) fn load_activity_source_os(&self) -> rusqlite::Result<HashMap<String, String>> {
        let mut known = self.conn.prepare_cached(
            "SELECT substr(key, 11), value FROM sync_state WHERE key GLOB 'source_os:*'",
        )?;
        let mut sources = known
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<rusqlite::Result<HashMap<_, _>>>()?;
        let mut legacy = self
            .conn
            .prepare_cached("SELECT source_id, os FROM cached_app_sessions GROUP BY source_id, os")?;
        for row in legacy.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))? {
            let (source_id, os) = row?;
            sources.entry(source_id).or_insert(os);
        }
        if let Some(source_id) = self.get_kv("windows_source_id")? {
            sources
                .entry(source_id)
                .or_insert_with(|| "windows".to_string());
        }
        Ok(sources)
    }

    pub fn query_collection_gaps(
        &self,
        from_ms: i64,
        to_ms: i64,
    ) -> rusqlite::Result<Vec<CollectionGapRecord>> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT record_id, source_id, stream_kind, reason, start_at, end_at, quality, is_continued
             FROM cached_collection_gaps
             WHERE start_at < ?1 AND end_at > ?2
             ORDER BY start_at ASC",
        )?;
        let rows = stmt
            .query_map(params![to_ms, from_ms], |r| {
                Ok(CollectionGapRecord {
                    record_id: r.get(0)?,
                    source_id: r.get(1)?,
                    stream_kind: r.get(2)?,
                    reason: r.get(3)?,
                    start_at: r.get(4)?,
                    end_at: r.get(5)?,
                    quality: r.get(6)?,
                    is_continued: r.get(7)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Export all locally cached records within `[from_ms, to_ms)` as canonical NDJSON.
    pub fn export_local_ndjson(&self, from_ms: i64, to_ms: i64) -> rusqlite::Result<String> {
        let mut lines = Vec::new();
        for a in self.query_app_sessions(from_ms, to_ms)? {
            if let Ok(s) = serde_json::to_string(&serde_json::json!({
                "kind": "app_session",
                "record_id": a.record_id,
                "source_id": a.source_id,
                "os": a.os,
                "app_key": a.app_key,
                "app_name": a.app_name,
                "browser_family": a.browser_family,
                "window_title": a.window_title,
                "start_at": a.start_at,
                "end_at": a.end_at,
                "quality": a.quality,
                "is_continued": a.is_continued,
            })) {
                lines.push(s);
            }
        }
        for w in self.query_web_sessions(from_ms, to_ms)? {
            if let Ok(s) = serde_json::to_string(&serde_json::json!({
                "kind": "web_session",
                "record_id": w.record_id,
                "source_id": w.source_id,
                "browser_family": w.browser_family,
                "url": w.url,
                "domain": w.domain,
                "title": w.title,
                "start_at": w.start_at,
                "end_at": w.end_at,
                "quality": w.quality,
                "is_continued": w.is_continued,
            })) {
                lines.push(s);
            }
        }
        for v in self.query_web_visits(from_ms, to_ms, None, None, None, usize::MAX)? {
            if let Ok(s) = serde_json::to_string(&serde_json::json!({
                "kind": "web_visit",
                "record_id": v.record_id,
                "source_id": v.source_id,
                "url": v.url,
                "domain": v.domain,
                "title": v.title,
                "visited_at": v.visited_at,
                "origin_kind": v.origin_kind,
                "origin_visit_id": v.origin_visit_id,
            })) {
                lines.push(s);
            }
        }
        Ok(lines.join("\n"))
    }

    /// ローカル DB が空の場合にのみ、14日分の日本向けデモデータを投入する。
    pub fn seed_sample_data_if_empty(&self, now_ms: i64) -> rusqlite::Result<bool> {
        let existing: i64 = self.conn.query_row(
            "SELECT COUNT(*) FROM cached_app_sessions",
            [],
            |r| r.get(0),
        )?;
        if existing > 0 {
            return Ok(false);
        }

        let win_src = "0193a000-1111-7000-8000-000000000001";
        let edge_src = "0193a000-1111-7000-8000-000000000002";
        let and_src = "0193a000-1111-7000-8000-000000000003";

        let tx = self.conn.unchecked_transaction()?;

        // 日本標準時 (JST / UTC+9) 基準の午前0時に合わせる
        let jst_offset_ms: i64 = 9 * 3_600_000;
        let today_local_midnight_utc =
            ((now_ms + jst_offset_ms) / 86_400_000) * 86_400_000 - jst_offset_ms;

        for day_back in 0..14i64 {
            let base = today_local_midnight_utc - day_back * 86_400_000;
            let days_since_epoch = (base + jst_offset_ms).div_euclid(86_400_000);
            let weekday_mon0 = (days_since_epoch + 3).rem_euclid(7);
            let is_weekend = weekday_mon0 >= 5;
            let day_var = (day_back * 7 + 3) % 5;
            let week_shift = if day_back >= 7 { 1 } else { 0 };
            let h = |hr: i64, min: i64| base + hr * 3_600_000 + min * 60_000;

            let blocks = if is_weekend {
                vec![
                    (
                        "windows",
                        "windows:exe:<pf>/microsoft/edge/application/msedge.exe",
                        "Microsoft Edge",
                        Some("edge"),
                        None,
                        h(10, 10),
                        h(11, 20),
                    ),
                    (
                        "windows",
                        "windows:exe:<localappdata>/obsidian/obsidian.exe",
                        "Obsidian",
                        None,
                        Some("週次ふりかえりノート"),
                        h(11, 25),
                        h(12, 15),
                    ),
                    (
                        "windows",
                        "windows:exe:<localappdata>/programs/microsoft vs code/code.exe",
                        "Visual Studio Code",
                        None,
                        Some("pastracker-core - 個人開発"),
                        h(14, 15),
                        h(15, 50 - day_var * 5),
                    ),
                    (
                        "windows",
                        "windows:exe:<pf>/microsoft/edge/application/msedge.exe",
                        "Microsoft Edge",
                        Some("edge"),
                        None,
                        h(15, 50 - day_var * 5),
                        h(17, 10),
                    ),
                    (
                        "android",
                        "android:com.google.android.youtube",
                        "YouTube",
                        None,
                        None,
                        h(13, 0),
                        h(13, 45),
                    ),
                    (
                        "android",
                        "android:jp.naver.line.android",
                        "LINE",
                        None,
                        None,
                        h(18, 10),
                        h(18, 30),
                    ),
                    (
                        "android",
                        "android:com.twitter.android",
                        "X",
                        None,
                        None,
                        h(21, 5),
                        h(21, 40),
                    ),
                ]
            } else {
                vec![
                    (
                        "windows",
                        "windows:exe:<localappdata>/programs/microsoft vs code/code.exe",
                        "Visual Studio Code",
                        None,
                        Some("timeline_blocks.rs - Pastracker"),
                        h(8, 50 + day_var * 2),
                        h(9, 45),
                    ),
                    (
                        "windows",
                        "windows:exe:<localappdata>/microsoft/windowsterminal/wt.exe",
                        "Windows Terminal",
                        None,
                        Some("cargo test --workspace"),
                        h(9, 45),
                        h(10, 0),
                    ),
                    (
                        "windows",
                        "windows:exe:<pf>/microsoft/edge/application/msedge.exe",
                        "Microsoft Edge",
                        Some("edge"),
                        None,
                        h(10, 0),
                        h(10, 48 - week_shift * 6),
                    ),
                    (
                        "windows",
                        "windows:exe:<localappdata>/programs/microsoft vs code/code.exe",
                        "Visual Studio Code",
                        None,
                        Some("analytics.rs - Pastracker"),
                        h(10, 50),
                        h(12, 5 - day_var * 3),
                    ),
                    (
                        "windows",
                        "windows:exe:<localappdata>/slack/app/slack.exe",
                        "Slack",
                        None,
                        Some("#product-dev"),
                        h(12, 5 - day_var * 3),
                        h(12, 22),
                    ),
                    (
                        "windows",
                        "windows:exe:<localappdata>/zoom/bin/zoom.exe",
                        "Zoom",
                        None,
                        Some("設計定例ミーティング"),
                        h(13, 15),
                        h(13, 55),
                    ),
                    (
                        "windows",
                        "windows:exe:<localappdata>/figma/figma.exe",
                        "Figma",
                        None,
                        Some("Pastracker Timeline UI"),
                        h(14, 0),
                        h(14, 55 + day_var * 4),
                    ),
                    (
                        "windows",
                        "windows:exe:<pf>/microsoft/edge/application/msedge.exe",
                        "Microsoft Edge",
                        Some("edge"),
                        None,
                        h(14, 55 + day_var * 4),
                        h(15, 38 + day_var * 2),
                    ),
                    (
                        "windows",
                        "windows:exe:<localappdata>/programs/microsoft vs code/code.exe",
                        "Visual Studio Code",
                        None,
                        Some("TimelineCanvasDay.tsx - Pastracker"),
                        h(15, 42 + day_var * 2),
                        h(17, 25 - day_var * 4),
                    ),
                    (
                        "windows",
                        "windows:exe:<localappdata>/obsidian/obsidian.exe",
                        "Obsidian",
                        None,
                        Some("今日の学びメモ"),
                        h(17, 28 - day_var * 4),
                        h(17, 55),
                    ),
                    (
                        "windows",
                        "windows:exe:<localappdata>/slack/app/slack.exe",
                        "Slack",
                        None,
                        Some("日報共有"),
                        h(17, 55),
                        h(18, 12),
                    ),
                    (
                        "android",
                        "android:com.google.android.youtube",
                        "YouTube",
                        None,
                        None,
                        h(12, 30),
                        h(13, 2),
                    ),
                    (
                        "android",
                        "android:jp.naver.line.android",
                        "LINE",
                        None,
                        None,
                        h(15, 25),
                        h(15, 40),
                    ),
                    (
                        "android",
                        "android:com.twitter.android",
                        "X",
                        None,
                        None,
                        h(19, 10),
                        h(19, 36),
                    ),
                ]
            };

            for (idx, (os, app_key, app_name, bf, title, s, e)) in blocks.into_iter().enumerate() {
                let eff_e = if day_back == 0 { e.min(now_ms) } else { e };
                if eff_e <= s {
                    continue;
                }
                let src = if os == "android" { and_src } else { win_src };
                let rec = IngestRecord::AppSession {
                    record_id: deterministic_record_id(
                        src,
                        &format!("seed_app:{day_back}:{idx}:{s}"),
                    ),
                    app_key: app_key.to_string(),
                    app_name: Some(app_name.to_string()),
                    browser_family: bf.map(|v| v.to_string()),
                    window_title: title.map(|v| v.to_string()),
                    start_at: s,
                    end_at: eff_e,
                    quality: 0,
                    is_continued: 0,
                };
                Self::insert_cached_record(&tx, src, os, bf, &rec, NameSource::Local)?;
            }

            if !is_weekend {
                let lunch_s = h(12, 22);
                let lunch_e = if day_back == 0 {
                    h(13, 12).min(now_ms)
                } else {
                    h(13, 12)
                };
                if lunch_e > lunch_s {
                    let idle = IngestRecord::DeviceState {
                        record_id: deterministic_record_id(
                            win_src,
                            &format!("seed_idle:{day_back}:{lunch_s}"),
                        ),
                        state_kind: "presence".to_string(),
                        state: "away".to_string(),
                        start_at: lunch_s,
                        end_at: lunch_e,
                        quality: 0,
                        is_continued: 0,
                    };
                    Self::insert_cached_record(&tx, win_src, "windows", None, &idle, NameSource::Local)?;
                }
            }

            let web_blocks = if is_weekend {
                vec![
                    ("https://zenn.dev/topics/rust", "zenn.dev", "Rust に関する記事一覧 - Zenn", h(10, 10), h(10, 32)),
                    ("https://zenn.dev/articles/tauri-v2-perf", "zenn.dev", "Tauri v2 の省メモリ常駐設計 - Zenn", h(10, 32), h(10, 48)),
                    ("https://www.youtube.com/watch?v=weekend01", "youtube.com", "システム設計解説動画 - YouTube", h(10, 48), h(11, 18)),
                    ("https://chatgpt.com/c/pastracker-ideas", "chatgpt.com", "Pastracker UI アイデア整理", h(15, 50 - day_var * 5), h(16, 25)),
                    ("https://news.yahoo.co.jp/", "news.yahoo.co.jp", "Yahoo!ニュース", h(16, 25), h(17, 8)),
                ]
            } else {
                vec![
                    ("https://github.com/cloudflare/workers-sdk", "github.com", "cloudflare/workers-sdk: Cloudflare Workers CLI", h(10, 0), h(10, 14)),
                    ("https://github.com/cloudflare/workers-sdk/pulls", "github.com", "Pull requests · cloudflare/workers-sdk", h(10, 14), h(10, 22)),
                    ("https://zenn.dev/topics/rust", "zenn.dev", "Rust に関する記事一覧 - Zenn", h(10, 22), h(10, 36)),
                    ("https://zenn.dev/topics/tauri", "zenn.dev", "Tauri に関する記事一覧 - Zenn", h(10, 36), h(10, 46 - week_shift * 6)),
                    ("https://claude.ai/chat/pastracker-arch", "claude.ai", "Pastracker 週間レビュー設計検討", h(14, 55 + day_var * 4), h(15, 16 + day_var * 2)),
                    ("https://www.youtube.com/watch?v=focusbreak", "youtube.com", "作業用BGM / 技術ニュース - YouTube", h(15, 16 + day_var * 2), h(15, 29 + day_var * 2)),
                    ("https://news.yahoo.co.jp/", "news.yahoo.co.jp", "Yahoo!ニュース", h(15, 29 + day_var * 2), h(15, 36 + day_var * 2)),
                ]
            };
            for (idx, (url, domain, title, s, e)) in web_blocks.into_iter().enumerate() {
                let eff_e = if day_back == 0 { e.min(now_ms) } else { e };
                if eff_e <= s {
                    continue;
                }
                let ws = IngestRecord::WebSession {
                    record_id: deterministic_record_id(
                        edge_src,
                        &format!("seed_ws:{day_back}:{idx}:{s}"),
                    ),
                    browser_family: Some("edge".to_string()),
                    url: url.to_string(),
                    domain: domain.to_string(),
                    title: Some(title.to_string()),
                    start_at: s,
                    end_at: eff_e,
                    quality: 0,
                    is_continued: 0,
                };
                  Self::insert_cached_record(&tx, edge_src, "windows", Some("edge"), &ws, NameSource::Local)?;

                let wv = IngestRecord::WebVisit {
                    record_id: deterministic_record_id(
                        edge_src,
                        &format!("seed_wv:{day_back}:{idx}:{s}"),
                    ),
                    url: url.to_string(),
                    domain: domain.to_string(),
                    title: Some(title.to_string()),
                    visited_at: s,
                    origin_kind: 0,
                    origin_visit_id: Some(format!("v{day_back}{idx}")),
                };
                  Self::insert_cached_record(&tx, edge_src, "windows", Some("edge"), &wv, NameSource::Local)?;
            }

            let mob_t = h(12, 35);
            if day_back > 0 || mob_t < now_ms {
                let mob_v = IngestRecord::WebVisit {
                    record_id: deterministic_record_id(and_src, &format!("seed_mob_wv:{day_back}")),
                    url: "https://developer.android.com/about/versions/17?hl=ja".to_string(),
                    domain: "developer.android.com".to_string(),
                    title: Some("Android 17 の動作変更点 - Android デベロッパー".to_string()),
                    visited_at: mob_t,
                    origin_kind: 1,
                    origin_visit_id: None,
                };
                Self::insert_cached_record(&tx, and_src, "android", None, &mob_v, NameSource::Local)?;
            }
        }

        tx.commit()?;
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn v11_icon_upgrade_preserves_history_and_requests_metadata_only() -> rusqlite::Result<()> {
        let store = LocalStore::open_in_memory()?;
        store.set_kv("last_pull_batch_seq", "123")?;
        store.set_kv("last_pull_meta_seq", "17")?;
        store.conn.execute_batch(
            "DROP TABLE app_icon_checks;
             INSERT INTO cached_app_sessions(source_id, start_at, record_id, end_at, os, app_key)
             VALUES ('pc', 100, 'old', 200, 'windows', 'windows:exe:old.exe');
             PRAGMA user_version = 11;",
        )?;
        let upgraded = LocalStore::init(store.conn)?;
        assert_eq!(upgraded.query_app_sessions(0, 300)?.len(), 1);
        assert_eq!(upgraded.app_icons_due("pc", "windows", 300)?, ["windows:exe:old.exe"]);
        assert_eq!(upgraded.get_kv("last_pull_batch_seq")?.as_deref(), Some("123"));
        assert_eq!(upgraded.get_kv("last_pull_meta_seq")?.as_deref(), Some("17"));
        assert_eq!(upgraded.get_kv("replay_icon_meta")?.as_deref(), Some("1"));
        Ok(())
    }

    #[test]
    fn outdated_prerelease_schema_resets_cleanly_to_current_version() -> rusqlite::Result<()> {
        let conn = Connection::open_in_memory()?;
        conn.execute_batch(
            "PRAGMA user_version = 8;
             CREATE TABLE daily_goals (logical_date TEXT PRIMARY KEY);
             CREATE TABLE apps_meta (app_key TEXT PRIMARY KEY, legacy_col TEXT);",
        )?;
        let store = LocalStore::init(conn)?;
        let ver: i32 = store.conn.query_row("PRAGMA user_version;", [], |r| r.get(0))?;
        assert_eq!(ver, LOCAL_DB_SCHEMA_VERSION);
        let obsolete: i64 = store.conn.query_row(
            "SELECT COUNT(*) FROM sqlite_schema WHERE name = 'daily_goals'",
            [],
            |r| r.get(0),
        )?;
        assert_eq!(obsolete, 0);
        let cat_count: i64 = store.conn.query_row(
            "SELECT COUNT(*) FROM categories WHERE is_deleted = 0",
            [],
            |r| r.get(0),
        )?;
        assert!(cat_count > 0);
        Ok(())
    }
}
