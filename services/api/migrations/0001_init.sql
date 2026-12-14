-- Pastracker Cloudflare D1 Schema (v3.1 Clean-Slate Free-Tier Optimized Zero-Knowledge E2EE)
-- Key architectural invariants:
--   1. Zero-Knowledge E2EE (AES-256-GCM-SIV): zero plaintext URLs, titles, domains, app keys/names, or categories
--   2. Zero SQL Foreign-Key declarations on high-volume fact tables (eliminates D1 O(N*M) FK cascade full-table scans)
--   3. Binary BLOB(16) UUID primary keys on all fact/batch/manifest tables (~30% smaller clustered B-trees)
--   4. 7-day lazy-touched `last_seen_day` indexes on `web_pages` & `app_titles` for O(1) bounded orphan GC
--   5. Partial title index on `app_sessions(title_id, start_at) WHERE title_id IS NOT NULL` for pinpoint title search
--   6. Unified UTC-daily `PSTA v1` binary R2 archive manifests with 4 KB (32,768-bit) partition Bloom filters
--   7. Single-row `cloud_storage_state` ledger eliminating `SELECT COUNT(*)` full-table scans

CREATE TABLE sync_sequences (
  seq_key TEXT PRIMARY KEY,
  seq_val INTEGER NOT NULL
) WITHOUT ROWID;

INSERT INTO sync_sequences (seq_key, seq_val) VALUES ('meta_seq', 0);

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

INSERT INTO cloud_storage_state (id, d1_size_bytes, updated_at) VALUES (1, 0, 0);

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
CREATE INDEX idx_sources_device ON sources(device_id);

CREATE TABLE api_credentials (
  token_id     TEXT PRIMARY KEY,
  scope        TEXT NOT NULL CHECK (scope IN ('ingest', 'app_sync')),
  source_no    INTEGER NULL,
  secret_hash  TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER NULL,
  revoked_at   INTEGER NULL
) WITHOUT ROWID;

CREATE TABLE categories (
  category_id TEXT PRIMARY KEY,
  enc_meta    BLOB NOT NULL,
  is_deleted  INTEGER NOT NULL DEFAULT 0 CHECK (is_deleted IN (0, 1)),
  updated_at  INTEGER NOT NULL,
  meta_seq    INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
CREATE INDEX idx_categories_seq ON categories(meta_seq);

CREATE TABLE apps (
  app_id          INTEGER PRIMARY KEY,
  app_tag         BLOB NOT NULL UNIQUE,
  browser_tag     BLOB NULL,
  enc_ingest_meta BLOB NULL,
  name_priority   INTEGER NOT NULL DEFAULT 0,
  enc_name_meta   BLOB NULL,
  name_updated_at INTEGER NULL,
  enc_user_meta   BLOB NULL,
  category_source INTEGER NOT NULL DEFAULT 0,
  updated_at      INTEGER NOT NULL,
  meta_seq        INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_apps_seq ON apps(meta_seq);

CREATE TABLE domains (
  domain_tag      BLOB PRIMARY KEY,
  enc_user_meta   BLOB NOT NULL,
  category_source INTEGER NOT NULL DEFAULT 0,
  updated_at      INTEGER NOT NULL,
  meta_seq        INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
CREATE INDEX idx_domains_seq ON domains(meta_seq);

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
CREATE INDEX idx_app_titles_last_day ON app_titles(last_seen_day);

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
CREATE INDEX idx_web_pages_domain_tag ON web_pages(domain_tag);
CREATE INDEX idx_web_pages_last_day ON web_pages(last_seen_day);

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
CREATE INDEX idx_app_sessions_title_time ON app_sessions(title_id, start_at) WHERE title_id IS NOT NULL;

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
CREATE INDEX idx_web_visits_page_time ON web_visits(page_id, visited_at);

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
CREATE INDEX idx_ingest_batches_committed ON ingest_batches(committed_at);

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
CREATE INDEX idx_archive_active_time ON archive_manifests(status, min_start_at, max_end_at);
CREATE INDEX idx_archive_day ON archive_manifests(partition_day, status);

CREATE TABLE health_alerts (
  alert_key        TEXT PRIMARY KEY,
  source_no        INTEGER NOT NULL,
  severity         TEXT NOT NULL,
  first_fired_at   INTEGER NOT NULL,
  last_notified_at INTEGER NOT NULL,
  notify_count     INTEGER NOT NULL DEFAULT 1,
  resolved_at      INTEGER NULL
) WITHOUT ROWID;
