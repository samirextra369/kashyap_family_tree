DROP TRIGGER IF EXISTS community_reel_job_source_retention ON media_assets;
DROP FUNCTION IF EXISTS cancel_community_reel_job_on_delete();
DROP TABLE IF EXISTS community_reel_jobs;
ALTER TABLE community_post_media DROP CONSTRAINT IF EXISTS community_post_media_reel_consistency;
ALTER TABLE community_post_media
  DROP COLUMN IF EXISTS reel_output_asset_id,
  DROP COLUMN IF EXISTS reel_status;
