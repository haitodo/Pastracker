-- One-time upgrade for the prerelease TEXT-ID schema also named 0001_init.sql.
-- Run as one D1 file import (atomic). A current database already has this
-- table and will fail here, before any tables are renamed.
CREATE TABLE cloud_storage_state (
  id                  INTEGER PRIMARY KEY CHECK (id = 1),
  d1_size_bytes       INTEGER NOT NULL DEFAULT 0,
  hot_app_sessions    INTEGER NOT NULL DEFAULT 0,
  hot_web_sessions    INTEGER NOT NULL DEFAULT 0,
  hot_web_visits      INTEGER NOT NULL DEFAULT 0,
  hot_device_states   INTEGER NOT NULL DEFAULT 0,
  hot_collection_gaps INTEGER NOT NULL DEFAULT 0,
  updated_at          INTEGER NOT NULL DEFAULT 0
);

-- The old monthly R2 format needs a separate converter. Never discard its
-- manifests or attempt to read those objects as daily PSTA blobs.
CREATE TABLE legacy_preflight (
  monthly_archives INTEGER CHECK (monthly_archives = 0),
  invalid_ids INTEGER CHECK (invalid_ids = 0)
);
WITH activity_ids(id) AS (
  SELECT record_id FROM app_sessions UNION ALL
  SELECT record_id FROM web_sessions UNION ALL
  SELECT record_id FROM web_visits UNION ALL
  SELECT record_id FROM device_states UNION ALL
  SELECT record_id FROM collection_gaps
), ids(id) AS (
  SELECT id FROM activity_ids UNION ALL SELECT batch_id FROM ingest_batches
)
INSERT INTO legacy_preflight
SELECT (SELECT COUNT(*) FROM archive_manifests), COUNT(*) FROM ids
WHERE typeof(id) != 'text' OR id NOT GLOB '????????-????-????-????-????????????'
   OR length(replace(id, '-', '')) != 32 OR replace(id, '-', '') GLOB '*[^0-9a-f]*';
DROP TABLE legacy_preflight;

-- Leave apps (including optional 0002), categories, domains and sync_sequences
-- in place. Keep IDs stable so encrypted dictionaries and pull cursors survive.
ALTER TABLE devices RENAME TO legacy_devices;
ALTER TABLE sources RENAME TO legacy_sources;
ALTER TABLE api_credentials RENAME TO legacy_api_credentials;
ALTER TABLE app_titles RENAME TO legacy_app_titles;
ALTER TABLE web_pages RENAME TO legacy_web_pages;
ALTER TABLE app_sessions RENAME TO legacy_app_sessions;
ALTER TABLE web_sessions RENAME TO legacy_web_sessions;
ALTER TABLE web_visits RENAME TO legacy_web_visits;
ALTER TABLE device_states RENAME TO legacy_device_states;
ALTER TABLE collection_gaps RENAME TO legacy_collection_gaps;
ALTER TABLE ingest_batches RENAME TO legacy_ingest_batches;
ALTER TABLE source_coverage RENAME TO legacy_source_coverage;
ALTER TABLE archive_manifests RENAME TO legacy_archive_manifests;
ALTER TABLE health_alerts RENAME TO legacy_health_alerts;

