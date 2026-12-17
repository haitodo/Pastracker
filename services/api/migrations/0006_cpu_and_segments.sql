-- These hints and the archive checkpoint are updated in existing transactions.
ALTER TABLE quota_state ADD COLUMN cpu_json TEXT;
ALTER TABLE quota_state ADD COLUMN batch_records INTEGER NOT NULL DEFAULT 20;
ALTER TABLE quota_state ADD COLUMN archive_cursor TEXT;
ALTER TABLE archive_manifests ADD COLUMN segment_start INTEGER;
ALTER TABLE archive_manifests ADD COLUMN segment_end INTEGER;
ALTER TABLE archive_manifests ADD COLUMN segment_start_key TEXT;
ALTER TABLE archive_manifests ADD COLUMN segment_end_key TEXT;
CREATE INDEX idx_archive_segment ON archive_manifests(partition_day, status, segment_start);
