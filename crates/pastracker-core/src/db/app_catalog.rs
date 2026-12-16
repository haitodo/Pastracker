use std::collections::HashMap;

use rusqlite::{Connection, OptionalExtension, Transaction, params};

use super::LocalStore;
use crate::app_names::{AppNameResolver, matches_app_query, observed_name, valid_name};
use crate::crypto::is_valid_png_bytes;
use crate::id::sha256_hex;

const ICON_RETRY_MS: i64 = 3_600_000;

#[derive(Debug, Clone)]
pub struct LocalAppIconRow {
    pub app_key: String,
    pub os: String,
    pub png_bytes: Vec<u8>,
    pub icon_hash: String,
    pub updated_at: i64,
}

fn valid_icon_key(os: &str, key: &str) -> bool {
    let prefixes: &[&str] = match os {
        "android" => &["android:"],
        "windows" => &["windows:exe:", "windows:aumid:"],
        _ => return false,
    };
    key.len() <= 512
        && prefixes
            .iter()
            .any(|p| key.starts_with(p) && key.len() > p.len())
}

#[derive(Clone, Copy)]
pub(super) enum NameSource {
    Synced = 1,
    Local = 2,
    Registered = 3,
}

impl LocalStore {
    pub(super) fn cache_name(
        conn: &Connection,
        key: &str,
        os: &str,
        name: &str,
        at: i64,
        source: NameSource,
    ) -> rusqlite::Result<()> {
        conn.prepare_cached(
            "INSERT INTO app_metadata_cache (app_key, os, app_name, resolved_at, name_source)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(app_key) DO UPDATE SET app_name = excluded.app_name,
                 name_source = excluded.name_source, resolved_at = excluded.resolved_at, is_uninstalled = 0
             WHERE excluded.name_source > app_metadata_cache.name_source
                OR (excluded.name_source = app_metadata_cache.name_source
                    AND excluded.resolved_at >= app_metadata_cache.resolved_at
                    AND (excluded.app_name <> app_metadata_cache.app_name
                         OR excluded.resolved_at - app_metadata_cache.resolved_at >= 86400000))",
        )?.execute(params![key, os, name, at, source as i32])?;
        Ok(())
    }

    pub fn remember_local_app_name(
        &self,
        key: &str,
        os: &str,
        name: &str,
        at: i64,
    ) -> rusqlite::Result<()> {
        if let Some(name) = observed_name(key, name) {
            Self::cache_name(&self.conn, key, os, name, at, NameSource::Local)?;
        }
        Ok(())
    }

    /// A local registration outranks file descriptions and synced observations.
    /// It is still an automatic name, so manual overrides remain independent.
    pub fn remember_registered_app_name(
        &self,
        key: &str,
        name: &str,
        at: i64,
    ) -> rusqlite::Result<()> {
        if let Some(name) = observed_name(key, name) {
            Self::cache_name(&self.conn, key, "windows", name, at, NameSource::Registered)?;
        }
        Ok(())
    }