CREATE TABLE devices (
  device_id     TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  os            TEXT NOT NULL CHECK (os IN ('windows', 'android')),
  os_version    TEXT NULL,
  device_type   TEXT NOT NULL CHECK (device_type IN ('desktop', 'mobile')),
  registered_at INTEGER NOT NULL,
  last_seen_at  INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE sources (
  source_no       INTEGER PRIMARY KEY,
  source_id       TEXT NOT NULL UNIQUE,
  device_id       TEXT NOT NULL,
  source_type     TEXT NOT NULL CHECK (source_type IN ('windows_os', 'browser_ext', 'android_usage')),
  name            TEXT NOT NULL,
  profile_id      TEXT NULL,
  browser_tag     BLOB NULL,
  snoozed_until   INTEGER NULL,
  archived_at     INTEGER NULL,
  created_at      INTEGER NOT NULL,
  last_covered_at INTEGER NULL
);

CREATE TABLE api_credentials (
  token_id     TEXT PRIMARY KEY,
  scope        TEXT NOT NULL CHECK (scope IN ('ingest', 'app_sync')),
  source_no    INTEGER NULL,
  secret_hash  TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER NULL,
  revoked_at   INTEGER NULL
) WITHOUT ROWID;

CREATE TABLE app_titles (
  title_id      INTEGER PRIMARY KEY,
  title_tag     BLOB NOT NULL UNIQUE,
  app_id        INTEGER NOT NULL,
  enc_title     BLOB NOT NULL,
  bf0           INTEGER NOT NULL DEFAULT 0,
  bf1           INTEGER NOT NULL DEFAULT 0,
  bf2           INTEGER NOT NULL DEFAULT 0,
  bf3           INTEGER NOT NULL DEFAULT 0,
  bf4           INTEGER NOT NULL DEFAULT 0,
  bf5           INTEGER NOT NULL DEFAULT 0,
  bf6           INTEGER NOT NULL DEFAULT 0,
  bf7           INTEGER NOT NULL DEFAULT 0,
  pbits         BLOB NULL,
  last_seen_day INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE web_pages (
  page_id       INTEGER PRIMARY KEY,
  url_tag       BLOB NOT NULL UNIQUE,
  domain_tag    BLOB NOT NULL,
  enc_url       BLOB NOT NULL,
  enc_title     BLOB NULL,
  bf0           INTEGER NOT NULL DEFAULT 0,
  bf1           INTEGER NOT NULL DEFAULT 0,
  bf2           INTEGER NOT NULL DEFAULT 0,
  bf3           INTEGER NOT NULL DEFAULT 0,
  bf4           INTEGER NOT NULL DEFAULT 0,
  bf5           INTEGER NOT NULL DEFAULT 0,
  bf6           INTEGER NOT NULL DEFAULT 0,
  bf7           INTEGER NOT NULL DEFAULT 0,
  pbits         BLOB NULL,
  last_seen_day INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE app_sessions (
  source_no    INTEGER NOT NULL,
  start_at     INTEGER NOT NULL,
  record_id    BLOB NOT NULL,
  end_at       INTEGER NOT NULL,
  app_id       INTEGER NOT NULL,
  title_id     INTEGER NULL,
  quality      INTEGER NOT NULL DEFAULT 0 CHECK (quality IN (0, 1, 2)),
  is_continued INTEGER NOT NULL DEFAULT 0 CHECK (is_continued IN (0, 1)),
  PRIMARY KEY (source_no, start_at, record_id),
  CHECK (end_at > start_at AND end_at - start_at <= 86400000)
) WITHOUT ROWID;

CREATE TABLE web_sessions (
  source_no    INTEGER NOT NULL,
  start_at     INTEGER NOT NULL,
  record_id    BLOB NOT NULL,
  end_at       INTEGER NOT NULL,
  page_id      INTEGER NOT NULL,
  enc_title    BLOB NULL,
  quality      INTEGER NOT NULL DEFAULT 0 CHECK (quality IN (0, 1, 2)),
  is_continued INTEGER NOT NULL DEFAULT 0 CHECK (is_continued IN (0, 1)),
  PRIMARY KEY (source_no, start_at, record_id),
  CHECK (end_at > start_at AND end_at - start_at <= 86400000)
) WITHOUT ROWID;

CREATE TABLE web_visits (
  source_no       INTEGER NOT NULL,
  visited_at      INTEGER NOT NULL,
  record_id       BLOB NOT NULL,
  page_id         INTEGER NOT NULL,
  enc_title       BLOB NULL,
  origin_kind     INTEGER NOT NULL DEFAULT 0 CHECK (origin_kind IN (0, 1, 2)),
  origin_visit_id TEXT NULL,
  PRIMARY KEY (source_no, visited_at, record_id)
) WITHOUT ROWID;

CREATE TABLE device_states (
  source_no    INTEGER NOT NULL,
  start_at     INTEGER NOT NULL,
  record_id    BLOB NOT NULL,
  end_at       INTEGER NOT NULL,
  state_kind   TEXT NOT NULL,
  state        TEXT NOT NULL,
  quality      INTEGER NOT NULL DEFAULT 0 CHECK (quality IN (0, 1, 2)),
  is_continued INTEGER NOT NULL DEFAULT 0 CHECK (is_continued IN (0, 1)),
  PRIMARY KEY (source_no, start_at, record_id),
  CHECK (end_at > start_at AND end_at - start_at <= 86400000)
) WITHOUT ROWID;

CREATE TABLE collection_gaps (
  source_no    INTEGER NOT NULL,
  start_at     INTEGER NOT NULL,
  record_id    BLOB NOT NULL,
  end_at       INTEGER NOT NULL,
  stream_kind  TEXT NOT NULL,
  reason       TEXT NOT NULL,
  quality      INTEGER NOT NULL DEFAULT 2 CHECK (quality IN (0, 1, 2)),
  is_continued INTEGER NOT NULL DEFAULT 0 CHECK (is_continued IN (0, 1)),
  PRIMARY KEY (source_no, start_at, record_id),
  CHECK (end_at > start_at AND end_at - start_at <= 86400000)
) WITHOUT ROWID;

CREATE TABLE ingest_batches (
  batch_seq      INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id       BLOB NOT NULL UNIQUE,
  source_no      INTEGER NOT NULL,
  min_ts         INTEGER NOT NULL,
  max_ts         INTEGER NOT NULL,
  payload_hash   TEXT NOT NULL,
  committed_at   INTEGER NOT NULL,
  accepted_count INTEGER NOT NULL,
  rejected_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE source_coverage (
  source_no   INTEGER NOT NULL,
  stream_kind TEXT NOT NULL,
  through_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  status      TEXT NOT NULL,
  PRIMARY KEY (source_no, stream_kind)
) WITHOUT ROWID;

CREATE TABLE archive_manifests (
  manifest_id     BLOB PRIMARY KEY,
  stream_kind     TEXT NOT NULL CHECK (stream_kind IN ('unified_psta', 'app_session', 'web_session', 'web_visit', 'device_state', 'collection_gap')),
  partition_day   TEXT NOT NULL,
  partition_ym    TEXT NOT NULL,
  r2_object_key   TEXT NOT NULL,
  schema_ver      INTEGER NOT NULL,
  min_start_at    INTEGER NOT NULL,
  max_end_at      INTEGER NOT NULL,
  record_count    INTEGER NOT NULL,
  compressed_size INTEGER NOT NULL DEFAULT 0,
  sha256_hex      TEXT NOT NULL,
  partition_bf    BLOB NULL,
  status          TEXT NOT NULL CHECK (status IN ('active', 'superseded')),
  created_at      INTEGER NOT NULL,
  compacted_at    INTEGER NULL
) WITHOUT ROWID;

CREATE TABLE health_alerts (
  alert_key        TEXT PRIMARY KEY,
  source_no        INTEGER NOT NULL,
  severity         TEXT NOT NULL,
  first_fired_at   INTEGER NOT NULL,
  last_notified_at INTEGER NOT NULL,
  notify_count     INTEGER NOT NULL DEFAULT 1,
  resolved_at      INTEGER NULL
) WITHOUT ROWID;

-- Give existing dictionaries a full retention period before orphan collection.
INSERT INTO devices SELECT * FROM legacy_devices;
INSERT INTO sources SELECT * FROM legacy_sources;
INSERT INTO api_credentials SELECT * FROM legacy_api_credentials;
INSERT INTO app_titles SELECT *, unixepoch() / 86400 FROM legacy_app_titles;
INSERT INTO web_pages SELECT *, unixepoch() / 86400 FROM legacy_web_pages;
INSERT INTO app_sessions
SELECT source_no, start_at, unhex(record_id, '-'), end_at,
       app_id, title_id, quality, is_continued
FROM legacy_app_sessions;
INSERT INTO web_sessions
SELECT source_no, start_at, unhex(record_id, '-'), end_at,
       page_id, enc_title, quality, is_continued
FROM legacy_web_sessions;
INSERT INTO web_visits
SELECT source_no, visited_at, unhex(record_id, '-'), page_id,
       enc_title, origin_kind, origin_visit_id
FROM legacy_web_visits;
INSERT INTO device_states
SELECT source_no, start_at, unhex(record_id, '-'), end_at,
       state_kind, state, quality, is_continued
FROM legacy_device_states;
INSERT INTO collection_gaps
SELECT source_no, start_at, unhex(record_id, '-'), end_at,
       stream_kind, reason, quality, is_continued
FROM legacy_collection_gaps;
INSERT INTO ingest_batches
SELECT batch_seq, unhex(batch_id, '-'), source_no, min_ts,
       max_ts, payload_hash, committed_at, accepted_count, rejected_count
FROM legacy_ingest_batches;
INSERT INTO source_coverage SELECT * FROM legacy_source_coverage;
INSERT INTO health_alerts SELECT * FROM legacy_health_alerts;

-- Pruned batches may have advanced AUTOINCREMENT beyond the last retained
-- row. Preserve that high-water mark even when the old batch table is empty.
INSERT INTO ingest_batches
SELECT seq, X'', 0, 0, 0, '', 0, 0, 0 FROM sqlite_sequence
WHERE name = 'legacy_ingest_batches' AND seq > (SELECT COALESCE(MAX(batch_seq), 0) FROM ingest_batches);
DELETE FROM ingest_batches WHERE batch_id = X'';

INSERT INTO cloud_storage_state
SELECT 1, 0,
       (SELECT COUNT(*) FROM app_sessions), (SELECT COUNT(*) FROM web_sessions),
       (SELECT COUNT(*) FROM web_visits), (SELECT COUNT(*) FROM device_states),
       (SELECT COUNT(*) FROM collection_gaps), unixepoch() * 1000;

-- Drop children before their referenced parents. This also releases the old index names.
DROP TABLE legacy_health_alerts;
DROP TABLE legacy_archive_manifests;
DROP TABLE legacy_source_coverage;
DROP TABLE legacy_ingest_batches;
DROP TABLE legacy_collection_gaps;
DROP TABLE legacy_device_states;
DROP TABLE legacy_web_visits;
DROP TABLE legacy_web_sessions;
DROP TABLE legacy_app_sessions;
DROP TABLE legacy_web_pages;
DROP TABLE legacy_app_titles;
DROP TABLE legacy_api_credentials;
DROP TABLE legacy_sources;
DROP TABLE legacy_devices;

CREATE INDEX idx_sources_device ON sources(device_id);
CREATE INDEX idx_app_titles_last_day ON app_titles(last_seen_day);
CREATE INDEX idx_web_pages_domain_tag ON web_pages(domain_tag);
CREATE INDEX idx_web_pages_last_day ON web_pages(last_seen_day);
CREATE INDEX idx_app_sessions_title_time ON app_sessions(title_id, start_at) WHERE title_id IS NOT NULL;
CREATE INDEX idx_web_visits_page_time ON web_visits(page_id, visited_at);
CREATE INDEX idx_ingest_batches_committed ON ingest_batches(committed_at);
CREATE INDEX idx_archive_active_time ON archive_manifests(status, min_start_at, max_end_at);
CREATE INDEX idx_archive_day ON archive_manifests(partition_day, status);
