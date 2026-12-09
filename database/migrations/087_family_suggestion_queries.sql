-- E3-2 (GEN-06, doc 07 §4, doc 15 §7): Durable per-account daily rate-limit & audit log
-- for Find my family queries. Stores only account, issuer scope, correlation ID, role, and
-- result count — never plaintext query names, parent hints, or DOB.
CREATE TABLE family_suggestion_queries (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id        UUID NOT NULL REFERENCES user_accounts(id) ON DELETE CASCADE,
  issuer_person_id  UUID REFERENCES persons(id) ON DELETE SET NULL,
  correlation_id    TEXT NOT NULL,
  role              TEXT NOT NULL CHECK (role IN ('self', 'father', 'mother', 'any')),
  result_count      INT NOT NULL CHECK (result_count >= 0 AND result_count <= 5),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX family_suggestion_queries_account_day_idx
  ON family_suggestion_queries(account_id, created_at);
