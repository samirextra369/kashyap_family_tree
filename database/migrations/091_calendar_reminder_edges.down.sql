ALTER TABLE notification_preferences
  DROP COLUMN IF EXISTS quiet_hours_timezone,
  DROP COLUMN IF EXISTS quiet_hours_use_device_tz;

DROP INDEX IF EXISTS idx_notification_dispatches_calendar_quiet_coalesce;

ALTER TABLE notification_dispatches
  DROP COLUMN IF EXISTS quiet_deferred;

ALTER TABLE calendar_event_day_reminders
  DROP COLUMN IF EXISTS reminder_kind;