    /// Recheck even recently cached file descriptions when a Shell catalog
    /// becomes available. Only request keys already observed on this device.
    pub fn repair_windows_registrations(
        &self,
        source_id: &str,
        now: i64,
        lookup: impl Fn(&str) -> Option<String>,
    ) -> rusqlite::Result<()> {
        let privacy = self.load_privacy_engine();
        let keys = self
            .conn
            .prepare(
                "SELECT app_key FROM cached_app_sessions WHERE source_id = ?1 AND os = 'windows'
             UNION SELECT json_extract(payload_json, '$.key') FROM active_states
             WHERE source_id = ?1 AND json_valid(payload_json)
               AND json_extract(payload_json, '$.kind') = 'app_session'
               AND json_type(payload_json, '$.key') = 'text'",
            )?
            .query_map([source_id], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        // A lookup can now call into Windows. Finish these calls before
        // acquiring a write lock shared with the live collector.
        let mut registrations = Vec::new();
        for key in keys {
            if (key.starts_with("windows:exe:") || key.starts_with("windows:aumid:"))
                && !privacy.is_app_excluded("windows", &key)
                && let Some(raw) = lookup(&key)
            {
                registrations.push((key, raw));
            }
        }
        let tx = self.conn.unchecked_transaction()?;
        for (key, raw) in registrations {
            if let Some(name) = observed_name(&key, &raw) {
                Self::cache_name(&tx, &key, "windows", name, now, NameSource::Registered)?;
            }
        }
        // Correct outgoing observations only while the batch is still editable.
        tx.execute(
            "UPDATE pending_logs SET payload_json = json_set(payload_json, '$.app_name', c.app_name)
             FROM app_metadata_cache c
             WHERE pending_logs.source_id = ?1 AND pending_logs.assigned_batch_id IS NULL
               AND pending_logs.kind = 'app_session' AND json_valid(payload_json)
               AND c.os = 'windows' AND c.name_source = 3
               AND json_extract(payload_json, '$.app_key') = c.app_key
               AND json_extract(payload_json, '$.app_name') IS NOT c.app_name",
            [source_id],
        )?;
        tx.commit()
    }

    /// File descriptions and Android package labels are a lower-priority fallback.
    pub fn app_names_due(
        &self,
        source_id: &str,
        os: &str,
        now: i64,
    ) -> rusqlite::Result<Vec<String>> {
        let privacy = self.load_privacy_engine();
        let prefix = if os == "android" {
            "android:"
        } else {
            "windows:exe:"
        };
        let mut names: Vec<String> = self
            .conn
            .prepare(
                "SELECT DISTINCT s.app_key FROM cached_app_sessions s
             LEFT JOIN app_metadata_cache c ON s.app_key = c.app_key
             WHERE s.source_id = ?1 AND s.os = ?2
               AND (c.name_source IS NULL OR c.name_source < 2 OR (c.name_source = 2 AND c.resolved_at < ?3))",
            )?
            .query_map(params![source_id, os, now - 7 * 86_400_000], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        names.retain(|key| key.starts_with(prefix) && !privacy.is_app_excluded(os, key));
        Ok(names)
    }

    pub fn remember_android_names(
        &self,
        names: &std::collections::HashMap<String, String>,
        now: i64,
    ) -> rusqlite::Result<()> {
        let tx = self.conn.unchecked_transaction()?;
        for (key, raw) in names {
            if key.starts_with("android:")
                && let Some(name) = observed_name(key, raw)
            {
                Self::cache_name(&tx, key, "android", name, now, NameSource::Local)?;
            }
        }
        // Only enrich records that have not been assigned to a sync batch.
        tx.execute(
            "UPDATE pending_logs SET payload_json = json_set(payload_json, '$.app_name', c.app_name)
             FROM app_metadata_cache c
             WHERE pending_logs.assigned_batch_id IS NULL AND pending_logs.kind = 'app_session'
               AND c.os = 'android' AND c.name_source = 2 AND json_valid(payload_json)
               AND json_extract(payload_json, '$.app_key') = c.app_key
               AND json_extract(payload_json, '$.app_name') IS NULL", [],
        )?;
        tx.commit()
    }

    pub fn load_app_names(&self) -> rusqlite::Result<AppNameResolver> {
        let mut names = AppNameResolver::default();
        let mut stmt = self.conn.prepare_cached(
            "SELECT app_key, custom_name, 1 FROM app_custom_names WHERE custom_name IS NOT NULL
             UNION ALL SELECT app_key, app_name, 0 FROM app_metadata_cache",
        )?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let key: String = row.get(0)?;
            let raw: String = row.get(1)?;
            if row.get::<_, bool>(2)? {
                if let Some(name) = valid_name(&key, &raw) {
                    names.custom.insert(key, name.to_owned());
                }
            } else if let Some(name) = observed_name(&key, &raw) {
                names.known.insert(key, name.to_owned());
            }
        }
        Ok(names)
    }

    /// Android has no window-title index. Resolve matching packages locally, including
    /// names retained after their sessions have aged out of the 30-day cache.
    pub(crate) fn matching_android_keys(&self, query: &str) -> rusqlite::Result<Vec<String>> {
        let names = self.load_app_names()?;
        let mut keys = self.conn.prepare_cached(
            "SELECT app_key FROM cached_app_sessions WHERE os = 'android'
             UNION SELECT app_key FROM app_metadata_cache WHERE os = 'android'
             UNION SELECT app_key FROM app_custom_names WHERE app_key GLOB 'android:*'
             UNION SELECT app_key FROM app_icons WHERE os = 'android'
             UNION SELECT app_key FROM apps_meta WHERE os = 'android'",
        )?;
        let q = query.trim().to_lowercase();
        let mut matches = Vec::new();
        for key in keys.query_map([], |r| r.get::<_, String>(0))? {
            let key = key?;
            if matches_app_query(&key, &names.resolve(&key, None, None), None, &q) {
                matches.push(key);
            }
        }
        Ok(matches)
    }

    /// A NULL row is an explicit reset. A missing row has never been edited.
    pub(super) fn write_custom_name(
        tx: &Transaction<'_>,
        key: &str,
        name: Option<&str>,
        at: i64,
        queue: bool,
    ) -> rusqlite::Result<()> {
        let changed = tx.execute(
            "INSERT INTO app_custom_names (app_key, custom_name, name_updated_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(app_key) DO UPDATE SET custom_name = excluded.custom_name,
                 name_updated_at = excluded.name_updated_at
             WHERE excluded.name_updated_at >= app_custom_names.name_updated_at",
            params![key, name, at],
        )?;
        if queue && changed != 0 {
            let payload =
                serde_json::json!({"app_key": key, "display_name": name, "reset": name.is_none()});
            // A delayed acknowledgement must only remove the edit it sent.
            tx.execute(
                "DELETE FROM pending_mutations WHERE entity_kind = 'app_name'
                        AND json_extract(payload_json, '$.app_key') = ?1",
                [key],
            )?;
            Self::queue_mutation_tx(
                tx,
                &format!("app-name:{at}:{key}"),
                "app_name",
                at,
                &payload.to_string(),
            )?;
        }
        Ok(())
    }

    pub fn set_app_custom_name(
        &self,
        key: &str,
        name: Option<&str>,
        now: i64,
    ) -> Result<(), String> {
        let name = name
            .map(|s| valid_name(key, s).ok_or("アプリ名に識別子やパスは使えません。"))
            .transpose()?;
        let at = self.next_hlc_timestamp(now).map_err(|e| e.to_string())?;
        let tx = self
            .conn
            .unchecked_transaction()
            .map_err(|e| e.to_string())?;
        Self::write_custom_name(&tx, key, name, at, true).map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())
    }

