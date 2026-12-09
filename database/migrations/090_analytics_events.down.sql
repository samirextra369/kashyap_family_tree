-- Rollback of 090_analytics_events.sql.
DROP INDEX IF EXISTS idx_analytics_events_name_occurred;
DROP INDEX IF EXISTS idx_analytics_events_occurred_at;
DROP TABLE IF EXISTS analytics_events;
