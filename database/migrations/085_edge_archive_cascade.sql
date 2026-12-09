-- E3-6: Edge-archive cascade (I-11, AC-REV-2..5).
-- Tracks graph_version, marks affected published events stale in the archiving transaction,
-- enqueues bounded re-resolution jobs, and allows system audience revisions without bumping event.version.

CREATE TABLE graph_state (
  id BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id = TRUE),
  graph_version BIGINT NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO graph_state (id, graph_version) VALUES (TRUE, 1);

ALTER TABLE calendar_events
  ADD COLUMN audience_stale_since TIMESTAMPTZ NULL,
  ADD COLUMN audience_stale_alerted_at TIMESTAMPTZ NULL;

CREATE INDEX idx_calendar_events_audience_stale
  ON calendar_events (audience_stale_since)
  WHERE audience_stale_since IS NOT NULL;

CREATE TABLE calendar_audience_reresolve_jobs (
  event_id UUID PRIMARY KEY REFERENCES calendar_events(id) ON DELETE CASCADE,
  enqueued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error_code VARCHAR(100) NULL,
  lease_until TIMESTAMPTZ NULL,
  next_retry_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_calendar_audience_reresolve_due
  ON calendar_audience_reresolve_jobs (next_retry_at, enqueued_at)
  WHERE lease_until IS NULL;

ALTER TABLE calendar_event_revisions ADD COLUMN id UUID NOT NULL DEFAULT uuid_generate_v4();
ALTER TABLE calendar_event_revisions DROP CONSTRAINT calendar_event_revisions_pkey;
ALTER TABLE calendar_event_revisions ADD PRIMARY KEY (id);
ALTER TABLE calendar_event_revisions ALTER COLUMN actor_id DROP NOT NULL;
ALTER TABLE calendar_event_revisions
  ADD COLUMN actor_kind VARCHAR(20) NOT NULL DEFAULT 'USER' CHECK (actor_kind IN ('USER', 'SYSTEM')),
  ADD COLUMN reason VARCHAR(100) NULL;
ALTER TABLE calendar_event_revisions
  ADD CONSTRAINT chk_calendar_event_revisions_actor CHECK (
    (actor_kind = 'USER' AND actor_id IS NOT NULL) OR
    (actor_kind = 'SYSTEM' AND actor_id IS NULL)
  );
CREATE UNIQUE INDEX idx_calendar_event_revisions_user_version
  ON calendar_event_revisions (event_id, version)
  WHERE actor_kind = 'USER';

CREATE FUNCTION cascade_edge_archive_to_calendar() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_person_a UUID;
  v_person_b UUID;
  v_event_id UUID;
BEGIN
  IF TG_TABLE_NAME = 'parent_links' THEN
    v_person_a := OLD.parent_id;
    v_person_b := OLD.child_id;
  ELSIF TG_TABLE_NAME = 'spouse_links' THEN
    v_person_a := OLD.person_id;
    v_person_b := OLD.spouse_id;
  ELSIF TG_TABLE_NAME = 'persons' THEN
    v_person_a := OLD.id;
    v_person_b := NULL;
  ELSE
    RETURN NULL;
  END IF;

  UPDATE graph_state
  SET graph_version = graph_version + 1,
      updated_at = clock_timestamp()
  WHERE id = TRUE;

  FOR v_event_id IN
    SELECT e.id
    FROM calendar_events e
    JOIN calendar_audience_previews cap ON cap.id = e.audience_preview_id
    WHERE e.lifecycle_state = 'ACTIVE'
      AND e.audience_preview_id IS NOT NULL
      AND (
        e.starts_at IS NULL
        OR (e.starts_at AT TIME ZONE 'Asia/Kathmandu')::date >= (clock_timestamp() AT TIME ZONE 'Asia/Kathmandu')::date
        OR (e.recurrence_rule_id IS NOT NULL AND EXISTS (
          SELECT 1 FROM calendar_recurrence_rules rr
          WHERE rr.id = e.recurrence_rule_id AND rr.state = 'APPROVED'
        ))
        OR EXISTS (
          SELECT 1 FROM calendar_recurrence_rules rr
          WHERE rr.source_event_id = e.id AND rr.state = 'APPROVED'
        )
      )
      AND (
        (v_person_b IS NULL AND cap.basis->'nodes' @> jsonb_build_array(jsonb_build_object('id', v_person_a::text)))
        OR (
          v_person_b IS NOT NULL
          AND cap.basis->'nodes' @> jsonb_build_array(jsonb_build_object('id', v_person_a::text))
          AND cap.basis->'nodes' @> jsonb_build_array(jsonb_build_object('id', v_person_b::text))
        )
      )
    ORDER BY e.id
    FOR UPDATE OF e
  LOOP
    UPDATE calendar_events
    SET audience_stale_since = COALESCE(audience_stale_since, clock_timestamp())
    WHERE id = v_event_id;

    INSERT INTO calendar_audience_reresolve_jobs (event_id)
    VALUES (v_event_id)
    ON CONFLICT (event_id) DO NOTHING;
  END LOOP;

  RETURN NULL;
END $$;

CREATE TRIGGER trg_parent_links_delete_cascade
  AFTER DELETE ON parent_links
  FOR EACH ROW EXECUTE FUNCTION cascade_edge_archive_to_calendar();

CREATE TRIGGER trg_parent_links_update_cascade
  AFTER UPDATE OF parent_id, child_id, confidence ON parent_links
  FOR EACH ROW
  WHEN (OLD.confidence = 'VERIFIED' AND (
    NEW.parent_id IS DISTINCT FROM OLD.parent_id OR
    NEW.child_id IS DISTINCT FROM OLD.child_id OR
    NEW.confidence IS DISTINCT FROM OLD.confidence
  ))
  EXECUTE FUNCTION cascade_edge_archive_to_calendar();

CREATE TRIGGER trg_spouse_links_delete_cascade
  AFTER DELETE ON spouse_links
  FOR EACH ROW EXECUTE FUNCTION cascade_edge_archive_to_calendar();

CREATE TRIGGER trg_spouse_links_update_cascade
  AFTER UPDATE OF person_id, spouse_id, confidence, status ON spouse_links
  FOR EACH ROW
  WHEN (OLD.confidence = 'VERIFIED' AND (OLD.status IS NULL OR OLD.status <> 'CANCELLED') AND (
    NEW.person_id IS DISTINCT FROM OLD.person_id OR
    NEW.spouse_id IS DISTINCT FROM OLD.spouse_id OR
    NEW.confidence IS DISTINCT FROM OLD.confidence OR
    NEW.status IS DISTINCT FROM OLD.status
  ))
  EXECUTE FUNCTION cascade_edge_archive_to_calendar();

CREATE TRIGGER trg_persons_archive_cascade
  AFTER UPDATE OF is_archived ON persons
  FOR EACH ROW
  WHEN (OLD.is_archived = FALSE AND NEW.is_archived = TRUE)
  EXECUTE FUNCTION cascade_edge_archive_to_calendar();
