-- MSG-08 (break-glass half): an admin may read message content only through a dual-approved, time-boxed,
-- scope-limited request. Behind CHAT_BREAK_GLASS_ENABLED (default off). The reason text is never logged or audited.
CREATE TABLE chat_break_glass_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
  requested_by UUID NOT NULL REFERENCES user_accounts(id),
  reason_code VARCHAR(30) NOT NULL CHECK (reason_code IN ('REPORTED_ABUSE','LEGAL_REQUEST','SAFETY_EMERGENCY')),
  reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 1000),
  message_report_id UUID REFERENCES chat_message_reports(id) ON DELETE SET NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'requested' CHECK (status IN ('requested','approved','denied','expired','closed')),
  from_sequence BIGINT NOT NULL,
  to_sequence BIGINT NOT NULL,
  approved_by UUID REFERENCES user_accounts(id),
  approved_at TIMESTAMPTZ,
  denied_by UUID REFERENCES user_accounts(id),
  denied_at TIMESTAMPTZ,
  closed_by UUID REFERENCES user_accounts(id),
  closed_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (from_sequence >= 0 AND to_sequence >= from_sequence),
  CHECK (approved_by IS NULL OR approved_by <> requested_by),
  CHECK (denied_by IS NULL OR denied_by <> requested_by),
  CHECK (status NOT IN ('approved') OR (approved_by IS NOT NULL AND approved_at IS NOT NULL AND expires_at IS NOT NULL)),
  CHECK (status <> 'denied' OR (denied_by IS NOT NULL AND denied_at IS NOT NULL))
);
CREATE INDEX idx_chat_break_glass_status ON chat_break_glass_requests(status, created_at DESC, id);
CREATE INDEX idx_chat_break_glass_conversation ON chat_break_glass_requests(conversation_id);
