-- LIFE-04: a death date may not be before the birth date, and no birth or death date may be in
-- the future (Nepal calendar day). NOT VALID: existing rows are not re-checked, new writes are.
ALTER TABLE persons ADD CONSTRAINT chk_persons_death_after_birth_ad
  CHECK (death_date_ad IS NULL OR birth_date_ad IS NULL OR death_date_ad >= birth_date_ad) NOT VALID;

CREATE FUNCTION persons_life_dates_not_future() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE today date := (now() AT TIME ZONE 'Asia/Kathmandu')::date;
BEGIN
  IF NEW.birth_date_ad IS NOT NULL AND NEW.birth_date_ad > today
     AND (TG_OP = 'INSERT' OR NEW.birth_date_ad IS DISTINCT FROM OLD.birth_date_ad) THEN
    RAISE EXCEPTION 'BIRTH_DATE_IN_FUTURE' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.death_date_ad IS NOT NULL AND NEW.death_date_ad > today
     AND (TG_OP = 'INSERT' OR NEW.death_date_ad IS DISTINCT FROM OLD.death_date_ad) THEN
    RAISE EXCEPTION 'DEATH_DATE_IN_FUTURE' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_persons_life_dates_not_future BEFORE INSERT OR UPDATE OF birth_date_ad, death_date_ad ON persons
  FOR EACH ROW EXECUTE FUNCTION persons_life_dates_not_future();