    /// Retained local labels and prior checks outlive the 30-day session cache.
    /// Never probe arbitrary paths from another device's synced metadata.
    pub fn app_icons_due(
        &self,
        source_id: &str,
        os: &str,
        now: i64,
    ) -> rusqlite::Result<Vec<String>> {
        let privacy = self.load_privacy_engine();
        let mut keys: Vec<String> = self
            .conn
            .prepare(
                "SELECT k.app_key FROM (
                    SELECT app_key FROM cached_app_sessions
                    WHERE source_id = ?1 AND os = ?2
                    UNION
                    SELECT app_key FROM app_metadata_cache WHERE os = ?2 AND name_source >= 2
                    UNION
                    SELECT app_key FROM app_icon_checks
                    UNION
                    SELECT json_extract(payload_json, '$.key') FROM active_states
                    WHERE source_id = ?1 AND json_valid(payload_json)
                      AND json_extract(payload_json, '$.kind') = 'app_session'
                      AND json_type(payload_json, '$.key') = 'text'
                 ) k
                 LEFT JOIN app_icons i ON k.app_key = i.app_key
                 LEFT JOIN app_icon_checks c ON k.app_key = c.app_key
                 WHERE (c.failure IS NULL AND (i.app_key IS NULL OR COALESCE(c.checked_at, i.updated_at) <= ?3))
                    OR (c.failure IS NOT NULL AND c.checked_at <= ?4)
                 ORDER BY c.checked_at IS NOT NULL, c.checked_at, i.app_key IS NOT NULL, k.app_key",
            )?
            .query_map(params![source_id, os, now - 7 * 86_400_000, now - ICON_RETRY_MS], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        keys.retain(|key| valid_icon_key(os, key) && !privacy.is_app_excluded(os, key));
        Ok(keys)
    }

