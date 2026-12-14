use rusqlite::{Connection, Transaction, params};

use super::LocalStore;
use crate::app_names::{AppNameResolver, observed_name, valid_name};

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
}
