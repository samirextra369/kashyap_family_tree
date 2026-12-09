DROP TRIGGER IF EXISTS trg_persons_archive_cascade ON persons;
DROP TRIGGER IF EXISTS trg_spouse_links_update_cascade ON spouse_links;
DROP TRIGGER IF EXISTS trg_spouse_links_delete_cascade ON spouse_links;
DROP TRIGGER IF EXISTS trg_parent_links_update_cascade ON parent_links;
DROP TRIGGER IF EXISTS trg_parent_links_delete_cascade ON parent_links;
DROP FUNCTION IF EXISTS cascade_edge_archive_to_calendar();

DROP TABLE IF EXISTS calendar_audience_reresolve_jobs;

DROP INDEX IF EXISTS idx_calendar_events_audience_stale;
ALTER TABLE calendar_events
  DROP COLUMN IF EXISTS audience_stale_alerted_at,
  DROP COLUMN IF EXISTS audience_stale_since;

DROP TABLE IF EXISTS graph_state;

DROP INDEX IF EXISTS idx_calendar_event_revisions_user_version;
DELETE FROM calendar_event_revisions WHERE actor_kind = 'SYSTEM' OR actor_id IS NULL;
ALTER TABLE calendar_event_revisions DROP CONSTRAINT IF EXISTS chk_calendar_event_revisions_actor;
ALTER TABLE calendar_event_revisions
  DROP COLUMN IF EXISTS reason,
  DROP COLUMN IF EXISTS actor_kind;
ALTER TABLE calendar_event_revisions ALTER COLUMN actor_id SET NOT NULL;
ALTER TABLE calendar_event_revisions DROP CONSTRAINT IF EXISTS calendar_event_revisions_pkey;
ALTER TABLE calendar_event_revisions ADD PRIMARY KEY (event_id, version);
ALTER TABLE calendar_event_revisions DROP COLUMN IF EXISTS id;
