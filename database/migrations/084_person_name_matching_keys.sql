-- E3-1 Matching v1 (docs/redesign/15, section 2): transliterated and phonetic keys for name matching.
-- Keys are derived by translit.v1 in TypeScript, so they cannot be computed in SQL: this migration only adds
-- the columns and indexes. Rows are filled on write by the API and by the bounded-batch, idempotent backfill
-- (NameKeyBackfillService), which selects rows whose name_key_version is NULL or not the current version.
-- Source names (full_name) are never changed.
ALTER TABLE person_names
  ADD COLUMN IF NOT EXISTS name_key TEXT,
  ADD COLUMN IF NOT EXISTS phonetic_key TEXT,
  ADD COLUMN IF NOT EXISTS name_key_version TEXT;

CREATE INDEX IF NOT EXISTS idx_person_names_name_key_trgm ON person_names USING gin (name_key gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_person_names_phonetic_key_trgm ON person_names USING gin (phonetic_key gin_trgm_ops);
-- Keeps "what is left to backfill" cheap on a large table.
CREATE INDEX IF NOT EXISTS idx_person_names_keys_pending ON person_names (id) WHERE name_key_version IS NULL;
