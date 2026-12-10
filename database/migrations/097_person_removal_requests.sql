-- R1-5 (doc 19 §3): removal of a living non-member's Person.
-- A granted request redacts the Person's names and facts to a neutral label. Edges stay, so the
-- family graph is not broken. Decided by two different people (the second a Super Admin).

CREATE TABLE person_removal_requests (
  id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  status                   TEXT NOT NULL DEFAULT 'received'
                           CHECK (status IN ('received', 'first_approved', 'granted', 'declined')),
  requester_relationship   TEXT NOT NULL CHECK (requester_relationship IN ('self', 'guardian')),
  requester_name           VARCHAR(120) NOT NULL,
  requester_contact        VARCHAR(254) NOT NULL,
  subject_description      VARCHAR(1000) NOT NULL,
  person_id                UUID NULL REFERENCES persons(id),
  first_approver_id        UUID NULL REFERENCES user_accounts(id),
  first_approved_at        TIMESTAMPTZ NULL,
  decided_by               UUID NULL REFERENCES user_accounts(id),
  decided_at               TIMESTAMPTZ NULL,
  decision_reason          VARCHAR(500) NULL,
  due_at                   TIMESTAMPTZ NOT NULL DEFAULT (CURRENT_TIMESTAMP + INTERVAL '30 days'),
  created_at               TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK (status <> 'first_approved' OR (person_id IS NOT NULL AND first_approver_id IS NOT NULL)),
  CHECK (status <> 'granted' OR (person_id IS NOT NULL AND decided_by IS NOT NULL AND decided_by <> first_approver_id))
);
CREATE INDEX idx_person_removal_requests_open ON person_removal_requests (due_at) WHERE status IN ('received', 'first_approved');

ALTER TABLE persons ADD COLUMN privacy_redacted_at TIMESTAMPTZ NULL;

-- Once redacted, the facts stay empty whatever later code path updates the row. Gotra is kept:
-- it is the clan name shared by the whole family (NOT NULL), not an individual fact.
CREATE FUNCTION persons_privacy_redaction_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.privacy_redacted_at IS NOT NULL THEN
    NEW.privacy_redacted_at := OLD.privacy_redacted_at;
    NEW.birth_year_bs := NULL; NEW.birth_date_bs := NULL; NEW.birth_date_ad := NULL; NEW.birth_place := NULL;
    NEW.death_year_bs := NULL; NEW.death_date_bs := NULL; NEW.death_date_ad := NULL; NEW.death_place := NULL;
    NEW.kuldevata := NULL; NEW.mool_ghar := NULL; NEW.current_address := NULL;
    NEW.occupation := NULL; NEW.education := NULL; NEW.biography := NULL; NEW.avatar_asset_id := NULL;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_persons_privacy_redaction_guard BEFORE UPDATE ON persons
  FOR EACH ROW EXECUTE FUNCTION persons_privacy_redaction_guard();

-- Names of a redacted Person cannot be added or changed, except inside the redaction itself
-- (which sets app.person_redaction for its transaction). Updates that leave the name text
-- unchanged (e.g. the search-key backfill) are allowed.
CREATE FUNCTION person_names_privacy_redaction_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('app.person_redaction', true) IS NOT DISTINCT FROM 'on' THEN RETURN NEW; END IF;
  IF NOT EXISTS (SELECT 1 FROM persons WHERE id = NEW.person_id AND privacy_redacted_at IS NOT NULL) THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE'
     AND NEW.person_id = OLD.person_id
     AND NEW.first_name IS NOT DISTINCT FROM OLD.first_name
     AND NEW.middle_name IS NOT DISTINCT FROM OLD.middle_name
     AND NEW.last_name IS NOT DISTINCT FROM OLD.last_name
     AND NEW.full_name IS NOT DISTINCT FROM OLD.full_name THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'PERSON_PRIVACY_REDACTED' USING ERRCODE = 'check_violation';
END $$;
CREATE TRIGGER trg_person_names_privacy_redaction_guard BEFORE INSERT OR UPDATE ON person_names
  FOR EACH ROW EXECUTE FUNCTION person_names_privacy_redaction_guard();
