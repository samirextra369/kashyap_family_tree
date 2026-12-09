-- EVT-10 / AC-EVT-10-3: one optional chat group conversation per calendar event.
ALTER TABLE chat_conversations ADD COLUMN IF NOT EXISTS event_id UUID REFERENCES calendar_events(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_chat_event_group ON chat_conversations(event_id) WHERE event_id IS NOT NULL;
