-- Pastracker D1 Migration 0003: Zero-Knowledge Multi-Pattern Device Pairing & Per-Device Token Management
-- Key invariants:
--   1. `pairing_sessions` NEVER stores plaintext E2EE master keys or approval-mode credentials.
--   2. `idx_api_credentials_source` enables O(1) per-device credential lookup and revocation without table scans.
--   3. Expired pairing sessions are opportunistically pruned on invite/approval creation.

CREATE INDEX IF NOT EXISTS idx_api_credentials_source ON api_credentials(source_no);

CREATE TABLE pairing_sessions (
  session_id          TEXT PRIMARY KEY,
  mode                TEXT NOT NULL CHECK (mode IN ('invite', 'approval')),
  secret_hash         TEXT NOT NULL,
  enc_bundle          BLOB NULL,
  peer_public_key     BLOB NULL,
  created_by_token_id TEXT NOT NULL,
  claimed_source_no   INTEGER NULL,
  claimed_device_name TEXT NULL,
  created_at          INTEGER NOT NULL,
  expires_at          INTEGER NOT NULL,
  claimed_at          INTEGER NULL
) WITHOUT ROWID;

CREATE INDEX idx_pairing_sessions_expires ON pairing_sessions(expires_at);
