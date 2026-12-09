-- Rolls back E0-6. Retry-state attempts and TRANSIENT observations are folded into terminal evidence first.
ALTER TABLE push_delivery_attempts DISABLE TRIGGER trg_push_attempt_evidence;
ALTER TABLE push_provider_observations DISABLE TRIGGER trg_push_observation_evidence;
UPDATE push_delivery_attempts SET status='REJECTED' WHERE status='RETRY';
UPDATE push_provider_observations SET outcome='REJECTED' WHERE outcome='TRANSIENT';
ALTER TABLE push_delivery_attempts ENABLE TRIGGER trg_push_attempt_evidence;
ALTER TABLE push_provider_observations ENABLE TRIGGER trg_push_observation_evidence;
DROP INDEX IF EXISTS idx_push_attempt_retry_due;
ALTER TABLE push_provider_observations DROP CONSTRAINT push_provider_observations_outcome_check;
ALTER TABLE push_provider_observations ADD CONSTRAINT push_provider_observations_outcome_check
 CHECK(outcome IN ('ACCEPTED','INVALID_TOKEN','REJECTED','UNKNOWN','SKIPPED'));
ALTER TABLE push_delivery_attempts DROP COLUMN next_attempt_at;
ALTER TABLE push_delivery_attempts DROP COLUMN retry_count;
ALTER TABLE push_delivery_attempts DROP CONSTRAINT push_delivery_attempts_status_check;
ALTER TABLE push_delivery_attempts ADD CONSTRAINT push_delivery_attempts_status_check
 CHECK(status IN ('PLANNED','SENDING','ACCEPTED','INVALID_TOKEN','REJECTED','UNKNOWN','SKIPPED'));
CREATE OR REPLACE FUNCTION protect_push_delivery_evidence() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_OP='DELETE' OR TG_TABLE_NAME='push_provider_observations' THEN
  RAISE EXCEPTION 'PUSH_PROVIDER_EVIDENCE_IMMUTABLE';
 END IF;
 IF OLD.status NOT IN ('PLANNED','SENDING') OR
    NEW.id<>OLD.id OR NEW.dispatch_id<>OLD.dispatch_id OR NEW.registration_id<>OLD.registration_id OR
    NEW.token_generation<>OLD.token_generation OR NEW.created_at<>OLD.created_at OR
    (OLD.status='PLANNED' AND NEW.status NOT IN ('SENDING','SKIPPED')) OR
    (OLD.status='SENDING' AND (NEW.status IN ('PLANNED','SENDING') OR NEW.claim_id IS DISTINCT FROM OLD.claim_id OR NEW.lease_expires_at IS DISTINCT FROM OLD.lease_expires_at)) THEN
  RAISE EXCEPTION 'PUSH_PROVIDER_EVIDENCE_IMMUTABLE';
 END IF;
 RETURN NEW;
END $$;
