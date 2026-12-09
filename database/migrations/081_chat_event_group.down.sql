DROP INDEX IF EXISTS uq_chat_event_group;
ALTER TABLE chat_conversations DROP COLUMN IF EXISTS event_id;
