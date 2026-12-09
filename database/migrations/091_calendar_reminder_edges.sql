-- E4-7 (D-12, gated behind CALENDAR_REMINDER_EDGES_ENABLED=false by default):
-- 1. Distinguishes evening-before reminders (for early timed events before 09:00 NPT)
--    from standard 08:00 NPT event-day reminders.
-- 2. Records quiet-hours deferral on calendar push dispatches so a deferred
--    announcement push coalesces with a same-day reminder without dropping inbox items.
-- 3. Adds opt-in device-timezone quiet-hours preferences (NPT remains the default).

ALTER TABLE calendar_event_day_reminders
  ADD COLUMN IF NOT EXISTS reminder_kind VARCHAR(20) NOT NULL DEFAULT 'EVENT_DAY'
    CHECK (reminder_kind IN ('EVENT_DAY', 'EVENING_BEFORE'));

ALTER TABLE notification_dispatches
  ADD COLUMN IF NOT EXISTS quiet_deferred BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS idx_notification_dispatches_calendar_quiet_coalesce
  ON notification_dispatches (recipient_user_id, event_type, delivery_status)
  WHERE channel = 'PUSH' AND event_type = 'CALENDAR_EVENT_CREATED' AND quiet_deferred = TRUE;

ALTER TABLE notification_preferences
  ADD COLUMN IF NOT EXISTS quiet_hours_use_device_tz BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS quiet_hours_timezone VARCHAR(64);
