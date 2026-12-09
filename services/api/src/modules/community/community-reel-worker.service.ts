import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseService } from '../../database/database.service';
import { AuditOutboxRepository } from '../../database/repositories/audit-outbox.repository';
import { MediaStorageService } from '../../media/media-storage.service';
import { IN_WORKER_PROCESS, runsBackgroundJobs } from '../../platform/runtime/process-role';
import { REEL_MAX_BYTES, REEL_MAX_DURATION_SECONDS, ReelPermanentError, ReelTranscoderService } from './reel-transcoder.service';

const LEASE_SECONDS = 120;
const POLL_INTERVAL_MS = 5000;

class ReelLeaseLostError extends Error {
  constructor() {
    super('Reel worker lease lost');
  }
}

class ReelSourceUnavailableError extends Error {
  constructor() {
    super('Reel source is unavailable');
  }
}

interface ClaimedReelJob {
  source_asset_id: string;
  post_id: string;
  status: string;
  attempts: number;
  max_attempts: number;
  bucket: string;
  file_name: string;
  storage_key: string;
  storage_path: string;
  byte_size: string | number;
  sha256_checksum: string;
  mime_type: string;
  uploader_user_id: string;
  quarantine_status: string;
  retention_status: string;
  post_deleted_at: Date | null;
  media_removed_at: Date | null;
}

interface OutputCandidate {
  id: string;
  bucket: string;
  file_name: string;
  storage_key: string;
  storage_path: string;
}

