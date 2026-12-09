-- Rollback of 090_analytics_events.sql.
ALTER TABLE notification_dispatches DROP COLUMN IF EXISTS device_received_at;
DROP INDEX IF EXISTS idx_analytics_events_name_occurred;
DROP INDEX IF EXISTS idx_analytics_events_occurred_at;
DROP TABLE IF EXISTS analytics_events;
