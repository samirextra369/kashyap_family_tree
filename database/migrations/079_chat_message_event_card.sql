-- EVT-10 / AC-EVT-10-1: optional calendar event reference on a chat message.
-- Store only event_id; card fields are rendered per viewer at read time.
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS event_id UUID REFERENCES calendar_events(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_chat_messages_event_id ON chat_messages(event_id) WHERE event_id IS NOT NULL;
