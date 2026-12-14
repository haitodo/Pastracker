-- Pastracker D1 Migration 0002: Zero-Knowledge Encrypted App Icons
-- Stores bounded AES-256-GCM-SIV encrypted PNG app icons (<= 16 KB plaintext) per app
-- on the `apps` dictionary row so Android app logos sync cleanly to Windows and other devices
-- without inflating `app_sessions` or cold R2 PSTA archive partitions.

ALTER TABLE apps ADD COLUMN enc_icon_meta BLOB NULL;
ALTER TABLE apps ADD COLUMN icon_updated_at INTEGER NULL;
