-- Pastracker Cloudflare D1 Schema (v2.0 Zero-Knowledge E2EE)
-- Unified across Windows PC, Browser MV3 Extension, Android OS 17, and Cloudflare R2 Cold Storage:
--   1. End-to-End Encrypted (AES-256-GCM-SIV) zero-knowledge dictionary deduplication:
--      Zero plaintext URLs, page titles, window titles, domains, app keys/names, or categories on D1/R2
--   2. Two-tier Keyed Bloom Filters: 256-bit row filter (bf0..bf7) on D1 dictionaries + 2KB (16,384-bit)
--      monthly partition filter (partition_bf) on archive_manifests to skip >95% of R2 cold GETs
--   3. WITHOUT ROWID clustered primary keys (1 row written per interval, zero secondary index bloat)
--   4. 24-hour max interval invariant + Upsert-Supersede session semantics
--   5. Dual timestamping: client HLC `updated_at` + server monotonic `meta_seq`

PRAGMA foreign_keys = ON;

CREATE TABLE sync_sequences (
  seq_key TEXT PRIMARY KEY,
  seq_val INTEGER NOT NULL
) WITHOUT ROWID;

INSERT INTO sync_sequences (seq_key, seq_val) VALUES ('meta_seq', 0);

CREATE TABLE devices (
  device_id     TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  os            TEXT NOT NULL CHECK (os IN ('windows', 'android')),
  os_version    TEXT NULL,
  device_type   TEXT NOT NULL CHECK (device_type IN ('desktop', 'mobile')),
  registered_at INTEGER NOT NULL,
  last_seen_at  INTEGER NOT NULL
);

CREATE TABLE sources (
  source_no       INTEGER PRIMARY KEY,
  source_id       TEXT NOT NULL UNIQUE,
  device_id       TEXT NOT NULL REFERENCES devices(device_id),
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
  source_no    INTEGER NULL REFERENCES sources(source_no),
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
  title_id  INTEGER PRIMARY KEY,
  title_tag BLOB NOT NULL UNIQUE,
  app_id    INTEGER NOT NULL REFERENCES apps(app_id),
  enc_title BLOB NOT NULL,
  bf0       INTEGER NOT NULL DEFAULT 0,
  bf1       INTEGER NOT NULL DEFAULT 0,
  bf2       INTEGER NOT NULL DEFAULT 0,
  bf3       INTEGER NOT NULL DEFAULT 0,
  bf4       INTEGER NOT NULL DEFAULT 0,
  bf5       INTEGER NOT NULL DEFAULT 0,
  bf6       INTEGER NOT NULL DEFAULT 0,
  bf7       INTEGER NOT NULL DEFAULT 0,
  pbits     BLOB NULL
);

CREATE TABLE web_pages (
  page_id    INTEGER PRIMARY KEY,
  url_tag    BLOB NOT NULL UNIQUE,
  domain_tag BLOB NOT NULL,
  enc_url    BLOB NOT NULL,
  enc_title  BLOB NULL,
  bf0        INTEGER NOT NULL DEFAULT 0,
  bf1        INTEGER NOT NULL DEFAULT 0,
  bf2        INTEGER NOT NULL DEFAULT 0,
  bf3        INTEGER NOT NULL DEFAULT 0,
  bf4        INTEGER NOT NULL DEFAULT 0,
  bf5        INTEGER NOT NULL DEFAULT 0,
  bf6        INTEGER NOT NULL DEFAULT 0,
  bf7        INTEGER NOT NULL DEFAULT 0,
  pbits      BLOB NULL
);
CREATE INDEX idx_web_pages_domain_tag ON web_pages(domain_tag);

CREATE TABLE app_sessions (
  source_no    INTEGER NOT NULL REFERENCES sources(source_no),
  start_at     INTEGER NOT NULL,
  record_id    TEXT NOT NULL,
  end_at       INTEGER NOT NULL,
  app_id       INTEGER NOT NULL REFERENCES apps(app_id),
  title_id     INTEGER NULL REFERENCES app_titles(title_id),
  quality      INTEGER NOT NULL DEFAULT 0 CHECK (quality IN (0, 1, 2)),
  is_continued INTEGER NOT NULL DEFAULT 0 CHECK (is_continued IN (0, 1)),
  PRIMARY KEY (source_no, start_at, record_id),
  CHECK (end_at > start_at AND end_at - start_at <= 86400000)
) WITHOUT ROWID;

