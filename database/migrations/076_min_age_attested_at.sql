-- IAM-08 / AC-IAM-08-2 (D-07 pending): when the minimum-age rule was checked and passed at profile save.
ALTER TABLE user_accounts ADD COLUMN IF NOT EXISTS min_age_attested_at TIMESTAMPTZ;
