-- Rollback of 086. Narrows RELATIVES back to IMMEDIATE_FAMILY before restoring the old CHECKs.
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM application_settings WHERE setting_key='visibility.relatives_max_distance' AND version>1) THEN
  RAISE EXCEPTION 'Export and reconcile relatives distance changes before rollback';
 END IF;
END $$;

UPDATE persons SET profile_visibility='IMMEDIATE_FAMILY' WHERE profile_visibility='RELATIVES';
UPDATE persons SET phone_visibility='IMMEDIATE_FAMILY' WHERE phone_visibility='RELATIVES';
UPDATE persons SET address_visibility='IMMEDIATE_FAMILY' WHERE address_visibility='RELATIVES';
UPDATE persons SET dob_visibility='IMMEDIATE_FAMILY' WHERE dob_visibility='RELATIVES';
UPDATE user_accounts SET privacy_settings=replace(privacy_settings::text,'"RELATIVES"','"IMMEDIATE_FAMILY"')::jsonb
 WHERE privacy_settings::text LIKE '%"RELATIVES"%';

ALTER TABLE persons DROP CONSTRAINT IF EXISTS chk_persons_profile_visibility;
ALTER TABLE persons ADD CONSTRAINT chk_persons_profile_visibility
  CHECK (profile_visibility IN ('PUBLIC', 'VERIFIED_COMMUNITY', 'IMMEDIATE_FAMILY', 'PRIVATE'));

-- The untouched seed row is removed; the append-only and no-delete triggers are suspended only for this statement pair.
ALTER TABLE application_setting_revisions DISABLE TRIGGER application_setting_history_immutable;
ALTER TABLE application_settings DISABLE TRIGGER application_setting_update;
DELETE FROM application_setting_revisions WHERE setting_key='visibility.relatives_max_distance';
DELETE FROM application_settings WHERE setting_key='visibility.relatives_max_distance';
ALTER TABLE application_settings ENABLE TRIGGER application_setting_update;
ALTER TABLE application_setting_revisions ENABLE TRIGGER application_setting_history_immutable;

ALTER TABLE application_settings DROP CONSTRAINT application_settings_key_check;
ALTER TABLE application_settings DROP CONSTRAINT application_settings_value_check;
ALTER TABLE application_settings ADD CONSTRAINT application_settings_setting_key_check
  CHECK (setting_key IN ('calendar.max_invitees','calendar.max_audience_persons','calendar.max_audience_edges','calendar.preview_ttl_minutes'));
ALTER TABLE application_settings ADD CONSTRAINT application_settings_check
  CHECK (jsonb_typeof(value)='number' AND (value#>>'{}')~'^[0-9]+$' AND (value#>>'{}')::numeric>=1 AND
   (value#>>'{}')::numeric<=CASE setting_key WHEN 'calendar.max_invitees' THEN 100 WHEN 'calendar.max_audience_persons' THEN 1000
     WHEN 'calendar.max_audience_edges' THEN 10000 WHEN 'calendar.preview_ttl_minutes' THEN 10 END);
