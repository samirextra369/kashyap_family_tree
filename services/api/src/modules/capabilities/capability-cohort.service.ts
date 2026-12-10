import type { PoolClient } from 'pg';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import {
  CapabilityCohortDto, CapabilityRolloutDto, COHORT_ELIGIBLE_CAPABILITIES, CohortEligibleCapability,
} from '@kashyap/contracts';
import { DatabaseService } from '../../database/database.service';
import { AuditOutboxRepository } from '../../database/repositories/audit-outbox.repository';
import { allowedFields, textField, uuid } from '../../common/validation/request-fields';
import { cohortAllows, communityReelsEnabled, RolloutForUser } from './capabilities';

const KEY = /^[a-z][a-z0-9_-]{1,39}$/;

function cohortKey(value: unknown): string {
  if (typeof value !== 'string' || !KEY.test(value)) throw new BadRequestException('Invalid cohort key');
  return value;
}

/** R1-4 per-user capability cohorts. Audit rows carry cohort keys and account ids only, never personal data. */
@Injectable()
export class CapabilityCohortService {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditOutboxRepository) {}

  /** Effective Reels availability for one account: server flag AND rollout. One indexed query, no cache. */
  async communityReelsFor(userId: string): Promise<boolean> {
    if (!communityReelsEnabled()) return false;
    const row = (await this.db.query(
      `SELECT r.mode, EXISTS (SELECT 1 FROM capability_rollout_cohorts rc
         JOIN capability_cohort_members m ON m.cohort_key = rc.cohort_key
         WHERE rc.capability = r.capability AND m.user_id = $2) AS member
       FROM capability_rollouts r WHERE r.capability = $1`, ['communityReels', userId])).rows[0];
    return cohortAllows(row as RolloutForUser | undefined);
  }

  private async authorize(userId: string, tx: PoolClient) {
    const rows = (await tx.query(`SELECT u.id FROM user_accounts u JOIN user_roles r ON r.user_id=u.id AND r.role='SUPER_ADMIN'
      WHERE u.id=$1 AND u.is_active=TRUE AND u.is_phone_verified=TRUE AND u.is_suspended=FALSE AND u.deleted_at IS NULL FOR SHARE OF u,r`, [userId])).rows;
    if (!rows.length) throw new ForbiddenException('Current phone-verified Super Admin authority required');
  }

  private fields(body: unknown, keys: string[]): Record<string, unknown> {
    allowedFields(body, keys);
    return body as Record<string, unknown>;
  }

  async list(actorId: string): Promise<{ cohorts: CapabilityCohortDto[]; rollouts: CapabilityRolloutDto[] }> {
    return this.db.transaction(async tx => {
      await this.authorize(actorId, tx);
      const cohorts = (await tx.query(`SELECT c.key, c.description, c.created_at AS "createdAt",
        (SELECT COUNT(*)::int FROM capability_cohort_members m WHERE m.cohort_key=c.key) AS "memberCount"
        FROM capability_cohorts c ORDER BY c.key`)).rows;
      const stored = (await tx.query(`SELECT r.capability, r.mode,
        COALESCE(ARRAY(SELECT rc.cohort_key FROM capability_rollout_cohorts rc WHERE rc.capability=r.capability ORDER BY 1), '{}') AS "cohortKeys"
        FROM capability_rollouts r`)).rows;
      const rollouts = COHORT_ELIGIBLE_CAPABILITIES.map(capability =>
        stored.find(r => r.capability === capability) ?? { capability, mode: 'GLOBAL', cohortKeys: [] });
      return { cohorts, rollouts };
    });
  }

  async createCohort(actorId: string, body: unknown): Promise<CapabilityCohortDto> {
    return this.db.transaction(async tx => {
      await this.authorize(actorId, tx);
      const b = this.fields(body, ['key', 'description']);
      const key = cohortKey(b.key);
      const description = textField(b.description, 'Description', 300);
      const row = (await tx.query(`INSERT INTO capability_cohorts(key, description, created_by) VALUES($1,$2,$3)
        ON CONFLICT (key) DO NOTHING RETURNING key, description, created_at AS "createdAt"`, [key, description, actorId])).rows[0];
      if (!row) throw new ConflictException('Cohort already exists');
      await this.audit.recordAuditIntent({ action: 'CAP_COHORT_CREATED', entityType: 'CAPABILITY_COHORT', entityId: key, actorId, newValue: { key } }, tx);
      return { ...row, memberCount: 0 };
    });
  }

  async deleteCohort(actorId: string, key: string): Promise<void> {
    await this.db.transaction(async tx => {
      await this.authorize(actorId, tx);
      cohortKey(key);
      const gone = (await tx.query('DELETE FROM capability_cohorts WHERE key=$1 RETURNING key', [key])).rows[0];
      if (!gone) throw new NotFoundException('Cohort not found');
      await this.audit.recordAuditIntent({ action: 'CAP_COHORT_DELETED', entityType: 'CAPABILITY_COHORT', entityId: key, actorId, oldValue: { key } }, tx);
    });
  }

  async addMember(actorId: string, key: string, userIdRaw: string): Promise<void> {
    await this.db.transaction(async tx => {
      await this.authorize(actorId, tx);
      cohortKey(key);
      const userId = uuid(userIdRaw, 'user');
      if (!(await tx.query('SELECT 1 FROM capability_cohorts WHERE key=$1', [key])).rows.length) throw new NotFoundException('Cohort not found');
      if (!(await tx.query('SELECT 1 FROM user_accounts WHERE id=$1 AND deleted_at IS NULL', [userId])).rows.length) throw new NotFoundException('Account not found');
      const added = (await tx.query(`INSERT INTO capability_cohort_members(cohort_key, user_id, added_by) VALUES($1,$2,$3)
        ON CONFLICT DO NOTHING RETURNING user_id`, [key, userId, actorId])).rows[0];
      if (added) await this.audit.recordAuditIntent({ action: 'CAP_COHORT_MEMBER_ADD', entityType: 'CAPABILITY_COHORT', entityId: key, actorId, newValue: { key, userId } }, tx);
    });
  }

  async removeMember(actorId: string, key: string, userIdRaw: string): Promise<void> {
    await this.db.transaction(async tx => {
      await this.authorize(actorId, tx);
      cohortKey(key);
      const userId = uuid(userIdRaw, 'user');
      const removed = (await tx.query('DELETE FROM capability_cohort_members WHERE cohort_key=$1 AND user_id=$2 RETURNING user_id', [key, userId])).rows[0];
      if (removed) await this.audit.recordAuditIntent({ action: 'CAP_COHORT_MEMBER_DEL', entityType: 'CAPABILITY_COHORT', entityId: key, actorId, oldValue: { key, userId } }, tx);
    });
  }

  async setRollout(actorId: string, capabilityRaw: string, body: unknown): Promise<CapabilityRolloutDto> {
    return this.db.transaction(async tx => {
      await this.authorize(actorId, tx);
      if (!(COHORT_ELIGIBLE_CAPABILITIES as readonly string[]).includes(capabilityRaw)) throw new BadRequestException('Capability is not cohort-eligible');
      const capability = capabilityRaw as CohortEligibleCapability;
      const b = this.fields(body, ['mode', 'cohortKeys']);
      if (b.mode !== 'GLOBAL' && b.mode !== 'COHORTS') throw new BadRequestException('Invalid rollout mode');
      const mode: 'GLOBAL' | 'COHORTS' = b.mode;
      const keys = b.cohortKeys === undefined ? [] : b.cohortKeys;
      if (!Array.isArray(keys) || keys.length > 20) throw new BadRequestException('Invalid cohort list');
      const cohortKeys = [...new Set(keys.map(cohortKey))].sort();
      if (mode === 'COHORTS' && !cohortKeys.length) throw new BadRequestException('Name at least one cohort');
      if (mode === 'GLOBAL' && cohortKeys.length) throw new BadRequestException('GLOBAL rollout takes no cohorts');
      if (cohortKeys.length) {
        const found = (await tx.query('SELECT key FROM capability_cohorts WHERE key = ANY($1::text[])', [cohortKeys])).rows.length;
        if (found !== cohortKeys.length) throw new NotFoundException('Cohort not found');
      }
      const old = (await tx.query(`SELECT mode, ARRAY(SELECT cohort_key FROM capability_rollout_cohorts WHERE capability=$1 ORDER BY 1) AS keys
        FROM capability_rollouts WHERE capability=$1 FOR UPDATE`, [capability])).rows[0];
      await tx.query(`INSERT INTO capability_rollouts(capability, mode, updated_by) VALUES($1,$2,$3)
        ON CONFLICT (capability) DO UPDATE SET mode=EXCLUDED.mode, updated_by=EXCLUDED.updated_by, updated_at=clock_timestamp()`, [capability, mode, actorId]);
      await tx.query('DELETE FROM capability_rollout_cohorts WHERE capability=$1', [capability]);
      for (const k of cohortKeys) await tx.query('INSERT INTO capability_rollout_cohorts(capability, cohort_key) VALUES($1,$2)', [capability, k]);
      await this.audit.recordAuditIntent({
        action: 'CAP_ROLLOUT_SET', entityType: 'CAPABILITY_ROLLOUT', entityId: capability, actorId,
        oldValue: old ? { mode: old.mode, cohortKeys: old.keys } : { mode: 'GLOBAL', cohortKeys: [] },
        newValue: { mode, cohortKeys },
      }, tx);
      return { capability, mode, cohortKeys };
    });
  }
}
