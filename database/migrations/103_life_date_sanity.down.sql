DROP TRIGGER IF EXISTS trg_persons_life_dates_not_future ON persons;
DROP FUNCTION IF EXISTS persons_life_dates_not_future();
ALTER TABLE persons DROP CONSTRAINT IF EXISTS chk_persons_death_after_birth_ad;
