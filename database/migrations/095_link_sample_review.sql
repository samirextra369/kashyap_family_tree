-- 095: E3-5 + AC-REV-1 Post-hoc link sample review, escalation, GA sampling config, and revert support.

ALTER TABLE link_requests
  ADD COLUMN IF NOT EXISTS granted_verified_role_id UUID NULL;

ALTER TABLE link_requests DROP CONSTRAINT IF EXISTS link_requests_committed_edge_id_fkey;
ALTER TABLE link_requests
  ADD CONSTRAINT link_requests_committed_edge_id_fkey
  FOREIGN KEY (committed_edge_id) REFERENCES parent_links(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS link_samples_status_deadline_idx
  ON link_samples (status, review_deadline_at, id);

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
    'matching.autoProposeThreshold',
    'linking.sampleReviewDeadlineDays',
    'linking.gaSamplingEnabled'
  ));

ALTER TABLE application_settings ADD CONSTRAINT application_settings_value_check
  CHECK (
    CASE
      WHEN setting_key IN ('calendar.bsConversionApproved', 'linking.gaSamplingEnabled') THEN jsonb_typeof(value) = 'boolean'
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
          WHEN 'linking.sampleReviewDeadlineDays' THEN 30
        END
    END
  );

INSERT INTO application_settings (setting_key, value, reason) VALUES
  ('linking.sampleReviewDeadlineDays', '7'::jsonb, 'Initial pilot sample review deadline in days (7d pilot, 14d GA)'),
  ('linking.gaSamplingEnabled', 'false'::jsonb, 'Initial pilot 100% sampling mode (false = 100% pilot, true = GA selector)');

INSERT INTO application_setting_revisions (setting_key, version, new_value, reason, changed_at)
SELECT setting_key, version, value, reason, updated_at
FROM application_settings
WHERE setting_key IN ('linking.sampleReviewDeadlineDays', 'linking.gaSamplingEnabled');
