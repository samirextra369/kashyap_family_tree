-- R1-11 MSG-08 (docs/redesign/19 section 2): a member can delete a conversation for themselves, and a group can be closed.
-- conversation_deleted_at hides the conversation for that member only; history_from_sequence is moved past the
-- existing messages so only newer messages show if the conversation continues. Retention hard-deletes the
-- conversation once the rule in doc 19 is met (both sides deleted, or the group was closed more than 90 days ago).
ALTER TABLE chat_participants ADD COLUMN conversation_deleted_at TIMESTAMPTZ;
ALTER TABLE chat_conversations ADD COLUMN closed_at TIMESTAMPTZ;
CREATE INDEX chat_conversations_closed ON chat_conversations(closed_at) WHERE closed_at IS NOT NULL;
CREATE INDEX chat_participants_deleted ON chat_participants(conversation_id) WHERE conversation_deleted_at IS NOT NULL;
