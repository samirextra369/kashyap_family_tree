DROP INDEX IF EXISTS idx_person_names_keys_pending;
DROP INDEX IF EXISTS idx_person_names_phonetic_key_trgm;
DROP INDEX IF EXISTS idx_person_names_name_key_trgm;
ALTER TABLE person_names
  DROP COLUMN IF EXISTS name_key_version,
  DROP COLUMN IF EXISTS phonetic_key,
  DROP COLUMN IF EXISTS name_key;
