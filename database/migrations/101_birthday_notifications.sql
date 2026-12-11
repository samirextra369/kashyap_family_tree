-- R1-8 / LIFE-01 + AD half of LIFE-02: birthday notifications.
-- * Birthday category toggle (default on) on notification_preferences.
-- * One occurrence per Person per year (unique), scheduled for 08:00 Asia/Kathmandu on the AD date.
-- * Recipient roster per notification outbox record; delivery rechecks it at the last boundary.
-- * Inbox category BIRTHDAY. No names are stored in the outbox, inbox or dispatch payload.
-- BS birthdays are NOT built here: they stay blocked on D-04 (BS conversion dataset approval).

ALTER TABLE notification_preferences
  ADD COLUMN IF NOT EXISTS birthdays_enabled BOOLEAN NOT NULL DEFAULT TRUE;

CREATE TABLE birthday_occurrences (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  person_id UUID NOT NULL REFERENCES persons(id) ON DELETE CASCADE,
  occurrence_year INTEGER NOT NULL CHECK (occurrence_year BETWEEN 1900 AND 2200),
  -- The AD civil date celebrated (28 Feb for a 29 Feb birth in a non-leap year).
  celebrate_on DATE NOT NULL,
  due_at TIMESTAMPTZ NOT NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','EMITTED','SKIPPED','EXPIRED')),
  skip_reason VARCHAR(40),
  recipient_count INTEGER NOT NULL DEFAULT 0,
  outbox_id UUID REFERENCES audit_outbox(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_birthday_person_year UNIQUE (person_id, occurrence_year)
);
CREATE INDEX idx_birthday_occurrences_due ON birthday_occurrences (due_at, id) WHERE status = 'PENDING';

CREATE TABLE birthday_notification_recipients (
  occurrence_id UUID NOT NULL REFERENCES birthday_occurrences(id) ON DELETE CASCADE,
  outbox_id UUID NOT NULL REFERENCES audit_outbox(id),
  user_id UUID NOT NULL REFERENCES user_accounts(id) ON DELETE CASCADE,
  PRIMARY KEY (outbox_id, user_id),
  CONSTRAINT uq_birthday_recipient_occurrence UNIQUE (occurrence_id, user_id)
);

ALTER TABLE notification_inbox DROP CONSTRAINT notification_inbox_category_check;
ALTER TABLE notification_inbox ADD CONSTRAINT notification_inbox_category_check
  CHECK (category IN ('WORKFLOW','CHAT','EVENT','BROADCAST','BIRTHDAY'));
