DROP TRIGGER IF EXISTS trg_person_names_privacy_redaction_guard ON person_names;
DROP FUNCTION IF EXISTS person_names_privacy_redaction_guard();
DROP TRIGGER IF EXISTS trg_persons_privacy_redaction_guard ON persons;
DROP FUNCTION IF EXISTS persons_privacy_redaction_guard();
ALTER TABLE persons DROP COLUMN IF EXISTS privacy_redacted_at;
DROP TABLE IF EXISTS person_removal_requests;
