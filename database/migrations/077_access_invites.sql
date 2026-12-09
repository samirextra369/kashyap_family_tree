-- IAM-09 (E1-3): gated access invites; plaintext destinations are never persisted.
CREATE TABLE access_invites (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  destination_hash    CHAR(64) NOT NULL,
  destination_hint    TEXT NOT NULL,
  channel             TEXT NOT NULL CHECK (channel IN ('email', 'sms')),
  issuer_kind         TEXT NOT NULL DEFAULT 'member' CHECK (issuer_kind IN ('member', 'system')),
  issuer_account_id   UUID REFERENCES user_accounts(id) ON DELETE RESTRICT,
  issuer_person_id    UUID REFERENCES persons(id) ON DELETE SET NULL,
  status              TEXT NOT NULL DEFAULT 'issued'
                        CHECK (status IN ('issued', 'used', 'revoked', 'expired')),
  expires_at          TIMESTAMPTZ NOT NULL,
  used_by             UUID REFERENCES user_accounts(id) ON DELETE RESTRICT,
  used_at             TIMESTAMPTZ,
  revoked_at          TIMESTAMPTZ,
  revoked_by          UUID REFERENCES user_accounts(id) ON DELETE RESTRICT,
  import_source       TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT access_invites_system_issuer
    CHECK ((issuer_kind = 'system') = (issuer_account_id IS NULL)),
  CONSTRAINT access_invites_used_pair
    CHECK (((used_by IS NULL) = (used_at IS NULL)) AND (used_by IS NULL OR status = 'used')),
  CONSTRAINT access_invites_revoked_pair
    CHECK (((revoked_at IS NULL) = (revoked_by IS NULL)) AND (revoked_at IS NULL OR status = 'revoked')),
  CONSTRAINT access_invites_expiry
    CHECK (expires_at > created_at)
);

-- Only one live invite per destination. Expired rows are moved to status='expired'
-- inside the issuing transaction, so the partial predicate stays true.
CREATE UNIQUE INDEX access_invites_open_destination_uidx
  ON access_invites(destination_hash) WHERE status = 'issued';

CREATE INDEX access_invites_issuer_month_idx
  ON access_invites(issuer_account_id, created_at);
CREATE INDEX access_invites_hash_status_idx
  ON access_invites(destination_hash, status);
CREATE INDEX access_invites_used_by_idx
  ON access_invites(used_by) WHERE used_by IS NOT NULL;
