-- Rollback of 095. Refuses if the new settings were modified (version > 1).
DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM application_settings
    WHERE setting_key IN ('linking.sampleReviewDeadlineDays', 'linking.gaSamplingEnabled')
      AND version > 1
  ) THEN
    RAISE EXCEPTION 'Export and reconcile link sample setting changes before rollback';
  END IF;
END $$;

ALTER TABLE application_setting_revisions DISABLE TRIGGER application_setting_history_immutable;
ALTER TABLE application_settings DISABLE TRIGGER application_setting_update;
DELETE FROM application_setting_revisions
  WHERE setting_key IN ('linking.sampleReviewDeadlineDays', 'linking.gaSamplingEnabled');
DELETE FROM application_settings
  WHERE setting_key IN ('linking.sampleReviewDeadlineDays', 'linking.gaSamplingEnabled');
ALTER TABLE application_settings ENABLE TRIGGER application_setting_update;
ALTER TABLE application_setting_revisions ENABLE TRIGGER application_setting_history_immutable;

ALTER TABLE application_settings DROP CONSTRAINT IF EXISTS application_settings_key_check;
ALTER TABLE application_settings DROP CONSTRAINT IF EXISTS application_settings_value_check;

ALTER TABLE application_settings ADD CONSTRAINT application_settings_key_check
  CHECK (setting_key IN (
    'calendar.max_invitees',
    'calendar.max_audience_persons',
    'calendar.max_audience_edges',
    'calendar.preview_ttl_minutes',
    'visibility.relatives_max_distance',
    'calendar.bsConversionApproved',
    'linking.mutualConsentBranches',
    'matching.autoProposeThreshold'
  ));

ALTER TABLE application_settings ADD CONSTRAINT application_settings_value_check
  CHECK (
    CASE
      WHEN setting_key = 'calendar.bsConversionApproved' THEN jsonb_typeof(value) = 'boolean'
      WHEN setting_key = 'linking.mutualConsentBranches' THEN jsonb_typeof(value) = 'array'
      WHEN setting_key = 'matching.autoProposeThreshold' THEN jsonb_typeof(value) = 'number'
        AND (value #>> '{}')::numeric >= 0.55
        AND (value #>> '{}')::numeric <= 0.99
      ELSE jsonb_typeof(value) = 'number'
        AND (value #>> '{}') ~ '^[0-9]+$'
        AND (value #>> '{}')::numeric >= 1
        AND (value #>> '{}')::numeric <= CASE setting_key
          WHEN 'calendar.max_invitees' THEN 100
          WHEN 'calendar.max_audience_persons' THEN 1000
          WHEN 'calendar.max_audience_edges' THEN 10000
          WHEN 'calendar.preview_ttl_minutes' THEN 10
          WHEN 'visibility.relatives_max_distance' THEN 12
        END
    END
  );

DROP INDEX IF EXISTS link_samples_status_deadline_idx;

ALTER TABLE link_requests DROP CONSTRAINT IF EXISTS link_requests_committed_edge_id_fkey;
ALTER TABLE link_requests
  ADD CONSTRAINT link_requests_committed_edge_id_fkey
  FOREIGN KEY (committed_edge_id) REFERENCES parent_links(id);

ALTER TABLE link_requests
  DROP COLUMN IF EXISTS granted_verified_role_id;
