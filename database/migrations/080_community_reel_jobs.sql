ALTER TABLE community_post_media
  ADD COLUMN reel_status VARCHAR(20) CHECK (reel_status IN ('PROCESSING', 'READY', 'FAILED')),
  ADD COLUMN reel_output_asset_id UUID REFERENCES media_assets(id);

UPDATE community_post_media
  SET reel_status = 'READY',
      reel_output_asset_id = asset_id
  WHERE reel_duration_seconds IS NOT NULL AND reel_status IS NULL;

ALTER TABLE community_post_media
  ADD CONSTRAINT community_post_media_reel_consistency CHECK (
    (reel_status IS NULL AND reel_duration_seconds IS NULL AND reel_output_asset_id IS NULL)
    OR (reel_status = 'PROCESSING' AND reel_duration_seconds IS NULL AND reel_output_asset_id IS NULL)
    OR (reel_status = 'READY' AND reel_duration_seconds IS NOT NULL)
    OR (reel_status = 'FAILED' AND reel_duration_seconds IS NULL AND reel_output_asset_id IS NULL)
  );

CREATE TABLE community_reel_jobs (
  source_asset_id UUID PRIMARY KEY REFERENCES media_assets(id),
  post_id UUID NOT NULL REFERENCES community_posts(id),
  output_asset_id UUID REFERENCES media_assets(id),
  status VARCHAR(20) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'RUNNING', 'READY', 'FAILED', 'CANCELLED')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts >= 1),
  worker_id VARCHAR(120),
  lease_expires_at TIMESTAMPTZ,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  error_code VARCHAR(80),
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX community_reel_jobs_claimable
  ON community_reel_jobs(next_attempt_at, created_at)
  WHERE status = 'PENDING';

CREATE INDEX community_reel_jobs_running_lease
  ON community_reel_jobs(lease_expires_at)
  WHERE status = 'RUNNING';

CREATE INDEX community_reel_jobs_post_id
  ON community_reel_jobs(post_id);

CREATE FUNCTION cancel_community_reel_job_on_delete() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.retention_status IN ('DELETED', 'PURGED') THEN
    UPDATE community_reel_jobs
      SET status = 'CANCELLED',
          worker_id = NULL,
          lease_expires_at = NULL,
          error_code = 'SOURCE_UNAVAILABLE',
          updated_at = NOW()
      WHERE source_asset_id = NEW.id AND status IN ('PENDING', 'RUNNING');
    UPDATE community_post_media
      SET reel_status = 'FAILED'
      WHERE asset_id = NEW.id AND reel_status = 'PROCESSING';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER community_reel_job_source_retention
  AFTER UPDATE OF retention_status ON media_assets
  FOR EACH ROW WHEN (OLD.retention_status IS DISTINCT FROM NEW.retention_status)
  EXECUTE FUNCTION cancel_community_reel_job_on_delete();
