-- R1-2 retention jobs (docs/redesign/19 section 2). Purge is OFF by default (RETENTION_PURGE_ENABLED).

-- Run history: category counts only, never row data or ids.
CREATE TABLE retention_runs (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  mode        TEXT NOT NULL CHECK (mode IN ('dry_run', 'purge')),
  counts      JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_retention_runs_mode_created ON retention_runs (mode, created_at DESC);

-- Access invites: the destination hash is deleted, the row (and counts) stay.
ALTER TABLE access_invites ALTER COLUMN destination_hash DROP NOT NULL;
ALTER TABLE access_invites ADD COLUMN destination_purged_at TIMESTAMPTZ;

-- Moderation reports: the reporter identity is deleted, the report and its action stay.
ALTER TABLE community_reports ALTER COLUMN reporter_user_id DROP NOT NULL;
ALTER TABLE community_comment_reports ALTER COLUMN reporter_user_id DROP NOT NULL;
ALTER TABLE chat_message_reports ALTER COLUMN reporter_id DROP NOT NULL;

-- Idempotency markers for payload redaction of closed governance records.
ALTER TABLE profile_claims ADD COLUMN personal_data_redacted_at TIMESTAMPTZ;
ALTER TABLE genealogy_change_requests ADD COLUMN personal_data_redacted_at TIMESTAMPTZ;
ALTER TABLE link_requests ADD COLUMN personal_data_redacted_at TIMESTAMPTZ;
