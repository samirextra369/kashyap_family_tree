-- MSG-03: chat attachments use signed single-use upload intents (ADR-0011) instead of inline base64.
-- The asset itself lives in media_assets (quarantine_status gates every use); this table binds an
-- intent to one conversation and one sender so another user's or conversation's asset cannot be attached.
CREATE TABLE chat_attachment_uploads (
 id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
 conversation_id UUID NOT NULL REFERENCES chat_conversations(id),
 user_id UUID NOT NULL REFERENCES user_accounts(id),
 mime_type VARCHAR(100) NOT NULL CHECK(mime_type IN ('image/png','image/jpeg','image/webp','application/pdf')),
 declared_byte_size INTEGER NOT NULL CHECK(declared_byte_size>0 AND declared_byte_size<=5242880),
 state VARCHAR(20) NOT NULL DEFAULT 'PENDING' CHECK(state IN ('PENDING','RECEIVING','UPLOADED','REJECTED','ATTACHED')),
 asset_id UUID UNIQUE REFERENCES media_assets(id),
 expires_at TIMESTAMPTZ NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX chat_attachment_uploads_user ON chat_attachment_uploads(user_id,created_at);
