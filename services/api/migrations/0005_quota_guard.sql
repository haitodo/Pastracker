-- UTC write reservations and the archive's optimistic concurrency fence.
CREATE TABLE quota_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  write_day INTEGER NOT NULL DEFAULT -1,
  writes INTEGER NOT NULL DEFAULT 0,
  observed_writes INTEGER NOT NULL DEFAULT 0,
  next_write_at INTEGER NOT NULL DEFAULT 0,
  analytics_at INTEGER NOT NULL DEFAULT 0,
  analytics_failed INTEGER NOT NULL DEFAULT 0,
  cpu_high INTEGER NOT NULL DEFAULT 0,
  account_bytes INTEGER NOT NULL DEFAULT 0,
  account_puts INTEGER NOT NULL DEFAULT 0,
  account_gets INTEGER NOT NULL DEFAULT 0,
  reference_bytes INTEGER NOT NULL DEFAULT 0,
  reference_puts INTEGER NOT NULL DEFAULT 0,
  put_month TEXT NOT NULL DEFAULT '',
  put_attempts INTEGER NOT NULL DEFAULT 0,
  gc_revision INTEGER NOT NULL DEFAULT 0,
  archive_revision INTEGER NOT NULL DEFAULT 0 CONSTRAINT archive_snapshot_changed CHECK (archive_revision >= 0),
  last_success INTEGER,
  last_failure INTEGER,
  last_failure_reason TEXT,
  last_error TEXT,
  last_check INTEGER,
  pending_days INTEGER,
  sample_at INTEGER NOT NULL DEFAULT 0,
  sample_bytes INTEGER NOT NULL DEFAULT 0,
  growth_per_day INTEGER NOT NULL DEFAULT 0
);
INSERT INTO quota_state (id) VALUES (1);
CREATE INDEX idx_archive_created ON archive_manifests(created_at);
