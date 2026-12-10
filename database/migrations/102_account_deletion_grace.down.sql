DROP INDEX IF EXISTS idx_user_accounts_deletion_due;
ALTER TABLE user_accounts
  DROP CONSTRAINT IF EXISTS chk_user_accounts_deletion_pair,
  DROP COLUMN IF EXISTS deletion_effective_at,
  DROP COLUMN IF EXISTS deletion_requested_at;
