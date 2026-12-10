-- 099: R1-3 Promotion of a validated genealogy import batch (GEN-14, RG-03).
-- Workflow state lives beside, not inside, genealogy_import_batches (that table is append-only evidence).
-- persons.created_via ('import') and parent_links.trust ('import') already exist from 093.
-- spouse_links gets the same provenance column so imported unions can carry trust='import'.

ALTER TABLE spouse_links
  ADD COLUMN IF NOT EXISTS trust TEXT NOT NULL DEFAULT 'verifier'
    CHECK (trust IN ('verifier', 'invitation', 'mutual_consent', 'import', 'admin_direct'));

-- One row per batch: its presence and state give promotion its idempotency.
CREATE TABLE genealogy_import_promotions (
  batch_id            UUID PRIMARY KEY REFERENCES genealogy_import_batches(id),
  state               TEXT NOT NULL CHECK (state IN ('STEWARD_REVIEWED', 'APPROVED', 'PROMOTED', 'ROLLED_BACK')),
  reviewed_run_id     UUID NOT NULL REFERENCES genealogy_import_runs(id),
  steward_id          UUID NOT NULL REFERENCES user_accounts(id),
  steward_at          TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  approver_id         UUID NULL REFERENCES user_accounts(id),
  approved_at         TIMESTAMPTZ NULL,
  promoted_by         UUID NULL REFERENCES user_accounts(id),
  promoted_at         TIMESTAMPTZ NULL,
  rollback_deadline   TIMESTAMPTZ NULL,
  rolled_back_by      UUID NULL REFERENCES user_accounts(id),
  rolled_back_at      TIMESTAMPTZ NULL,
  CONSTRAINT chk_import_promotion_separate_people CHECK (approver_id IS NULL OR approver_id <> steward_id),
  CONSTRAINT chk_import_promotion_state_fields CHECK (
    (state = 'STEWARD_REVIEWED' AND approver_id IS NULL AND promoted_at IS NULL)
    OR (state = 'APPROVED' AND approver_id IS NOT NULL AND promoted_at IS NULL)
    OR (state = 'PROMOTED' AND approver_id IS NOT NULL AND promoted_at IS NOT NULL AND rollback_deadline IS NOT NULL AND rolled_back_at IS NULL)
    OR (state = 'ROLLED_BACK' AND promoted_at IS NOT NULL AND rolled_back_at IS NOT NULL)
  )
);

-- sourceRef -> live id mapping. created=false marks an explicitly mapped existing target (never modified, never rolled back).
CREATE TABLE genealogy_import_entities (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id    UUID NOT NULL REFERENCES genealogy_import_batches(id),
  kind        TEXT NOT NULL CHECK (kind IN ('PERSON', 'PARENT_LINK', 'SPOUSE_LINK')),
  source_id   TEXT NOT NULL,
  entity_id   UUID NOT NULL,
  created     BOOLEAN NOT NULL,
  UNIQUE (batch_id, kind, entity_id, source_id)
);
CREATE INDEX idx_genealogy_import_entities_batch ON genealogy_import_entities (batch_id, kind) WHERE created;
CREATE INDEX idx_genealogy_import_entities_entity ON genealogy_import_entities (entity_id);
