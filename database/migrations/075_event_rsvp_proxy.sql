-- EVT-12 / AC-EVT-12-1/2: RSVP on behalf of an invited Person (proxy_by).
-- A Person can be invited before they have an account; answers are keyed by
-- Person so a later self-answer replaces the proxy one and history keeps both.
ALTER TABLE event_invitations
  ADD COLUMN invited_person_id UUID REFERENCES persons(id),
  ADD COLUMN proxy_by UUID REFERENCES user_accounts(id),
  ADD COLUMN responded_at TIMESTAMPTZ;

-- Existing account invitations belong to the account's Person when known.
UPDATE event_invitations i
SET invited_person_id = u.person_id
FROM user_accounts u
WHERE i.invited_user_id = u.id AND i.invited_person_id IS NULL;

ALTER TABLE event_invitations ALTER COLUMN invited_user_id DROP NOT NULL;

-- Keep one live answer per invited Person (user_accounts.person_id is unique).
WITH ranked AS (
  SELECT id, row_number() OVER (
    PARTITION BY event_id, invited_person_id ORDER BY updated_at DESC, id DESC
  ) AS rn
  FROM event_invitations
  WHERE invited_person_id IS NOT NULL AND revoked_at IS NULL
)
UPDATE event_invitations i SET revoked_at = NOW()
FROM ranked r WHERE i.id = r.id AND r.rn > 1;

CREATE UNIQUE INDEX event_invitations_live_person_uidx
  ON event_invitations(event_id, invited_person_id)
  WHERE invited_person_id IS NOT NULL AND revoked_at IS NULL;

-- Audit trail of every answer, including a proxy answer and a later override.
CREATE TABLE event_rsvp_history (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  event_id UUID NOT NULL REFERENCES calendar_events(id) ON DELETE CASCADE,
  invited_person_id UUID REFERENCES persons(id),
  invited_user_id UUID REFERENCES user_accounts(id),
  rsvp_status VARCHAR(20) NOT NULL,
  notes TEXT,
  proxy_by UUID REFERENCES user_accounts(id),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX event_rsvp_history_event_person_idx
  ON event_rsvp_history(event_id, invited_person_id, recorded_at);
