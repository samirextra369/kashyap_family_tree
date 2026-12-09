-- Rollback of 092_analytics_opt_out.sql.
DROP INDEX IF EXISTS idx_analytics_events_actor_key;
ALTER TABLE user_accounts DROP COLUMN IF EXISTS analytics_opt_out;
