DROP TABLE IF EXISTS event_rsvp_history;
DROP INDEX IF EXISTS event_invitations_live_person_uidx;

-- Person-only invitations cannot satisfy the restored NOT NULL account link.
DELETE FROM event_invitations WHERE invited_user_id IS NULL;

ALTER TABLE event_invitations ALTER COLUMN invited_user_id SET NOT NULL;

ALTER TABLE event_invitations
  DROP COLUMN IF EXISTS responded_at,
  DROP COLUMN IF EXISTS proxy_by,
  DROP COLUMN IF EXISTS invited_person_id;
