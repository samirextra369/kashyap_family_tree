-- 088: E2-2 / D-04. Audited boolean gate calendar.bsConversionApproved (default false).
-- Turning it on requires Jyphra's D-04 approval of the BS calendar dataset.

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

INSERT INTO application_settings(setting_key, value, reason)
VALUES ('calendar.bsConversionApproved', 'false'::jsonb, 'Initial BS conversion gate (D-04 pending approval)');

INSERT INTO application_setting_revisions(setting_key, version, new_value, reason, changed_at)
SELECT setting_key, version, value, reason, updated_at
FROM application_settings
WHERE setting_key = 'calendar.bsConversionApproved';
