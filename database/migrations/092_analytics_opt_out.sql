-- 092: F-2. Account-level pilot analytics opt-out flag (doc 19 §3, doc 18 §4).
-- Default FALSE = included under legitimate interest with immediate opt-out.
ALTER TABLE user_accounts
  ADD COLUMN IF NOT EXISTS analytics_opt_out BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS idx_analytics_events_actor_key
  ON analytics_events (actor_key)
  WHERE actor_key IS NOT NULL;
