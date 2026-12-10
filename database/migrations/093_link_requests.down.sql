-- Rollback of 093. Refuses if the new settings were modified (version > 1) or if /link-requests inbox rows remain.
DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM application_settings
    WHERE setting_key IN ('linking.mutualConsentBranches', 'matching.autoProposeThreshold')
      AND version > 1
  ) THEN
    RAISE EXCEPTION 'Export and reconcile linking/matching setting changes before rollback';
  END IF;
END $$;

DELETE FROM notification_inbox WHERE destination = '/link-requests';

ALTER TABLE notification_inbox DROP CONSTRAINT IF EXISTS notification_inbox_destination_check;
ALTER TABLE notification_inbox ADD CONSTRAINT notification_inbox_destination_check
  CHECK (destination IN ('/claims', '/change-requests', '/chat', '/calendar', '/broadcasts', '/community'));

ALTER TABLE application_setting_revisions DISABLE TRIGGER application_setting_history_immutable;
ALTER TABLE application_settings DISABLE TRIGGER application_setting_update;
DELETE FROM application_setting_revisions
  WHERE setting_key IN ('linking.mutualConsentBranches', 'matching.autoProposeThreshold');
DELETE FROM application_settings
  WHERE setting_key IN ('linking.mutualConsentBranches', 'matching.autoProposeThreshold');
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
    'calendar.bsConversionApproved'
  ));

ALTER TABLE application_settings ADD CONSTRAINT application_settings_value_check
  CHECK (
    CASE
      WHEN setting_key = 'calendar.bsConversionApproved' THEN jsonb_typeof(value) = 'boolean'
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

DROP TABLE IF EXISTS link_samples;
DROP TABLE IF EXISTS link_request_receipts;
DROP TABLE IF EXISTS link_requests;

ALTER TABLE parent_links
  DROP COLUMN IF EXISTS source_request_id,
  DROP COLUMN IF EXISTS trust;

ALTER TABLE profile_claims
  DROP COLUMN IF EXISTS via;

ALTER TABLE person_names
  DROP COLUMN IF EXISTS source;

ALTER TABLE persons
  DROP COLUMN IF EXISTS birth_source,
  DROP COLUMN IF EXISTS created_via;
