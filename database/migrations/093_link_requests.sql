-- 093: E3-3 + E3-4 Mutual-consent linking (GEN-06, I-13, D-02).
-- Creates link_requests, link_request_receipts, and link_samples; records provenance columns on
-- persons, person_names, profile_claims, and parent_links; adds audited settings
-- linking.mutualConsentBranches and matching.autoProposeThreshold; and allows /link-requests inbox items.

ALTER TABLE persons
  ADD COLUMN IF NOT EXISTS created_via TEXT NOT NULL DEFAULT 'admin_direct'
    CHECK (created_via IN ('self_claim', 'proposal', 'import', 'admin_direct')),
  ADD COLUMN IF NOT EXISTS birth_source TEXT NOT NULL DEFAULT 'verified'
    CHECK (birth_source IN ('verified', 'self_reported'));

ALTER TABLE person_names
  ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'verified'
    CHECK (source IN ('verified', 'self_reported'));

ALTER TABLE profile_claims
  ADD COLUMN IF NOT EXISTS via TEXT NOT NULL DEFAULT 'verifier'
    CHECK (via IN ('invitation', 'mutual_consent', 'verifier', 'self_new'));

ALTER TABLE parent_links
  ADD COLUMN IF NOT EXISTS trust TEXT NOT NULL DEFAULT 'verifier'
    CHECK (trust IN ('verifier', 'invitation', 'mutual_consent', 'import', 'admin_direct')),
  ADD COLUMN IF NOT EXISTS source_request_id UUID NULL;

CREATE TABLE link_requests (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind                  TEXT NOT NULL DEFAULT 'parent_child' CHECK (kind IN ('parent_child')),
  parent_person_id      UUID NOT NULL REFERENCES persons(id),
  parent_account_id     UUID NOT NULL REFERENCES user_accounts(id),
  child_person_id       UUID NULL REFERENCES persons(id),
  child_account_id      UUID NULL REFERENCES user_accounts(id),
  proposer_account_id   UUID NOT NULL REFERENCES user_accounts(id),
  proposer_relation     TEXT NOT NULL CHECK (proposer_relation IN ('PARENT_OF_ME', 'CHILD_OF_ME')),
  parent_role           TEXT NOT NULL DEFAULT 'BIOLOGICAL' CHECK (parent_role IN ('BIOLOGICAL', 'ADOPTIVE')),
  parent_accepted_at    TIMESTAMPTZ NULL,
  child_accepted_at     TIMESTAMPTZ NULL,
  status                TEXT NOT NULL DEFAULT 'proposed'
                          CHECK (status IN ('proposed', 'half_accepted', 'committing', 'committed', 'needs_review', 'declined', 'withdrawn', 'expired', 'reverted')),
  expires_at            TIMESTAMPTZ NOT NULL,
  committed_edge_id     UUID NULL REFERENCES parent_links(id),
  created_person_id     UUID NULL REFERENCES persons(id),
  match_score           NUMERIC(5, 2) NULL,
  review_reason         TEXT NULL,
  review_candidate_ids  UUID[] NULL,
  review_candidates     JSONB NULL,
  decided_by            UUID NULL REFERENCES user_accounts(id),
  decided_at            TIMESTAMPTZ NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_link_requests_child_xor CHECK ((child_person_id IS NULL) <> (child_account_id IS NULL))
);

CREATE UNIQUE INDEX link_requests_open_uidx
  ON link_requests (parent_person_id, COALESCE(child_person_id, child_account_id))
  WHERE status IN ('proposed', 'half_accepted', 'committing');

CREATE INDEX link_requests_expiry_idx
  ON link_requests (expires_at)
  WHERE status IN ('proposed', 'half_accepted');

CREATE INDEX link_requests_proposer_created_idx
  ON link_requests (proposer_account_id, created_at);

CREATE INDEX link_requests_parent_account_idx
  ON link_requests (parent_account_id, status);

CREATE INDEX link_requests_child_account_idx
  ON link_requests (child_account_id, status)
  WHERE child_account_id IS NOT NULL;

