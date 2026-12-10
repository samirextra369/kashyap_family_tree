-- R1-4 capability cohorts (ADR-0010). Cohorts only narrow the rollout of a capability whose server kill switch
-- (env flag) is already on; they never bypass a safety gate. Default rollout is GLOBAL (existing behaviour).
CREATE TABLE capability_cohorts (
  key          TEXT PRIMARY KEY CHECK (key ~ '^[a-z][a-z0-9_-]{1,39}$'),
  description  TEXT NOT NULL CHECK (char_length(description) BETWEEN 1 AND 300),
  created_by   UUID NOT NULL REFERENCES user_accounts(id),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE capability_cohort_members (
  cohort_key  TEXT NOT NULL REFERENCES capability_cohorts(key) ON DELETE CASCADE,
  user_id     UUID NOT NULL REFERENCES user_accounts(id) ON DELETE CASCADE,
  added_by    UUID NOT NULL REFERENCES user_accounts(id),
  added_at    TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (cohort_key, user_id)
);
CREATE INDEX idx_capability_cohort_members_user ON capability_cohort_members (user_id);

-- One row per cohort-eligible capability that is not GLOBAL. mode COHORTS = only members of the listed cohorts.
CREATE TABLE capability_rollouts (
  capability  TEXT PRIMARY KEY CHECK (capability IN ('communityReels')),
  mode        TEXT NOT NULL CHECK (mode IN ('GLOBAL', 'COHORTS')),
  updated_by  UUID NOT NULL REFERENCES user_accounts(id),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE capability_rollout_cohorts (
  capability  TEXT NOT NULL REFERENCES capability_rollouts(capability) ON DELETE CASCADE,
  cohort_key  TEXT NOT NULL REFERENCES capability_cohorts(key) ON DELETE CASCADE,
  PRIMARY KEY (capability, cohort_key)
);
