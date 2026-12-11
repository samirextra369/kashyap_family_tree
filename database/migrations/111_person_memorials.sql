-- LIFE-03: memorial profile for a deceased Person. Created only by an approved MEMORIAL change request.
-- The death Tithi is stored exactly as the member entered it, with its source. It is never computed,
-- converted or shown as verified until a reviewer (not the submitter) marks it verified.
CREATE TABLE person_memorials (
  id                              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  person_id                       UUID NOT NULL UNIQUE REFERENCES persons(id) ON DELETE CASCADE,
  created_from_change_request_id  UUID NOT NULL REFERENCES genealogy_change_requests(id),
  death_tithi_text                VARCHAR(100),
  death_tithi_source              VARCHAR(20),
  death_tithi_note                VARCHAR(500),
  death_tithi_verified            BOOLEAN NOT NULL DEFAULT FALSE,
  death_tithi_verified_by         UUID REFERENCES user_accounts(id),
  death_tithi_verified_at         TIMESTAMPTZ,
  biography                       TEXT,
  created_at                      TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at                      TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT chk_memorial_tithi_source CHECK (
    death_tithi_source IS NULL OR death_tithi_source IN ('FAMILY_KNOWLEDGE', 'DOCUMENT', 'PRIEST_RECORD', 'OTHER')),
  CONSTRAINT chk_memorial_tithi_text_has_source CHECK (
    (death_tithi_text IS NULL) = (death_tithi_source IS NULL)),
  CONSTRAINT chk_memorial_verified_needs_tithi CHECK (
    death_tithi_verified = FALSE OR (death_tithi_text IS NOT NULL AND death_tithi_verified_by IS NOT NULL AND death_tithi_verified_at IS NOT NULL))
);

-- A redacted Person (R1-5) cannot get a memorial, and redacting a Person removes the memorial.
CREATE FUNCTION person_memorials_redaction_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM persons WHERE id = NEW.person_id AND privacy_redacted_at IS NOT NULL) THEN
    RAISE EXCEPTION 'PERSON_PRIVACY_REDACTED' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_person_memorials_redaction_guard BEFORE INSERT ON person_memorials
  FOR EACH ROW EXECUTE FUNCTION person_memorials_redaction_guard();

CREATE FUNCTION persons_redaction_removes_memorial() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM person_memorials WHERE person_id = NEW.id;
  RETURN NULL;
END $$;
CREATE TRIGGER trg_persons_redaction_removes_memorial AFTER UPDATE OF privacy_redacted_at ON persons
  FOR EACH ROW WHEN (NEW.privacy_redacted_at IS NOT NULL AND OLD.privacy_redacted_at IS NULL)
  EXECUTE FUNCTION persons_redaction_removes_memorial();