CREATE INDEX link_requests_child_person_idx
  ON link_requests (child_person_id, status)
  WHERE child_person_id IS NOT NULL;

CREATE TABLE link_request_receipts (
  account_id       UUID NOT NULL REFERENCES user_accounts(id) ON DELETE CASCADE,
  route            TEXT NOT NULL,
  idempotency_key  TEXT NOT NULL,
  payload_hash     TEXT NOT NULL,
  status_code      INT NOT NULL,
  response_json    JSONB NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (account_id, route, idempotency_key)
);

CREATE TABLE link_samples (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  link_request_id     UUID NOT NULL UNIQUE REFERENCES link_requests(id),
  branch_id           UUID NULL REFERENCES branches(id),
  sample_rate         NUMERIC(5, 4) NOT NULL DEFAULT 1.0000,
  sample_reason       TEXT NOT NULL DEFAULT 'pilot_100_percent',
  status              TEXT NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'kept', 'reverted', 'escalated')),
  review_deadline_at  TIMESTAMPTZ NOT NULL,
  escalated_at        TIMESTAMPTZ NULL,
  reviewed_by         UUID NULL REFERENCES user_accounts(id),
  reviewed_at         TIMESTAMPTZ NULL,
  decision_reason     TEXT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX link_samples_branch_status_idx
  ON link_samples (branch_id, status, review_deadline_at);

ALTER TABLE notification_inbox DROP CONSTRAINT IF EXISTS notification_inbox_destination_check;
ALTER TABLE notification_inbox ADD CONSTRAINT notification_inbox_destination_check
  CHECK (destination IN ('/claims', '/change-requests', '/chat', '/calendar', '/broadcasts', '/community', '/link-requests'));

ALTER TABLE application_settings DROP CONSTRAINT IF EXISTS application_settings_key_check;
ALTER TABLE application_settings DROP CONSTRAINT IF EXISTS application_settings_value_check;

ALTER TABLE application_settings ADD CONSTRAINT application_settings_key_check
  CHECK (setting_key IN (
    'calendar.max_invitees',
    'calendar.max_audience_persons',
    'calendar.max_audience_edges',
    'calendar.preview_ttl_minutes',
    'visibility.relatives_max_distance',
    'calendar.bsConversionApproved',
    'linking.mutualConsentBranches',
    'matching.autoProposeThreshold'
  ));

ALTER TABLE application_settings ADD CONSTRAINT application_settings_value_check
  CHECK (
    CASE
      WHEN setting_key = 'calendar.bsConversionApproved' THEN jsonb_typeof(value) = 'boolean'
      WHEN setting_key = 'linking.mutualConsentBranches' THEN jsonb_typeof(value) = 'array'
      WHEN setting_key = 'matching.autoProposeThreshold' THEN jsonb_typeof(value) = 'number'
        AND (value #>> '{}')::numeric >= 0.55
        AND (value #>> '{}')::numeric <= 0.99
      ELSE jsonb_typeof(value) = 'number'
        AND (value #>> '{}') ~ '^[0-9]+$'
        AND (value #>> '{}')::numeric >= 1
        AND (value #>> '{}')::numeric <= CASE setting_key
          WHEN 'calendar.max_invitees' THEN 100
          WHEN 'calendar.max_audience_persons' THEN 1000
          WHEN 'calendar.max_audience_edges' THEN 10000
          WHEN 'calendar.preview_ttl_minutes' THEN 10
          WHEN 'visibility.relatives_max_distance' THEN 12
        END
    END
  );

INSERT INTO application_settings (setting_key, value, reason) VALUES
  ('linking.mutualConsentBranches', '["*"]'::jsonb, 'Initial mutual-consent branch scope (all branches)'),
  ('matching.autoProposeThreshold', '0.8'::jsonb, 'Initial matching auto-propose threshold (doc 15 section 6)');

INSERT INTO application_setting_revisions (setting_key, version, new_value, reason, changed_at)
SELECT setting_key, version, value, reason, updated_at
FROM application_settings
WHERE setting_key IN ('linking.mutualConsentBranches', 'matching.autoProposeThreshold');
