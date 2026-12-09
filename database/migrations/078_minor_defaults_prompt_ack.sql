-- IAM-08 / AC-IAM-08-5 (D-07 pending): when the member acknowledged the one-time "review your privacy settings" prompt after turning 18.
ALTER TABLE user_accounts ADD COLUMN IF NOT EXISTS adult_privacy_prompt_ack_at TIMESTAMPTZ;
