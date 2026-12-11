DROP TRIGGER IF EXISTS trg_persons_redaction_removes_memorial ON persons;
DROP FUNCTION IF EXISTS persons_redaction_removes_memorial();
DROP TABLE IF EXISTS person_memorials;
DROP FUNCTION IF EXISTS person_memorials_redaction_guard();
