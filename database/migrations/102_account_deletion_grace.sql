-- R1-7 / PRF-09 / doc 19 section 2: account deletion has a 30-day grace period.
-- A request records when it was made and when the worker may complete it. Signing in again clears both.
ALTER TABLE user_accounts
  ADD COLUMN deletion_requested_at TIMESTAMPTZ,
  ADD COLUMN deletion_effective_at TIMESTAMPTZ,
  ADD CONSTRAINT chk_user_accounts_deletion_pair
    CHECK ((deletion_requested_at IS NULL) = (deletion_effective_at IS NULL));

-- The worker scans only pending, not yet completed deletions.
CREATE INDEX idx_user_accounts_deletion_due ON user_accounts (deletion_effective_at)
  WHERE deletion_effective_at IS NOT NULL AND deleted_at IS NULL;
