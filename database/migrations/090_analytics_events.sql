-- 090: E5-5 / A-14. First-party pseudonymous pilot analytics events table.
-- Stores only allowlisted event names, occurred_at, optional 64-hex HMAC actor_key,
-- and strictly validated non-PII JSONB properties. Bounded retention purged by worker.

CREATE TABLE IF NOT EXISTS analytics_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_name TEXT NOT NULL CHECK (event_name IN (
    'otp_requested',
    'otp_verified',
    'profile_saved',
    'link_path_started',
    'link_completed',
    'calendar_opened',
    'event_published',
    'push_received',
    'push_opened',
    'rsvp_submitted',
    'chat_from_event',
    'error_shown'
  )),
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  actor_key CHAR(64),
  properties JSONB NOT NULL DEFAULT '{}'::jsonb,
  CONSTRAINT chk_analytics_actor_key_hex CHECK (actor_key IS NULL OR actor_key ~ '^[0-9a-f]{64}$'),
  CONSTRAINT chk_analytics_properties_object CHECK (jsonb_typeof(properties) = 'object')
);

CREATE INDEX IF NOT EXISTS idx_analytics_events_occurred_at
  ON analytics_events (occurred_at);

CREATE INDEX IF NOT EXISTS idx_analytics_events_name_occurred
  ON analytics_events (event_name, occurred_at);

ALTER TABLE notification_dispatches
  ADD COLUMN IF NOT EXISTS device_received_at TIMESTAMPTZ;