CREATE TABLE web_sessions (
  source_no    INTEGER NOT NULL REFERENCES sources(source_no),
  start_at     INTEGER NOT NULL,
  record_id    TEXT NOT NULL,
  end_at       INTEGER NOT NULL,
  page_id      INTEGER NOT NULL REFERENCES web_pages(page_id),
  enc_title    BLOB NULL,
  quality      INTEGER NOT NULL DEFAULT 0 CHECK (quality IN (0, 1, 2)),
  is_continued INTEGER NOT NULL DEFAULT 0 CHECK (is_continued IN (0, 1)),
  PRIMARY KEY (source_no, start_at, record_id),
  CHECK (end_at > start_at AND end_at - start_at <= 86400000)
) WITHOUT ROWID;

CREATE TABLE web_visits (
  source_no       INTEGER NOT NULL REFERENCES sources(source_no),
  visited_at      INTEGER NOT NULL,
  record_id       TEXT NOT NULL,
  page_id         INTEGER NOT NULL REFERENCES web_pages(page_id),
  enc_title       BLOB NULL,
  origin_kind     INTEGER NOT NULL DEFAULT 0 CHECK (origin_kind IN (0, 1, 2)),
  origin_visit_id TEXT NULL,
  PRIMARY KEY (source_no, visited_at, record_id)
) WITHOUT ROWID;
CREATE INDEX idx_web_visits_page_time ON web_visits(page_id, visited_at);

CREATE TABLE device_states (
  source_no    INTEGER NOT NULL REFERENCES sources(source_no),
  start_at     INTEGER NOT NULL,
  record_id    TEXT NOT NULL,
  end_at       INTEGER NOT NULL,
  state_kind   TEXT NOT NULL,
  state        TEXT NOT NULL,
  quality      INTEGER NOT NULL DEFAULT 0 CHECK (quality IN (0, 1, 2)),
  is_continued INTEGER NOT NULL DEFAULT 0 CHECK (is_continued IN (0, 1)),
  PRIMARY KEY (source_no, start_at, record_id),
  CHECK (end_at > start_at AND end_at - start_at <= 86400000)
) WITHOUT ROWID;

CREATE TABLE collection_gaps (
  source_no    INTEGER NOT NULL REFERENCES sources(source_no),
  start_at     INTEGER NOT NULL,
  record_id    TEXT NOT NULL,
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
  batch_id       TEXT NOT NULL UNIQUE,
  source_no      INTEGER NOT NULL REFERENCES sources(source_no),
  min_ts         INTEGER NOT NULL,
  max_ts         INTEGER NOT NULL,
  payload_hash   TEXT NOT NULL,
  committed_at   INTEGER NOT NULL,
  accepted_count INTEGER NOT NULL,
  rejected_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE source_coverage (
  source_no   INTEGER NOT NULL REFERENCES sources(source_no),
  stream_kind TEXT NOT NULL,
  through_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  status      TEXT NOT NULL,
  PRIMARY KEY (source_no, stream_kind)
) WITHOUT ROWID;

CREATE TABLE archive_manifests (
  manifest_id     TEXT PRIMARY KEY,
  stream_kind     TEXT NOT NULL CHECK (stream_kind IN ('app_session', 'web_session', 'web_visit', 'device_state', 'collection_gap')),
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
);
CREATE INDEX idx_archive_lookup ON archive_manifests(stream_kind, status, min_start_at, max_end_at);
CREATE INDEX idx_archive_ym ON archive_manifests(partition_ym, stream_kind, status);

CREATE TABLE health_alerts (
  alert_key        TEXT PRIMARY KEY,
  source_no        INTEGER NOT NULL REFERENCES sources(source_no),
  severity         TEXT NOT NULL,
  first_fired_at   INTEGER NOT NULL,
  last_notified_at INTEGER NOT NULL,
  notify_count     INTEGER NOT NULL DEFAULT 1,
  resolved_at      INTEGER NULL
) WITHOUT ROWID;
