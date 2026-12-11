ALTER TABLE notification_dispatches
  DROP COLUMN IF EXISTS device_opened_at,
  DROP COLUMN IF EXISTS device_app_state;
