-- PRF-10 (R1): a verified parent's account manages an under-16 Person (docs 07 section 3, 04 "guardian").
-- basis_parent_link_id is the guardian's own parent_links row to the minor. It is kept for evidence only:
-- if the edge is removed the guardianship ends lazily (the service checks the edge on every use).
CREATE TABLE person_guardians (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  minor_person_id UUID NOT NULL REFERENCES persons(id),
  guardian_account_id UUID NOT NULL REFERENCES user_accounts(id),
  basis_parent_link_id UUID REFERENCES parent_links(id) ON DELETE SET NULL,
  status VARCHAR(10) NOT NULL DEFAULT 'active' CHECK (status IN ('active','ended')),
  ended_reason VARCHAR(40),
  created_by UUID REFERENCES user_accounts(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ended_at TIMESTAMPTZ,
  ended_by UUID REFERENCES user_accounts(id),
  CONSTRAINT chk_person_guardians_ended CHECK ((status = 'active') = (ended_at IS NULL))
);
CREATE UNIQUE INDEX person_guardians_one_active ON person_guardians(minor_person_id, guardian_account_id) WHERE status = 'active';
CREATE INDEX person_guardians_account ON person_guardians(guardian_account_id) WHERE status = 'active';
