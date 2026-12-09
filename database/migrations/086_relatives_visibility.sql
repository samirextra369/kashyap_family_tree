-- 086: PRF-04 / E3-7. New visibility level RELATIVES (between IMMEDIATE_FAMILY and VERIFIED_COMMUNITY)
-- and the audited setting visibility.relatives_max_distance (default 4, range 1..12).
-- Existing rows and defaults are unchanged.

ALTER TABLE persons DROP CONSTRAINT IF EXISTS chk_persons_profile_visibility;
ALTER TABLE persons ADD CONSTRAINT chk_persons_profile_visibility
  CHECK (profile_visibility IN ('PUBLIC', 'VERIFIED_COMMUNITY', 'RELATIVES', 'IMMEDIATE_FAMILY', 'PRIVATE'));

-- The two unnamed CHECKs of application_settings (key list, value range) are replaced by named ones.
DO $$
DECLARE c RECORD;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'application_settings'::regclass AND contype = 'c' LOOP
    EXECUTE format('ALTER TABLE application_settings DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;

ALTER TABLE application_settings ADD CONSTRAINT application_settings_key_check
  CHECK (setting_key IN ('calendar.max_invitees','calendar.max_audience_persons','calendar.max_audience_edges','calendar.preview_ttl_minutes','visibility.relatives_max_distance'));
ALTER TABLE application_settings ADD CONSTRAINT application_settings_value_check
  CHECK (jsonb_typeof(value)='number' AND (value#>>'{}')~'^[0-9]+$' AND (value#>>'{}')::numeric>=1 AND
   (value#>>'{}')::numeric<=CASE setting_key WHEN 'calendar.max_invitees' THEN 100 WHEN 'calendar.max_audience_persons' THEN 1000
     WHEN 'calendar.max_audience_edges' THEN 10000 WHEN 'calendar.preview_ttl_minutes' THEN 10 WHEN 'visibility.relatives_max_distance' THEN 12 END);

INSERT INTO application_settings(setting_key,value,reason) VALUES
 ('visibility.relatives_max_distance','4','Initial relatives distance (PRF-04 default)');
INSERT INTO application_setting_revisions(setting_key,version,new_value,reason,changed_at)
 SELECT setting_key,version,value,reason,updated_at FROM application_settings WHERE setting_key='visibility.relatives_max_distance';
