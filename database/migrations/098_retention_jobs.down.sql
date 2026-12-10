-- Rollback of 098_retention_jobs.sql. Purged destination hashes and reporter identities cannot be restored,
-- so rows already purged keep NULL and the NOT NULL constraints are only re-added when no such row exists.
ALTER TABLE link_requests DROP COLUMN IF EXISTS personal_data_redacted_at;
ALTER TABLE genealogy_change_requests DROP COLUMN IF EXISTS personal_data_redacted_at;
ALTER TABLE profile_claims DROP COLUMN IF EXISTS personal_data_redacted_at;
DELETE FROM chat_message_reports WHERE reporter_id IS NULL;
DELETE FROM community_comment_reports WHERE reporter_user_id IS NULL;
DELETE FROM community_reports WHERE reporter_user_id IS NULL;
ALTER TABLE chat_message_reports ALTER COLUMN reporter_id SET NOT NULL;
ALTER TABLE community_comment_reports ALTER COLUMN reporter_user_id SET NOT NULL;
ALTER TABLE community_reports ALTER COLUMN reporter_user_id SET NOT NULL;
ALTER TABLE access_invites DROP COLUMN IF EXISTS destination_purged_at;
DELETE FROM access_invites WHERE destination_hash IS NULL;
ALTER TABLE access_invites ALTER COLUMN destination_hash SET NOT NULL;
DROP TABLE IF EXISTS retention_runs;
