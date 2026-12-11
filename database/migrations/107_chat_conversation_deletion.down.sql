DROP INDEX IF EXISTS chat_participants_deleted;
DROP INDEX IF EXISTS chat_conversations_closed;
ALTER TABLE chat_conversations DROP COLUMN IF EXISTS closed_at;
ALTER TABLE chat_participants DROP COLUMN IF EXISTS conversation_deleted_at;