@Injectable()
export class CommunityReelWorkerService implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private running?: Promise<number>;
  private stopped = false;
  private lifecycle: 'STARTING' | 'RUNNING' | 'TEST_DISABLED' | 'STOPPED' | typeof IN_WORKER_PROCESS = 'STARTING';

  constructor(
    private readonly db: DatabaseService,
    private readonly storage: MediaStorageService,
    private readonly audit: AuditOutboxRepository,
    private readonly transcoder: ReelTranscoderService,
  ) {}

  getLifecycle() {
    return this.lifecycle;
  }

  onModuleInit() {
    if (this.stopped) return;
    if (process.env.NODE_ENV === 'test') {
      this.lifecycle = 'TEST_DISABLED';
      return;
    }
    if (!runsBackgroundJobs()) {
      this.lifecycle = IN_WORKER_PROCESS;
      return;
    }
    this.timer = setInterval(() => {
      if (this.stopped || this.running) return;
      this.running = this.processPending().catch(() => 0).finally(() => {
        this.running = undefined;
      });
    }, POLL_INTERVAL_MS);
    this.timer.unref();
    this.lifecycle = 'RUNNING';
  }

  async onModuleDestroy() {
    this.stopped = true;
    this.lifecycle = 'STOPPED';
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    await this.running;
  }

  async processPending(limit = 2): Promise<number> {
    let completed = 0;
    const bounded = Math.min(Math.max(limit, 0), 10);
    for (let i = 0; i < bounded; i++) {
      const outcome = await this.processOne();
      if (outcome === 'empty') break;
      if (outcome === 'completed') completed++;
    }
    return completed;
  }

  private async processOne(): Promise<'completed' | 'skipped' | 'empty'> {
    const claimToken = randomUUID();
    const claimed = await this.claimNextJob(claimToken);
    if (claimed === 'empty' || claimed === 'skipped') return claimed;

    const { job } = claimed;
    let candidate: OutputCandidate | undefined;

    try {
      const sourceBytes = await this.storage.read(job, REEL_MAX_BYTES);
      const transcoded = await this.transcoder.transcode(sourceBytes);
      if (
        !transcoded?.buffer?.length ||
        transcoded.buffer.length > REEL_MAX_BYTES ||
        !Number.isFinite(transcoded.durationSeconds) ||
        transcoded.durationSeconds <= 0 ||
        transcoded.durationSeconds > REEL_MAX_DURATION_SECONDS
      ) {
        throw new ReelPermanentError('REEL_INVALID_OUTPUT', 'Transcoded reel failed output validation');
      }

      const outputAssetId = randomUUID();
      const outputFileName = `community_${outputAssetId}.mp4`;
      const outputLocation = await this.storage.put(
        'private-community',
        outputFileName,
        transcoded.buffer,
        'video/mp4',
        job.uploader_user_id,
      );
      candidate = {
        id: outputAssetId,
        bucket: 'private-community',
        file_name: outputFileName,
        storage_key: outputFileName,
        storage_path: outputLocation,
      };

      await this.commitReady(job, claimToken, candidate, transcoded.buffer, transcoded.durationSeconds);
      return 'completed';
    } catch (error) {
      if (candidate) {
        try {
          const persisted = await this.db.query('SELECT id FROM media_assets WHERE id = $1', [candidate.id]);
          if (!persisted.rows.length) {
            await this.storage.remove(candidate);
          }
        } catch {
          // Best-effort cleanup; media inventory reconciles orphaned objects if DB check fails.
        }
      }

      if (error instanceof ReelLeaseLostError) {
        return 'skipped';
      }
      if (error instanceof ReelSourceUnavailableError) {
        await this.markCancelled(job.source_asset_id, claimToken).catch(() => {});
        return 'skipped';
      }

      await this.handleFailure(job, claimToken, error).catch(() => {});
      return 'skipped';
    }
  }

  private async claimNextJob(
    claimToken: string,
  ): Promise<{ job: ClaimedReelJob } | 'skipped' | 'empty'> {
    return this.db.transaction(async client => {
      const row = (await client.query<ClaimedReelJob>(
        `SELECT j.*, a.bucket, a.file_name, a.storage_key, a.storage_path, a.byte_size,
                a.sha256_checksum, a.mime_type, a.uploader_user_id, a.quarantine_status, a.retention_status,
                p.deleted_at AS post_deleted_at, m.removed_at AS media_removed_at
         FROM community_reel_jobs j
         JOIN media_assets a ON a.id = j.source_asset_id
         JOIN community_posts p ON p.id = j.post_id
         JOIN community_post_media m ON m.asset_id = j.source_asset_id AND m.post_id = j.post_id
         WHERE (
           (j.status = 'PENDING' AND j.next_attempt_at <= NOW())
           OR (j.status = 'RUNNING' AND j.lease_expires_at <= NOW())
         )
         ORDER BY j.next_attempt_at ASC, j.created_at ASC
         FOR UPDATE OF j SKIP LOCKED
         LIMIT 1`,
      )).rows[0];

      if (!row) return 'empty';

      if (
        row.quarantine_status !== 'CLEAN' ||
        !['ACTIVE', 'LEGAL_HOLD'].includes(row.retention_status) ||
        row.post_deleted_at !== null ||
        row.media_removed_at !== null
      ) {
        await client.query(
          `UPDATE community_reel_jobs
           SET status = 'CANCELLED', worker_id = NULL, lease_expires_at = NULL,
               error_code = 'SOURCE_UNAVAILABLE', completed_at = NOW(), updated_at = NOW()
           WHERE source_asset_id = $1`,
          [row.source_asset_id],
        );
        await client.query(
          `UPDATE community_post_media
           SET reel_status = 'FAILED'
           WHERE asset_id = $1 AND reel_status = 'PROCESSING'`,
          [row.source_asset_id],
        );
        return 'skipped';
      }

      if (row.status === 'RUNNING' && row.attempts >= row.max_attempts) {
        await client.query(
          `UPDATE community_reel_jobs
           SET status = 'FAILED', worker_id = NULL, lease_expires_at = NULL,
               error_code = 'REEL_LEASE_EXPIRED', completed_at = NOW(), updated_at = NOW()
           WHERE source_asset_id = $1`,
          [row.source_asset_id],
        );
        await client.query(
          `UPDATE community_post_media
           SET reel_status = 'FAILED'
           WHERE asset_id = $1 AND reel_status = 'PROCESSING'`,
          [row.source_asset_id],
        );
        await this.audit.recordAuditIntent({
          action: 'COMMUNITY_REEL_FAILED',
          entityType: 'community_post',
          entityId: row.post_id,
          actorId: row.uploader_user_id,
          actorRole: 'SYSTEM',
          newValue: { sourceAssetId: row.source_asset_id, errorCode: 'REEL_LEASE_EXPIRED', attempts: row.attempts },
        }, client);
        return 'skipped';
      }

      const nextAttempt = row.attempts + 1;
      await client.query(
        `UPDATE community_reel_jobs
         SET status = 'RUNNING',
             attempts = $2,
             worker_id = $3,
             lease_expires_at = NOW() + ($4 * INTERVAL '1 second'),
             started_at = COALESCE(started_at, NOW()),
             updated_at = NOW()
         WHERE source_asset_id = $1`,
        [row.source_asset_id, nextAttempt, claimToken, LEASE_SECONDS],
      );

      return { job: { ...row, status: 'RUNNING', attempts: nextAttempt } };
    });
  }

  private async commitReady(
    job: ClaimedReelJob,
    claimToken: string,
    candidate: OutputCandidate,
    outputBuffer: Buffer,
    durationSeconds: number,
  ) {
    const checksum = createHash('sha256').update(outputBuffer).digest('hex');
    await this.db.transaction(async client => {
      const locked = (await client.query<ClaimedReelJob>(
        `SELECT * FROM community_reel_jobs
         WHERE source_asset_id = $1 AND status = 'RUNNING' AND worker_id = $2 AND lease_expires_at > NOW()
         FOR UPDATE`,
        [job.source_asset_id, claimToken],
      )).rows[0];
      if (!locked) throw new ReelLeaseLostError();

      const live = (await client.query<{
        quarantine_status: string;
        retention_status: string;
        post_deleted_at: Date | null;
        media_removed_at: Date | null;
      }>(
        `SELECT a.quarantine_status, a.retention_status, p.deleted_at AS post_deleted_at, m.removed_at AS media_removed_at
         FROM media_assets a
         JOIN community_post_media m ON m.asset_id = a.id
         JOIN community_posts p ON p.id = m.post_id
         WHERE a.id = $1 AND m.post_id = $2
         FOR SHARE OF a`,
        [job.source_asset_id, job.post_id],
      )).rows[0];

      if (
        !live ||
        live.quarantine_status !== 'CLEAN' ||
        !['ACTIVE', 'LEGAL_HOLD'].includes(live.retention_status) ||
        live.post_deleted_at !== null ||
        live.media_removed_at !== null
      ) {
        throw new ReelSourceUnavailableError();
      }

      await client.query(
        `INSERT INTO media_assets
          (id, uploader_user_id, storage_key, bucket, file_name, mime_type, byte_size, sha256_checksum,
           is_private, quarantine_status, retention_status, storage_path, scan_evidence)
         VALUES ($1, $2, $3, 'private-community', $3, 'video/mp4', $4, $5, TRUE, 'CLEAN', $6, $7, $8)`,
        [
          candidate.id,
          job.uploader_user_id,
          candidate.file_name,
          outputBuffer.length,
          checksum,
          live.retention_status,
          candidate.storage_path,
          JSON.stringify({ derivedFrom: job.source_asset_id, sourceScan: 'CLEAN', processor: 'ffmpeg' }),
        ],
      );

      await client.query(
        `UPDATE community_post_media
         SET reel_status = 'READY',
             reel_duration_seconds = $2,
             reel_output_asset_id = $3
         WHERE asset_id = $1 AND post_id = $4 AND removed_at IS NULL`,
        [job.source_asset_id, durationSeconds, candidate.id, job.post_id],
      );

      await client.query(
        `UPDATE community_reel_jobs
         SET status = 'READY',
             output_asset_id = $2,
             worker_id = NULL,
             lease_expires_at = NULL,
             error_code = NULL,
             completed_at = NOW(),
             updated_at = NOW()
         WHERE source_asset_id = $1`,
        [job.source_asset_id, candidate.id],
      );

      await this.audit.recordAuditIntent({
        action: 'COMMUNITY_REEL_READY',
        entityType: 'community_post',
        entityId: job.post_id,
        actorId: job.uploader_user_id,
        actorRole: 'SYSTEM',
        newValue: {
          sourceAssetId: job.source_asset_id,
          outputAssetId: candidate.id,
          durationSeconds,
        },
      }, client);
    });
  }

  private async markCancelled(sourceAssetId: string, claimToken: string) {
    await this.db.transaction(async client => {
      const res = await client.query(
        `UPDATE community_reel_jobs
         SET status = 'CANCELLED', worker_id = NULL, lease_expires_at = NULL,
             error_code = 'SOURCE_UNAVAILABLE', completed_at = NOW(), updated_at = NOW()
         WHERE source_asset_id = $1 AND status = 'RUNNING' AND worker_id = $2
         RETURNING source_asset_id`,
        [sourceAssetId, claimToken],
      );
      if (res.rows.length) {
        await client.query(
          `UPDATE community_post_media
           SET reel_status = 'FAILED'
           WHERE asset_id = $1 AND reel_status = 'PROCESSING'`,
          [sourceAssetId],
        );
      }
    });
  }

  private async handleFailure(job: ClaimedReelJob, claimToken: string, error: unknown) {
    const permanent = error instanceof ReelPermanentError;
    const exhausted = permanent || job.attempts >= job.max_attempts;
    const errorCode = permanent
      ? error.errorCode
      : exhausted
        ? 'REEL_TRANSCODE_FAILED'
        : 'REEL_TRANSCODE_RETRY';

    await this.db.transaction(async client => {
      const updated = (await client.query<{ source_asset_id: string }>(
        `UPDATE community_reel_jobs
         SET status = CASE WHEN $3 THEN 'FAILED' ELSE 'PENDING' END,
             worker_id = NULL,
             lease_expires_at = NULL,
             error_code = $4,
             completed_at = CASE WHEN $3 THEN NOW() ELSE NULL END,
             next_attempt_at = CASE WHEN $3 THEN next_attempt_at
               ELSE NOW() + LEAST(3600, 10 * POWER(2, LEAST(GREATEST(attempts - 1, 0), 8))) * INTERVAL '1 second'
             END,
             updated_at = NOW()
         WHERE source_asset_id = $1 AND status = 'RUNNING' AND worker_id = $2
         RETURNING source_asset_id`,
        [job.source_asset_id, claimToken, exhausted, errorCode],
      )).rows[0];

      if (!updated) return;

      if (exhausted) {
        await client.query(
          `UPDATE community_post_media
           SET reel_status = 'FAILED'
           WHERE asset_id = $1 AND reel_status = 'PROCESSING'`,
          [job.source_asset_id],
        );
        await this.audit.recordAuditIntent({
          action: 'COMMUNITY_REEL_FAILED',
          entityType: 'community_post',
          entityId: job.post_id,
          actorId: job.uploader_user_id,
          actorRole: 'SYSTEM',
          newValue: { sourceAssetId: job.source_asset_id, errorCode, attempts: job.attempts },
        }, client);
      }
    });
  }
}
