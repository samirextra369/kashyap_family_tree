-- Rollback of 088. Refuses if calendar.bsConversionApproved was ever edited (version > 1).
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM application_settings WHERE setting_key = 'calendar.bsConversionApproved' AND version > 1) THEN
    RAISE EXCEPTION 'Export and reconcile BS conversion gate changes before rollback';
  END IF;
END $$;

-- The untouched seed row is removed; the append-only and no-delete triggers are suspended only for this statement pair.
ALTER TABLE application_setting_revisions DISABLE TRIGGER application_setting_history_immutable;
ALTER TABLE application_settings DISABLE TRIGGER application_setting_update;
DELETE FROM application_setting_revisions WHERE setting_key = 'calendar.bsConversionApproved';
DELETE FROM application_settings WHERE setting_key = 'calendar.bsConversionApproved';
ALTER TABLE application_settings ENABLE TRIGGER application_setting_update;
ALTER TABLE application_setting_revisions ENABLE TRIGGER application_setting_history_immutable;

ALTER TABLE application_settings DROP CONSTRAINT application_settings_key_check;
ALTER TABLE application_settings DROP CONSTRAINT application_settings_value_check;

ALTER TABLE application_settings ADD CONSTRAINT application_settings_key_check
  CHECK (setting_key IN (
    'calendar.max_invitees',
    'calendar.max_audience_persons',
    'calendar.max_audience_edges',
    'calendar.preview_ttl_minutes',
    'visibility.relatives_max_distance'
  ));

ALTER TABLE application_settings ADD CONSTRAINT application_settings_value_check
  CHECK (
    jsonb_typeof(value) = 'number'
    AND (value #>> '{}') ~ '^[0-9]+$'
    AND (value #>> '{}')::numeric >= 1
    AND (value #>> '{}')::numeric <= CASE setting_key
      WHEN 'calendar.max_invitees' THEN 100
      WHEN 'calendar.max_audience_persons' THEN 1000
      WHEN 'calendar.max_audience_edges' THEN 10000
      WHEN 'calendar.preview_ttl_minutes' THEN 10
      WHEN 'visibility.relatives_max_distance' THEN 12
    END
  );
