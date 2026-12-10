-- AC-EVT-07-2: coalesce organizer RSVP-change notices (one per event/organizer per 2-minute window).
CREATE TABLE calendar_rsvp_notice_pending (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id UUID NOT NULL REFERENCES calendar_events(id) ON DELETE CASCADE,
  organizer_user_id UUID NOT NULL REFERENCES user_accounts(id) ON DELETE CASCADE,
  due_at TIMESTAMPTZ NOT NULL,
  change_count INTEGER NOT NULL DEFAULT 1,
  last_actor_id UUID,
  last_response VARCHAR(20) NOT NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','EMITTED','SKIPPED')),
  outbox_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX uq_rsvp_notice_pending_open ON calendar_rsvp_notice_pending(event_id, organizer_user_id) WHERE status='PENDING';
CREATE INDEX idx_rsvp_notice_pending_due ON calendar_rsvp_notice_pending(due_at) WHERE status='PENDING';
