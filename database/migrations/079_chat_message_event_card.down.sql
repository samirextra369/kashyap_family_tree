DROP INDEX IF EXISTS idx_chat_messages_event_id;
ALTER TABLE chat_messages DROP COLUMN IF EXISTS event_id;