    /// UI cache misses use the worker's retry window, even after a sync or restart.
    pub fn can_extract_missing_icon(
        &self,
        os: &str,
        key: &str,
        now: i64,
    ) -> rusqlite::Result<bool> {
        if !valid_icon_key(os, key) || self.load_privacy_engine().is_app_excluded(os, key) {
            return Ok(false);
        }
        self.conn.query_row(
            "SELECT NOT EXISTS(SELECT 1 FROM app_icon_checks
             WHERE app_key = ?1 AND failure IS NOT NULL AND checked_at > ?2)",
            params![key, now - ICON_RETRY_MS],
            |r| r.get(0),
        )
    }

    pub fn record_icon_failure(
        &self,
        os: &str,
        key: &str,
        reason: &str,
        now: i64,
    ) -> rusqlite::Result<()> {
        if !valid_icon_key(os, key) || self.load_privacy_engine().is_app_excluded(os, key) {
            return Ok(());
        }
        // Only persist known codes. Exception messages can contain paths or package data.
        let code = match reason {
            "package" | "permission" | "missing" | "render" | "storage" => reason,
            _ => "extract",
        };
        self.conn.execute(
            "INSERT INTO app_icon_checks(app_key, checked_at, failure) VALUES (?1, ?2, ?3)
             ON CONFLICT(app_key) DO UPDATE SET checked_at = excluded.checked_at, failure = excluded.failure
             WHERE excluded.checked_at >= app_icon_checks.checked_at",
            params![key, now, code],
        )?;
        Ok(())
    }

    /// Same diagnostic text for both frontends. No device-local errors are synced.
    pub fn app_icon_status(&self, key: &str) -> rusqlite::Result<String> {
        let os = if key.starts_with("android:") {
            "android"
        } else {
            "windows"
        };
        if !valid_icon_key(os, key) {
            return Ok("この識別子はアイコン同期の対象外です".into());
        }
        if self.load_privacy_engine().is_app_excluded(os, key) {
            return Ok("除外設定によりアイコンを同期しません".into());
        }
        let (failure, present, synced): (Option<String>, bool, bool) = self.conn.query_row(
            "SELECT (SELECT failure FROM app_icon_checks WHERE app_key = ?1),
                    EXISTS(SELECT 1 FROM app_icons WHERE app_key = ?1),
                    EXISTS(SELECT 1 FROM app_icons WHERE app_key = ?1 AND synced_hash = icon_hash)",
            [key],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        let state = if synced {
            "同期済み"
        } else if present {
            "次回の同期で送信"
        } else {
            "画像未取得"
        };
        let Some(code) = failure else {
            return Ok(state.into());
        };
        let reason = match code.as_str() {
            "package" => "未インストール、または Android からアプリを参照できません",
            "permission" => "Android がアクセスを許可していません",
            "missing" => "アプリの登録情報や実行ファイルが見つかりません",
            "render" => "アイコンを画像に変換できませんでした",
            "storage" => "画像を保存できませんでした",
            _ => "アプリからアイコンを取得できませんでした",
        };
        Ok(format!("{state} · {reason}"))
    }

    /// Only changed pixels (PNG hashes) queue a new encrypted version.
    pub fn remember_app_icons(
        &self,
        os: &str,
        icons: &HashMap<String, Vec<u8>>,
        now: i64,
    ) -> rusqlite::Result<usize> {
        let privacy = self.load_privacy_engine();
        let hlc_ts = self.next_hlc_timestamp(now)?;
        let tx = self.conn.unchecked_transaction()?;
        let mut stored = 0usize;
        for (key, png_bytes) in icons {
            if !valid_icon_key(os, key)
                || !is_valid_png_bytes(png_bytes)
                || privacy.is_app_excluded(os, key)
            {
                continue;
            }
            let hash = sha256_hex(png_bytes);
            tx.prepare_cached(
                "INSERT INTO app_icon_checks(app_key, checked_at, local_hash, failure) VALUES (?1, ?2, ?3, NULL)
                 ON CONFLICT(app_key) DO UPDATE SET checked_at = excluded.checked_at,
                   local_hash = excluded.local_hash, failure = NULL",
            )?.execute(params![key, now, hash])?;
            let existing_hash: Option<String> = tx
                .prepare_cached("SELECT icon_hash FROM app_icons WHERE app_key = ?1")?
                .query_row([key], |r| r.get(0))
                .optional()?;
            if existing_hash.as_deref() != Some(hash.as_str()) {
                tx.prepare_cached(
                    "INSERT INTO app_icons (app_key, os, png_bytes, icon_hash, updated_at, synced_hash)
                     VALUES (?1, ?5, ?2, ?3, ?4, NULL)
                     ON CONFLICT(app_key) DO UPDATE SET
                       os = excluded.os,
                       png_bytes = excluded.png_bytes,
                       icon_hash = excluded.icon_hash,
                       updated_at = MAX(app_icons.updated_at + 1, excluded.updated_at),
                       synced_hash = NULL",
                )?
                .execute(params![key, png_bytes, hash, hlc_ts, os])?;
            }
            stored += 1;
        }
        tx.commit()?;
        Ok(stored)
    }

    pub(super) fn upsert_synced_app_icon_tx(
        tx: &Transaction<'_>,
        key: &str,
        os: &str,
        png_bytes: &[u8],
        updated_at: i64,
    ) -> rusqlite::Result<()> {
        if !valid_icon_key(os, key) || !is_valid_png_bytes(png_bytes) {
            return Ok(());
        }
        let hash = sha256_hex(png_bytes);
        tx.prepare_cached(
            "INSERT INTO app_icons (app_key, os, png_bytes, icon_hash, updated_at, synced_hash)
             VALUES (?1, ?2, ?3, ?4, ?5, ?4)
             ON CONFLICT(app_key) DO UPDATE SET
               os = excluded.os,
               png_bytes = excluded.png_bytes,
               icon_hash = excluded.icon_hash,
               updated_at = excluded.updated_at,
               synced_hash = excluded.icon_hash
             WHERE excluded.updated_at >= app_icons.updated_at",
        )?
        .execute(params![key, os, png_bytes, hash, updated_at])?;
        Ok(())
    }

    /// List locally captured app icons that have not yet been acknowledged by the cloud.
    pub fn list_unsynced_app_icons(
        &self,
        os_filter: Option<&str>,
        limit: usize,
    ) -> rusqlite::Result<Vec<LocalAppIconRow>> {
        let privacy = self.load_privacy_engine();
        let cap = limit.clamp(1, 64);
        let mut stmt = self.conn.prepare_cached(
            "SELECT app_key, os, png_bytes, icon_hash, updated_at
             FROM app_icons
             WHERE (?1 IS NULL OR os = ?1)
               AND (synced_hash IS NULL OR synced_hash <> icon_hash)
             ORDER BY updated_at ASC, app_key ASC",
        )?;
        let rows = stmt.query_map([os_filter], |r| {
            Ok(LocalAppIconRow {
                app_key: r.get(0)?,
                os: r.get(1)?,
                png_bytes: r.get(2)?,
                icon_hash: r.get(3)?,
                updated_at: r.get(4)?,
            })
        })?;
        // Apply the limit after exclusions so blocked entries cannot starve the queue.
        let mut valid = Vec::new();
        for row in rows {
            let row = row?;
            if valid_icon_key(&row.os, &row.app_key)
                && !privacy.is_app_excluded(&row.os, &row.app_key)
                && is_valid_png_bytes(&row.png_bytes)
            {
                valid.push(row);
                if valid.len() == cap {
                    break;
                }
            }
        }
        Ok(valid)
    }

    pub fn mark_app_icons_synced(&self, items: &[(String, String)]) -> rusqlite::Result<usize> {
        if items.is_empty() {
            return Ok(0);
        }
        let tx = self.conn.unchecked_transaction()?;
        let mut updated = 0usize;
        {
            let mut stmt = tx.prepare_cached(
                "UPDATE app_icons SET synced_hash = ?2
                 WHERE app_key = ?1 AND icon_hash = ?2",
            )?;
            for (key, hash) in items {
                updated += stmt.execute(params![key, hash])?;
            }
        }
        tx.commit()?;
        Ok(updated)
    }

    pub fn load_app_icon(&self, key: &str) -> rusqlite::Result<Option<(String, Vec<u8>)>> {
        let row: Option<(String, Vec<u8>)> = self
            .conn
            .prepare_cached("SELECT icon_hash, png_bytes FROM app_icons WHERE app_key = ?1")?
            .query_row([key], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()?;
        Ok(row.filter(|(_, png)| is_valid_png_bytes(png)))
    }

    pub fn load_app_icons(
        &self,
        keys: &[String],
    ) -> rusqlite::Result<HashMap<String, (String, Vec<u8>)>> {
        let mut out = HashMap::new();
        if keys.is_empty() {
            return Ok(out);
        }
        let mut stmt = self
            .conn
            .prepare_cached("SELECT icon_hash, png_bytes FROM app_icons WHERE app_key = ?1")?;
        for key in keys {
            if out.contains_key(key) {
                continue;
            }
            if let Some((hash, png)) = stmt
                .query_row([key], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, Vec<u8>>(1)?))
                })
                .optional()?
                && is_valid_png_bytes(&png)
            {
                out.insert(key.clone(), (hash, png));
            }
        }
        Ok(out)
    }
}
