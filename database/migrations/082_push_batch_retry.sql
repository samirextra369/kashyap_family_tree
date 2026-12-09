-- E0-6: batched push sends. A definite transient FCM error (unavailable, internal, quota) never produced
-- an acceptance, so that one attempt may be retried with backoff. Every other terminal state stays immutable.
ALTER TABLE push_delivery_attempts DROP CONSTRAINT push_delivery_attempts_status_check;
ALTER TABLE push_delivery_attempts ADD CONSTRAINT push_delivery_attempts_status_check
 CHECK(status IN ('PLANNED','SENDING','ACCEPTED','INVALID_TOKEN','REJECTED','UNKNOWN','SKIPPED','RETRY'));
ALTER TABLE push_delivery_attempts ADD COLUMN retry_count SMALLINT NOT NULL DEFAULT 0;
ALTER TABLE push_delivery_attempts ADD COLUMN next_attempt_at TIMESTAMPTZ;
ALTER TABLE push_provider_observations DROP CONSTRAINT push_provider_observations_outcome_check;
ALTER TABLE push_provider_observations ADD CONSTRAINT push_provider_observations_outcome_check
 CHECK(outcome IN ('ACCEPTED','INVALID_TOKEN','REJECTED','UNKNOWN','SKIPPED','TRANSIENT'));
CREATE INDEX idx_push_attempt_retry_due ON push_delivery_attempts(next_attempt_at) WHERE status='RETRY';

CREATE OR REPLACE FUNCTION protect_push_delivery_evidence() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_OP='DELETE' OR TG_TABLE_NAME='push_provider_observations' THEN
  RAISE EXCEPTION 'PUSH_PROVIDER_EVIDENCE_IMMUTABLE';
 END IF;
 IF OLD.status NOT IN ('PLANNED','SENDING','RETRY') OR
    NEW.id<>OLD.id OR NEW.dispatch_id<>OLD.dispatch_id OR NEW.registration_id<>OLD.registration_id OR
    NEW.token_generation<>OLD.token_generation OR NEW.created_at<>OLD.created_at OR
    (OLD.status='PLANNED' AND NEW.status NOT IN ('SENDING','SKIPPED')) OR
    (OLD.status='RETRY' AND NEW.status NOT IN ('SENDING','SKIPPED')) OR
    (OLD.status='SENDING' AND (NEW.status IN ('PLANNED','SENDING') OR NEW.claim_id IS DISTINCT FROM OLD.claim_id OR NEW.lease_expires_at IS DISTINCT FROM OLD.lease_expires_at)) THEN
  RAISE EXCEPTION 'PUSH_PROVIDER_EVIDENCE_IMMUTABLE';
 END IF;
 RETURN NEW;
END $$;
