-- Rollback of 101_birthday_notifications.sql.
DELETE FROM notification_inbox WHERE category = 'BIRTHDAY';
ALTER TABLE notification_inbox DROP CONSTRAINT notification_inbox_category_check;
ALTER TABLE notification_inbox ADD CONSTRAINT notification_inbox_category_check
  CHECK (category IN ('WORKFLOW','CHAT','EVENT','BROADCAST'));
DROP TABLE IF EXISTS birthday_notification_recipients;
DROP TABLE IF EXISTS birthday_occurrences;
ALTER TABLE notification_preferences DROP COLUMN IF EXISTS birthdays_enabled;
