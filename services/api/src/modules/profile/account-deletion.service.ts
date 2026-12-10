import { Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { PoolClient } from 'pg';
import { DatabaseService } from '../../database/database.service';
import { AuditOutboxRepository } from '../../database/repositories/audit-outbox.repository';
import { runsBackgroundJobs } from '../../platform/runtime/process-role';
import { AnalyticsService } from '../analytics';
import { ProfileService } from './profile.service';

const INTERVAL_MS = 3600 * 1000;
const BATCH_SIZE = 10;
const MAX_BATCHES = 5;
/** Claims still in review when the member leaves. They are withdrawn, never approved. */
const OPEN_CLAIM_STATUSES = ['PENDING_TIER1', 'PENDING_TIER2', 'CORRECTION_REQUESTED', 'RESUBMITTED', 'ESCALATED'];

export interface AccountDeletionRunDto { completed: number; skipped: number }

/**
 * Worker-only completion of account deletions whose 30-day grace ended (PRF-09, doc 19 section 2 steps 3-6).
 * The request, OTP and grace start live in ProfileService.deleteAccount; signing in cancels in AuthService.
 *
 * Reading of the chat rule (MSG-08): the leaving member's own messages are deleted exactly as when a member
 * deletes them (deleted_at set) and their text is cleared, because it is personal data. Rows of a conversation
 * are not hard-deleted here: that happens only when the other side has deleted too, which is outside this job.
 * Community posts and comments become author-removed content and follow the 180-day removed-content row.
 *
 * The user_accounts row stays as a tombstone (deleted_at set, personal columns cleared) because chat, community,
 * audit and claim rows reference it with foreign keys.
 */
@Injectable()
export class AccountDeletionService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AccountDeletionService.name);
  private timer?: NodeJS.Timeout;
  private running?: Promise<unknown>;

  constructor(
    private readonly db: DatabaseService,
    private readonly auditOutbox: AuditOutboxRepository,
    private readonly profile: ProfileService,
    @Optional() private readonly analytics?: AnalyticsService,
  ) {}

  onModuleInit(): void {
    if (process.env.NODE_ENV === 'test' || !runsBackgroundJobs() || this.db.getIsMemoryDb?.()) return;
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = this.runDue()
        .catch(() => this.logger.warn('ACCOUNT_DELETION_TICK_FAILED'))
        .finally(() => { this.running = undefined; });
    }, INTERVAL_MS);
    this.timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.running;
  }

  /** Completes due deletions in bounded batches. Safe to run on several workers and to repeat. */
  async runDue(now: Date = new Date()): Promise<AccountDeletionRunDto> {
    let completed = 0;
    let skipped = 0;
    for (let batch = 0; batch < MAX_BATCHES; batch++) {
      const due = await this.db.query<{ id: string }>(
        `SELECT id FROM user_accounts
         WHERE deletion_effective_at IS NOT NULL AND deletion_effective_at <= $1 AND deleted_at IS NULL
         ORDER BY deletion_effective_at, id LIMIT $2`,
        [now.toISOString(), BATCH_SIZE]);
      if (due.rows.length === 0) break;
      let progressed = 0;
      for (const row of due.rows) {
        try {
          if (await this.completeOne(row.id, now)) { completed++; progressed++; } else skipped++;
        } catch {
          skipped++;
          this.logger.warn('ACCOUNT_DELETION_FAILED'); // no ids, no personal data
        }
      }
      if (progressed === 0) break;
    }
    if (completed > 0) this.logger.log(`Account deletions completed: ${completed}`);
    return { completed, skipped };
  }

  private async completeOne(userId: string, now: Date): Promise<boolean> {
    let email: string | null = null;
    const done = await this.db.transaction(async (client) => {
      const user = (await client.query<{ id: string; person_id: string | null }>(
        `SELECT id, person_id FROM user_accounts
         WHERE id = $1 AND deleted_at IS NULL AND deletion_effective_at IS NOT NULL AND deletion_effective_at <= $2
         FOR UPDATE SKIP LOCKED`, [userId, now.toISOString()])).rows[0];
      if (!user) return false;

      email = (await client.query<{ email: string }>(
        'SELECT email FROM account_email_identities WHERE user_id = $1', [userId])).rows[0]?.email ?? null;

      const person = await this.unclaimPerson(client, userId, user.person_id);
      const claims = await this.closeClaims(client, userId);
      await this.releaseMedia(client, userId);
      await this.removeMessages(client, userId);
      const content = await this.removeCommunityContent(client, userId);

      await client.query("UPDATE household_locations SET map_consent=false,approx_latitude=NULL,approx_longitude=NULL,status='WITHDRAWN',version=version+1,updated_at=now() WHERE owner_user_id=$1", [userId]);
      await client.query('DELETE FROM user_sessions WHERE user_id = $1', [userId]);
      await client.query('DELETE FROM push_token_registrations WHERE user_id = $1', [userId]);
      await client.query('DELETE FROM devices WHERE user_id = $1', [userId]);
      await client.query('DELETE FROM notification_preferences WHERE user_id = $1', [userId]);
      await client.query('DELETE FROM chat_blocks WHERE blocker_id = $1', [userId]);
      await client.query('DELETE FROM user_roles WHERE user_id = $1', [userId]);
      // Deleting the identity row lets the address (or phone) register again as a new account.
      await client.query('DELETE FROM account_email_identities WHERE user_id = $1', [userId]);
      await client.query(
        'UPDATE auth_challenges SET email_destination=NULL, phone_number=NULL, consumed_at=COALESCE(consumed_at,NOW()) WHERE user_id=$1', [userId]);

      await client.query(
        `UPDATE user_accounts
         SET phone_number = NULL, is_phone_verified = FALSE, person_id = NULL, avatar_asset_id = NULL,
             unlinked_profile = NULL, suspension_reason = NULL, is_active = FALSE, analytics_opt_out = TRUE,
             privacy_settings = '{"profileVisibility":"PRIVATE","contactVisibility":"PRIVATE","addressVisibility":"PRIVATE"}'::jsonb,
             deleted_at = NOW(), updated_at = NOW()
         WHERE id = $1`, [userId]);
      await this.analytics?.deleteAccountEvents(userId, client);

      // Counts and flags only: no address, phone, name or content.
      await this.auditOutbox.recordAuditIntent({
        action: 'ACCOUNT_DELETION_COMPLETED', entityType: 'user_accounts', entityId: userId, actorId: null,
        actorRole: 'SYSTEM',
        newValue: { genealogyPreserved: true, personUnclaimed: person, claimsClosed: claims, ...content },
      }, client);
      return true;
    });
    if (!done) return false;

    // After commit. Both are best effort and never undo the deletion.
    await this.profile.processMediaDeletionQueue().catch(() => this.logger.warn('ACCOUNT_DELETION_MEDIA_CLEANUP_FAILED'));
    if (email) await this.profile.sendAccountDeletedNotice(email, userId);
    return true;
  }

  /** Same unlink as the E3-5 link revert: the Person stays, kind unchanged, and is no longer claimed. */
  private async unclaimPerson(client: PoolClient, userId: string, personId: string | null): Promise<boolean> {
    const res = await client.query(
      `UPDATE persons SET is_claimed = FALSE, claimed_user_id = NULL, version = version + 1, updated_at = NOW()
       WHERE claimed_user_id = $1 OR id = $2 RETURNING id`, [userId, personId]);
    return (res.rowCount ?? 0) > 0;
  }

  /** Approved claims become REVOKED with review_notes 'account_deleted' (the claims table keeps its reason there). */
  private async closeClaims(client: PoolClient, userId: string): Promise<number> {
    const revoked = await client.query(
      `UPDATE profile_claims SET status = 'REVOKED', review_notes = 'account_deleted', reviewed_at = NOW(),
         version = version + 1, updated_at = NOW()
       WHERE claimant_user_id = $1 AND status = 'APPROVED'`, [userId]);
    const withdrawn = await client.query(
      `UPDATE profile_claims SET status = 'WITHDRAWN', review_notes = 'account_deleted', version = version + 1, updated_at = NOW()
       WHERE claimant_user_id = $1 AND status = ANY($2::text[])`, [userId, OPEN_CLAIM_STATUSES]);
    return (revoked.rowCount ?? 0) + (withdrawn.rowCount ?? 0);
  }

  /** Disputed-claim evidence goes on legal hold; every other upload is queued for physical deletion. */
  private async releaseMedia(client: PoolClient, userId: string): Promise<void> {
    const held = await client.query<{ media_asset_id: string; claim_id: string }>(
      `SELECT a.media_asset_id, c.id AS claim_id
       FROM claim_evidence_attachments a JOIN profile_claims c ON a.claim_id = c.id
       WHERE c.status = 'DISPUTED' AND a.media_asset_id IN (SELECT id FROM media_assets WHERE uploader_user_id = $1)`, [userId]);
    const heldIds = held.rows.map((r) => r.media_asset_id);
    for (const row of held.rows) {
      await client.query(`UPDATE media_assets SET retention_status = 'LEGAL_HOLD' WHERE id = $1`, [row.media_asset_id]);
      await client.query(
        `INSERT INTO data_retention_records (
           user_id, asset_id, holding_authority, legal_basis, retention_reason,
           release_conditions, retention_period_days, expires_at, review_scheduled_at
         ) VALUES ($1, $2, $3, $4, $5, $6, 1095, NOW() + INTERVAL '1095 days', NOW() + INTERVAL '180 days')`,
        [userId, row.media_asset_id, 'GOVERNING_BOARD_CENTRAL_GENEALOGY_AUTHORITY', 'STATUTORY_DISPUTE_RESOLUTION_EVIDENCE',
          `Contested claim dispute evidence for claim ${row.claim_id}`,
          'Resolution of contested dispute or expiry of 3-year statutory claims period']);
    }
    const rest = await client.query<{ id: string; storage_path: string | null }>(
      `SELECT id, storage_path FROM media_assets
       WHERE uploader_user_id = $1 AND bucket <> 'private-derivatives' AND id <> ALL($2::uuid[])`,
      [userId, heldIds]);
    for (const asset of rest.rows) {
      await client.query(`UPDATE media_assets SET retention_status = 'DELETED' WHERE id = $1`, [asset.id]);
      if (asset.storage_path) {
        await client.query(`INSERT INTO media_deletion_queue (asset_id, storage_path, status) VALUES ($1, $2, 'PENDING')`, [asset.id, asset.storage_path]);
      }
    }
  }

  private async removeMessages(client: PoolClient, userId: string): Promise<void> {
    await client.query(
      `UPDATE chat_messages SET deleted_at = COALESCE(deleted_at, NOW()), message_text = ''
       WHERE sender_id = $1 AND (deleted_at IS NULL OR message_text <> '')`, [userId]);
    await client.query('UPDATE chat_participants SET left_at = COALESCE(left_at, NOW()) WHERE user_id = $1', [userId]);
  }

  private async removeCommunityContent(client: PoolClient, userId: string): Promise<{ postsRemoved: number; commentsRemoved: number }> {
    const posts = await client.query<{ id: string }>(
      `UPDATE community_posts SET status = 'DELETED', deleted_at = NOW(), version = version + 1, updated_at = NOW()
       WHERE author_user_id = $1 AND deleted_at IS NULL RETURNING id`, [userId]);
    const postIds = posts.rows.map((r) => r.id);
    if (postIds.length > 0) {
      await client.query("UPDATE community_post_appeals SET status='WITHDRAWN',resolved_at=now() WHERE post_id = ANY($1::uuid[]) AND status='OPEN'", [postIds]);
      await client.query("UPDATE community_comment_reports SET status='WITHDRAWN',resolved_at=now() WHERE status='OPEN' AND comment_id IN (SELECT id FROM community_comments WHERE post_id = ANY($1::uuid[]))", [postIds]);
      await client.query("UPDATE community_escalations SET status='WITHDRAWN',resolved_at=now() WHERE post_id = ANY($1::uuid[]) AND status='OPEN'", [postIds]);
    }
    const comments = await client.query(
      `UPDATE community_comments SET deleted_at = NOW(), moderation_version = moderation_version + 1, removal_kind = 'AUTHOR'
       WHERE author_user_id = $1 AND deleted_at IS NULL`, [userId]);
    return { postsRemoved: postIds.length, commentsRemoved: comments.rowCount ?? 0 };
  }
}
