-- Pastracker D1 Migration 0004: Two-Step Mutual Confirmation for Mode A Pairing Invites
-- Ensures Mode A invites NEVER upload encrypted E2EE master keys or mint tokens until
-- the registered device explicitly confirms the joining device name + 6-digit SAS code.

ALTER TABLE pairing_sessions ADD COLUMN state TEXT NOT NULL DEFAULT 'waiting_scan';
ALTER TABLE pairing_sessions ADD COLUMN pending_peer_json TEXT NULL;
