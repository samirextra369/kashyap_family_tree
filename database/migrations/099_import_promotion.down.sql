-- Rollback of 099. Refuses to discard a promotion that still owns live rows.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM genealogy_import_promotions WHERE state = 'PROMOTED') THEN
    RAISE EXCEPTION 'Cannot drop import promotion mapping while a batch is promoted; roll the batch back first';
  END IF;
END $$;
DROP TABLE genealogy_import_entities;
DROP TABLE genealogy_import_promotions;
ALTER TABLE spouse_links DROP COLUMN IF EXISTS trust;
