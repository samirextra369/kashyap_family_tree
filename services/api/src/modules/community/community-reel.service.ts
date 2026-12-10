import type { PoolClient } from 'pg';
import { CapabilityCohortService, communityReelsEnabled } from '../capabilities';
import { BadRequestException, ConflictException, Injectable, NotFoundException, Optional, ServiceUnavailableException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseService } from '../../database/database.service';
import { AuditOutboxRepository } from '../../database/repositories/audit-outbox.repository';
import { MediaStorageService } from '../../media/media-storage.service';
import { AuthenticatedUser } from '../auth/decorators/current-user.decorator';
import { MalwareScannerService } from '../profile/malware-scanner.service';
import { allowedFields, textField, uuid } from '../../common/validation/request-fields';
import { branchAccess } from '../auth/membership.policy';
import { CommunityService } from './community.service';
import { REEL_MAX_BYTES } from './reel-transcoder.service';

export { REEL_MAX_BYTES };

@Injectable()
export class CommunityReelService {
  constructor(
    private readonly db: DatabaseService,
    private readonly community: CommunityService,
    private readonly storage: MediaStorageService,
    private readonly scanner: MalwareScannerService,
    private readonly audit: AuditOutboxRepository,
    @Optional() private readonly cohorts?: CapabilityCohortService,
  ) {}

  private async enabled(user: AuthenticatedUser) {
    const on = this.cohorts ? await this.cohorts.communityReelsFor(user.id) : communityReelsEnabled();
    if (!on) throw new NotFoundException('Reels unavailable');
  }

  async upload(user: AuthenticatedUser, body: any, file?: { buffer: Buffer }) {
    await this.enabled(user);
    allowedFields(body, ['uploadId', 'branchId', 'caption', 'commentsEnabled']);
    const id = uuid(body.uploadId, 'upload ID');
    const branch = body.branchId ? uuid(body.branchId, 'branch') : null;
    branchAccess(user, branch);
    const caption = textField(body.caption, 'Caption', 2000);
    if (!['true', 'false'].includes(body.commentsEnabled)) throw new BadRequestException('Choose a comment setting');
    const comments = body.commentsEnabled === 'true';
    const buffer = file?.buffer;
    if (!buffer?.length || buffer.length > REEL_MAX_BYTES) throw new BadRequestException('Choose an MP4 up to 20 MiB');
    const checksum = createHash('sha256').update(buffer).digest('hex');
    const replay = async (client?: PoolClient) => {
      const row = (await this.db.query(`SELECT p.*,m.asset_id,m.reel_status,m.reel_duration_seconds,a.sha256_checksum
        FROM community_posts p LEFT JOIN community_post_media m ON m.post_id=p.id AND m.removed_at IS NULL
        LEFT JOIN media_assets a ON a.id=m.asset_id WHERE p.id=$1`, [id], client)).rows[0];
      if (!row) return null;
      if (row.author_user_id !== user.id || row.deleted_at || row.branch_id !== branch ||
          row.content !== caption || row.comments_enabled !== comments || row.sha256_checksum !== checksum ||
          row.reel_status == null) throw new ConflictException('Upload ID is already in use');
      return {
        id,
        assetId: row.asset_id,
        status: row.reel_status,
        ...(row.reel_duration_seconds == null ? {} : { durationSeconds: Number(row.reel_duration_seconds) }),
        moderationStatus: row.status,
      };
    };
    const existing = await replay();
    if (existing) return existing;

    const assetId = randomUUID();
    const name = `community_${assetId}.mp4`;
    const scan = await this.scanner.scanFile(buffer, name);
    if (scan.status === 'INFECTED') throw new BadRequestException('Video rejected by malware scanning');
    if (scan.status !== 'CLEAN') throw new ServiceUnavailableException('Video scanner unavailable');
    const bucket = 'private-community';
    const location = await this.storage.put(bucket, name, buffer, 'video/mp4', user.id);
    const stored = { bucket, file_name: name, storage_key: name, storage_path: location };
    try {
      const result = await this.db.transaction(async client => {
        const account = (await client.query(
          'SELECT 1 FROM user_accounts WHERE id=$1 AND is_active AND NOT is_suspended AND deleted_at IS NULL FOR NO KEY UPDATE',
          [user.id],
        )).rows[0];
        if (!account) throw new ConflictException('Active account required');
        const previous = await replay(client);
        if (previous) return previous;
        const post = (await client.query(`INSERT INTO community_posts
          (id,author_user_id,branch_id,title,content,category,status,comments_enabled)
          VALUES($1,$2,$3,$4,$5,'DISCUSSION','PENDING',$6) RETURNING *`,
          [id,user.id,branch,caption.slice(0, 160),caption,comments])).rows[0];
        await client.query(`INSERT INTO media_assets
          (id,uploader_user_id,storage_key,bucket,file_name,mime_type,byte_size,sha256_checksum,is_private,
           quarantine_status,retention_status,storage_path,scan_evidence)
          VALUES($1,$2,$3,$4,$3,'video/mp4',$5,$6,TRUE,'CLEAN','ACTIVE',$7,$8)`,
          [assetId,user.id,name,bucket,buffer.length,checksum,location,JSON.stringify(scan.evidence)]);
        await client.query(`INSERT INTO community_post_media
          (asset_id,post_id,client_upload_id,submitted_version,change_reason,reel_status,reel_duration_seconds)
          VALUES($1,$2,$2,$3,'Initial reel upload','PROCESSING',NULL)`, [assetId,id,post.version]);
        await client.query(`INSERT INTO community_reel_jobs (source_asset_id,post_id,status)
          VALUES($1,$2,'PENDING')`, [assetId,id]);
        await this.community.saveRevision(post,user.id,'Initial reel submission',client);
        await this.audit.recordAuditIntent({ action:'COMMUNITY_REEL_SUBMITTED',entityType:'community_post',
          entityId:id,actorId:user.id,newValue:{ assetId,status:'PROCESSING',commentsEnabled:comments } },client);
        return { id, assetId, status:'PROCESSING', moderationStatus:'PENDING' };
      });
      if (result.assetId !== assetId) await this.storage.remove(stored).catch(() => {});
      return result;
    } catch (error) {
      // Preserve bytes if the transaction may have committed.
      const persisted = await this.db.query('SELECT 1 FROM media_assets WHERE id=$1',[assetId]).catch(() => null);
      if (persisted && !persisted.rows.length) await this.storage.remove(stored).catch(() => {});
      throw error;
    }
  }

  async playback(id: string, user: AuthenticatedUser) {
    await this.enabled(user);
    return this.db.transaction(async client => {
      await this.community.visiblePost(id,user,client);
      const row = (await client.query(`SELECT a.*
        FROM community_post_media m
        JOIN media_assets src ON src.id=m.asset_id
        JOIN media_assets a ON a.id=COALESCE(m.reel_output_asset_id, m.asset_id)
        WHERE m.post_id=$1 AND m.removed_at IS NULL AND m.reel_status='READY' AND m.reel_duration_seconds IS NOT NULL
          AND src.quarantine_status='CLEAN' AND src.retention_status IN ('ACTIVE','LEGAL_HOLD')
          AND a.bucket='private-community' AND a.is_private AND a.mime_type='video/mp4'
          AND a.quarantine_status='CLEAN' AND a.retention_status IN ('ACTIVE','LEGAL_HOLD')
        FOR SHARE OF a`, [id])).rows[0];
      if (!row) throw new NotFoundException('Reel unavailable');
      return this.storage.read(row, REEL_MAX_BYTES);
    });
  }
}
