import { ConflictException, ForbiddenException, Inject, Injectable } from '@nestjs/common';
import { PoolClient } from 'pg';
import {
  GenealogyImportPayload, GenealogyImportPromotionResult, GenealogyImportPromotionStatus, GenealogyImportReport,
  GenealogyImportRollbackBlockers, GenealogyImportRollbackResult,
} from '@kashyap/contracts';
import { DatabaseService } from '../../database/database.service';
import { AuditOutboxRepository } from '../../database/repositories/audit-outbox.repository';
import { personNameKeyColumns } from '../../database/repositories/name-keys';
import { allowedFields, textField } from '../../common/validation/request-fields';
import { APP_CONFIG, AppConfig } from '../../platform/config/app-config';
import { GenealogyImportService } from './genealogy-import.service';
import { openImportContacts } from './import-contact-storage';
import {
  ROLLBACK_WINDOW_DAYS, StoredPromotionState, assertSeparatePeople, isPromotionAllowed, nextPromotionState, rollbackWindowOpen,
} from './import-promotion-state';

interface BatchRow { id: string; branch_id: string; source_hash: string; payload: unknown }
interface PromotionRow {
  batch_id: string; state: StoredPromotionState; reviewed_run_id: string; steward_id: string; steward_at: string;
  approver_id: string | null; approved_at: string | null; promoted_at: string | null; rollback_deadline: string | null; rolled_back_at: string | null;
}
interface RunRow { id: string; report: GenealogyImportReport }

const UNAVAILABLE = 'Import promotion is not available';
/** Payload sections that have no live home yet; the validator already blocks them, this is the second lock. */
const NOT_PROMOTABLE_SECTIONS = ['unions', 'privateContacts', 'residences', 'claims', 'branches', 'evidenceSources'] as const;

/**
 * GEN-14 / RG-03. Data Steward review (BRANCH_ADMIN of the batch branch, since no Data Steward role exists)
 * -> Super Admin approval by a different person -> one-transaction promotion -> 30-day per-batch rollback.
 * Audit payloads carry ids, hashes and counts only, never names, dates or contacts.
 */
@Injectable()
export class GenealogyImportPromotionService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditOutboxRepository,
    private readonly imports: GenealogyImportService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  private requireSwitch(): void {
    if (!this.config.importPromotion.enabled) throw new ForbiddenException(UNAVAILABLE);
  }

  private async evidence(tx: PoolClient, userId: string, batchId: string, action: string, data: Record<string, unknown>): Promise<void> {
    await this.audit.recordAuditIntent({ action, entityType: 'GENEALOGY_IMPORT', entityId: batchId, actorId: userId, newValue: data }, tx);
  }

  private async lockBatch(tx: PoolClient, id: string): Promise<BatchRow> {
    return (await this.imports.batch(tx, id)) as BatchRow;
  }

  private async hasRole(tx: PoolClient, userId: string, role: 'SUPER_ADMIN' | 'BRANCH_ADMIN', branchId: string | null): Promise<boolean> {
    const rows = (await tx.query(
      `SELECT u.id FROM user_accounts u JOIN user_roles r ON r.user_id=u.id AND r.role=$2 AND ($3::uuid IS NULL OR r.branch_id=$3)
       WHERE u.id=$1 AND u.is_active=TRUE AND u.is_phone_verified=TRUE AND u.is_suspended=FALSE AND u.deleted_at IS NULL FOR SHARE OF u,r`,
      [userId, role, branchId])).rows;
    return rows.length > 0;
  }

  private async requireSteward(tx: PoolClient, userId: string, branchId: string): Promise<void> {
    if (!(await this.hasRole(tx, userId, 'BRANCH_ADMIN', branchId))) throw new ForbiddenException('Data steward authority for this branch required');
  }

  private checkHash(body: { sourceHash?: unknown }, batch: BatchRow): void {
    if (body.sourceHash !== batch.source_hash) throw new ConflictException('Source changed; select and review its retained hash');
  }

  private async latestRun(tx: PoolClient, batchId: string): Promise<RunRow | undefined> {
    return (await tx.query<RunRow>('SELECT id,report FROM genealogy_import_runs WHERE batch_id=$1 ORDER BY sequence DESC LIMIT 1', [batchId])).rows[0];
  }

  private runIsCurrentAndPassed(run: RunRow | undefined, batch: BatchRow, reviewedRunId: string | null): boolean {
    return !!run && run.id === reviewedRunId && run.report.validationPassed === true && run.report.sourceHash === batch.source_hash;
  }

  private async promotionRow(tx: PoolClient, batchId: string): Promise<PromotionRow | undefined> {
    return (await tx.query<PromotionRow>('SELECT * FROM genealogy_import_promotions WHERE batch_id=$1 FOR UPDATE', [batchId])).rows[0];
  }

  private toStatus(batchId: string, row: PromotionRow | undefined, allowed: boolean): GenealogyImportPromotionStatus {
    return {
      batchId, state: row?.state ?? 'NOT_STARTED', promotionAllowed: allowed,
      reviewedRunId: row?.reviewed_run_id ?? null, stewardId: row?.steward_id ?? null, stewardAt: row?.steward_at ?? null,
      approverId: row?.approver_id ?? null, approvedAt: row?.approved_at ?? null, promotedAt: row?.promoted_at ?? null,
      rollbackDeadline: row?.rollback_deadline ?? null, rolledBackAt: row?.rolled_back_at ?? null,
    };
  }

  async status(userId: string, batchId: string): Promise<GenealogyImportPromotionStatus> {
    this.requireSwitch();
    return this.db.transaction(async tx => {
      const batch = await this.lockBatch(tx, batchId);
      if (!(await this.hasRole(tx, userId, 'SUPER_ADMIN', null)) && !(await this.hasRole(tx, userId, 'BRANCH_ADMIN', batch.branch_id))) {
        throw new ForbiddenException('Import promotion authority required');
      }
      const row = await this.promotionRow(tx, batchId);
      const allowed = isPromotionAllowed({
        state: row?.state ?? null, switchOn: this.config.importPromotion.enabled,
        reviewedRunIsCurrentAndPassed: this.runIsCurrentAndPassed(await this.latestRun(tx, batchId), batch, row?.reviewed_run_id ?? null),
      });
      return this.toStatus(batchId, row, allowed);
    });
  }

  async review(userId: string, batchId: string, body: unknown): Promise<GenealogyImportPromotionStatus> {
    this.requireSwitch();
    return this.db.transaction(async tx => {
      const batch = await this.lockBatch(tx, batchId);
      await this.requireSteward(tx, userId, batch.branch_id);
      allowedFields(body, ['sourceHash']);
      this.checkHash(body as { sourceHash?: unknown }, batch);
      const run = await this.latestRun(tx, batchId);
      if (!run || run.report.validationPassed !== true || run.report.sourceHash !== batch.source_hash) {
        throw new ConflictException('Batch validation is stale or failed; run a new dry run');
      }
      const current = await this.promotionRow(tx, batchId);
      nextPromotionState(current?.state ?? null, 'REVIEW');
      const saved = (await tx.query<PromotionRow>(
        `INSERT INTO genealogy_import_promotions(batch_id,state,reviewed_run_id,steward_id) VALUES($1,'STEWARD_REVIEWED',$2,$3)
         ON CONFLICT(batch_id) DO UPDATE SET state='STEWARD_REVIEWED',reviewed_run_id=$2,steward_id=$3,steward_at=clock_timestamp(),approver_id=NULL,approved_at=NULL
         RETURNING *`, [batchId, run.id, userId])).rows[0];
      await this.evidence(tx, userId, batchId, 'GENEALOGY_IMPORT_PROMOTION_REVIEWED', { runId: run.id, sourceHash: batch.source_hash });
      return this.toStatus(batchId, saved, false);
    });
  }

  async approve(userId: string, batchId: string, body: unknown): Promise<GenealogyImportPromotionStatus> {
    this.requireSwitch();
    return this.db.transaction(async tx => {
      await this.imports.authorize(userId, tx);
      const batch = await this.lockBatch(tx, batchId);
      allowedFields(body, ['sourceHash']);
      this.checkHash(body as { sourceHash?: unknown }, batch);
      const current = await this.promotionRow(tx, batchId);
      nextPromotionState(current?.state ?? null, 'APPROVE');
      if (!current) throw new ConflictException('Action is not available in the current promotion state');
      assertSeparatePeople(current.steward_id, userId);
      if (!this.runIsCurrentAndPassed(await this.latestRun(tx, batchId), batch, current.reviewed_run_id)) {
        throw new ConflictException('Batch validation is stale or failed; run a new dry run and review again');
      }
      const saved = (await tx.query<PromotionRow>(
        `UPDATE genealogy_import_promotions SET state='APPROVED',approver_id=$2,approved_at=clock_timestamp() WHERE batch_id=$1 RETURNING *`,
        [batchId, userId])).rows[0];
      await this.evidence(tx, userId, batchId, 'GENEALOGY_IMPORT_PROMOTION_APPROVED', { runId: current.reviewed_run_id, sourceHash: batch.source_hash });
      return this.toStatus(batchId, saved, true);
    });
  }

  /** One transaction: either the whole graph and its id mapping exist, or nothing does. */
  async promote(userId: string, batchId: string, body: unknown): Promise<GenealogyImportPromotionResult> {
    this.requireSwitch();
    return this.db.transaction(async tx => {
      await this.imports.authorize(userId, tx);
      const batch = await this.lockBatch(tx, batchId);
      allowedFields(body, ['sourceHash']);
      this.checkHash(body as { sourceHash?: unknown }, batch);
      const current = await this.promotionRow(tx, batchId);
      nextPromotionState(current?.state ?? null, 'PROMOTE');
      if (!current) throw new ConflictException('Action is not available in the current promotion state');
      if (!this.runIsCurrentAndPassed(await this.latestRun(tx, batchId), batch, current.reviewed_run_id)) {
        throw new ConflictException('Batch validation is stale or failed; run a new dry run and review again');
      }
      // Serialise with every other graph writer, then validate the snapshot this transaction will write into.
      await tx.query("SELECT pg_advisory_xact_lock(hashtext('kashyap_lineage_graph'))");
      const report = await this.imports.buildReport(tx, batchId, batch);
      if (!report.validationPassed) throw new ConflictException('Batch validation is stale or failed; run a new dry run and review again');
      const payload = openImportContacts(batch.payload as GenealogyImportPayload, batch.source_hash);
      for (const section of NOT_PROMOTABLE_SECTIONS) {
        const value = payload[section];
        if (Array.isArray(value) && value.length > 0) throw new ConflictException('Batch contains sections that cannot be promoted yet');
      }

      const personIds = new Map<string, string>();
      let createdPersons = 0, mappedTargets = 0, createdLinks = 0;
      for (const p of payload.persons) {
        if (p.targetPersonId) {
          // Explicit, already reconciled mapping. The existing person is never modified or merged.
          personIds.set(p.sourceId, p.targetPersonId.toLowerCase());
          await this.mapEntity(tx, batchId, 'PERSON', p.sourceId, p.targetPersonId.toLowerCase(), false);
          mappedTargets++;
          continue;
        }
        const birth = p.birth?.calendar === 'AD' && p.birth.precision === 'EXACT' ? p.birth.value : null;
        const death = p.death?.calendar === 'AD' && p.death.precision === 'EXACT' ? p.death.value : null;
        const id = (await tx.query<{ id: string }>(
          `INSERT INTO persons(branch_id,generation,gender,living_status,birth_date_ad,death_date_ad,
             phone_visibility,address_visibility,dob_visibility,profile_visibility,created_via,created_by,updated_by)
           VALUES($1,$2,$3,$4,$5,$6,'PRIVATE','PRIVATE','PRIVATE','PRIVATE','import',$7,$7) RETURNING id`,
          [payload.branchId, p.generation, p.gender, p.livingStatus, birth, death, userId])).rows[0].id;
        const names: Array<['ne' | 'en', string]> = [['ne', p.nameNepali]];
        if (p.nameEnglish) names.push(['en', p.nameEnglish]);
        for (const [language, full] of names) {
          const keys = personNameKeyColumns(full);
          // The source gives one full name; it is stored verbatim and never split into invented parts.
          await tx.query(
            `INSERT INTO person_names(person_id,language,first_name,last_name,full_name,is_primary,name_key,phonetic_key,name_key_version)
             VALUES($1,$2,$3,'',$3,TRUE,$4,$5,$6)`, [id, language, full, keys.nameKey, keys.phoneticKey, keys.version]);
        }
        personIds.set(p.sourceId, id);
        await this.mapEntity(tx, batchId, 'PERSON', p.sourceId, id, true);
        createdPersons++;
      }
      for (const link of payload.parentLinks) {
        const parent = personIds.get(link.parentSourceId), child = personIds.get(link.childSourceId);
        if (!parent || !child) throw new ConflictException('Batch validation is stale or failed; run a new dry run and review again');
        const created = (await tx.query<{ id: string }>(
          `INSERT INTO parent_links(parent_id,child_id,parent_type,confidence,trust,created_by) VALUES($1,$2,$3,'VERIFIED','import',$4)
           ON CONFLICT(parent_id,child_id) DO NOTHING RETURNING id`, [parent, child, link.type, userId])).rows[0];
        if (created) { await this.mapEntity(tx, batchId, 'PARENT_LINK', link.sourceId, created.id, true); createdLinks++; }
      }
      const done = (await tx.query<PromotionRow>(
        `UPDATE genealogy_import_promotions SET state='PROMOTED',promoted_by=$2,promoted_at=clock_timestamp(),
           rollback_deadline=clock_timestamp()+make_interval(days=>$3) WHERE batch_id=$1 RETURNING *`,
        [batchId, userId, ROLLBACK_WINDOW_DAYS])).rows[0];
      await this.evidence(tx, userId, batchId, 'GENEALOGY_IMPORT_PROMOTED',
        { sourceHash: batch.source_hash, createdPersons, mappedTargets, createdParentLinks: createdLinks });
      return { batchId, state: 'PROMOTED', createdPersons, mappedTargets, createdParentLinks: createdLinks, rollbackDeadline: String(done.rollback_deadline) };
    });
  }

  private async mapEntity(tx: PoolClient, batchId: string, kind: 'PERSON' | 'PARENT_LINK' | 'SPOUSE_LINK', sourceId: string, entityId: string, created: boolean): Promise<void> {
    await tx.query('INSERT INTO genealogy_import_entities(batch_id,kind,source_id,entity_id,created) VALUES($1,$2,$3,$4,$5)', [batchId, kind, sourceId, entityId, created]);
  }

  /** Counts (never names) of later, non-import data that still depends on the batch's people. */
  private async blockers(tx: PoolClient, personIds: string[], parentLinkIds: string[], spouseLinkIds: string[]): Promise<GenealogyImportRollbackBlockers> {
    const r = (await tx.query<Record<keyof GenealogyImportRollbackBlockers, string>>(
      `SELECT
        (SELECT count(*) FROM persons WHERE id=ANY($1::uuid[]) AND (is_claimed OR claimed_user_id IS NOT NULL)) AS "claimedPersons",
        (SELECT count(*) FROM profile_claims WHERE target_person_id=ANY($1::uuid[])) AS "profileClaims",
        (SELECT count(*) FROM person_link_invitations WHERE target_person_id=ANY($1::uuid[])) AS "linkInvitations",
        (SELECT count(*) FROM link_requests WHERE parent_person_id=ANY($1::uuid[]) OR child_person_id=ANY($1::uuid[]) OR created_person_id=ANY($1::uuid[])) AS "linkRequests",
        (SELECT count(*) FROM parent_links WHERE (parent_id=ANY($1::uuid[]) OR child_id=ANY($1::uuid[])) AND NOT (id=ANY($2::uuid[])))
        + (SELECT count(*) FROM spouse_links WHERE (person_id=ANY($1::uuid[]) OR spouse_id=ANY($1::uuid[])) AND NOT (id=ANY($3::uuid[]))) AS "laterEdges",
        (SELECT count(*) FROM event_invitations WHERE invited_person_id=ANY($1::uuid[]))
        + (SELECT count(*) FROM event_rsvp_history WHERE invited_person_id=ANY($1::uuid[]))
        + (SELECT count(DISTINCT e.id) FROM calendar_events e JOIN calendar_audience_previews cap ON cap.id=e.audience_preview_id
            WHERE e.lifecycle_state='ACTIVE' AND EXISTS (SELECT 1 FROM unnest($1::uuid[]) AS p(id)
              WHERE cap.basis->'nodes' @> jsonb_build_array(jsonb_build_object('id',p.id::text)))) AS "eventReferences",
        (SELECT count(*) FROM notification_follows WHERE person_id=ANY($1::uuid[])) AS "follows"`,
      [personIds, parentLinkIds, spouseLinkIds])).rows[0];
    return {
      claimedPersons: Number(r.claimedPersons), profileClaims: Number(r.profileClaims), linkInvitations: Number(r.linkInvitations),
      linkRequests: Number(r.linkRequests), laterEdges: Number(r.laterEdges), eventReferences: Number(r.eventReferences), follows: Number(r.follows),
    };
  }

  /**
   * Edges first (their deletes fire the E3-6 cascade: graph version, stale audiences, re-resolve jobs), then the
   * persons are archived, not deleted, so retained evidence keeps its target. Persons mapped from existing
   * targets are never touched.
   */
  async rollback(userId: string, batchId: string, body: unknown): Promise<GenealogyImportRollbackResult> {
    this.requireSwitch();
    return this.db.transaction(async tx => {
      await this.imports.authorize(userId, tx);
      const batch = await this.lockBatch(tx, batchId);
      allowedFields(body, ['sourceHash', 'reason']);
      const input = body as { sourceHash?: unknown; reason?: unknown };
      this.checkHash(input, batch);
      const reason = textField(input.reason, 'Rollback reason', 1000, 10);
      const current = await this.promotionRow(tx, batchId);
      nextPromotionState(current?.state ?? null, 'ROLLBACK');
      if (!current || !rollbackWindowOpen(current.rollback_deadline, new Date())) throw new ConflictException('The rollback window for this batch has closed');
      await tx.query("SELECT pg_advisory_xact_lock(hashtext('kashyap_lineage_graph'))");
      const ids = async (kind: string): Promise<string[]> =>
        (await tx.query<{ entity_id: string }>('SELECT entity_id FROM genealogy_import_entities WHERE batch_id=$1 AND kind=$2 AND created', [batchId, kind])).rows.map(x => x.entity_id);
      const [persons, parentLinks, spouseLinks] = [await ids('PERSON'), await ids('PARENT_LINK'), await ids('SPOUSE_LINK')];
      const blockers = await this.blockers(tx, persons, parentLinks, spouseLinks);
      if (Object.values(blockers).some(n => n > 0)) {
        throw new ConflictException({ statusCode: 409, error: 'Conflict', message: 'Later data depends on this batch; it cannot be rolled back', blockers });
      }
      const removedParent = (await tx.query('DELETE FROM parent_links WHERE id=ANY($1::uuid[])', [parentLinks])).rowCount ?? 0;
      const removedSpouse = (await tx.query('DELETE FROM spouse_links WHERE id=ANY($1::uuid[])', [spouseLinks])).rowCount ?? 0;
      const archived = (await tx.query(
        `UPDATE persons SET is_archived=TRUE,archive_reason='GENEALOGY_IMPORT_ROLLBACK',updated_at=clock_timestamp(),updated_by=$2
         WHERE id=ANY($1::uuid[]) AND created_via='import' AND is_archived=FALSE`, [persons, userId])).rowCount ?? 0;
      await tx.query(`UPDATE genealogy_import_promotions SET state='ROLLED_BACK',rolled_back_by=$2,rolled_back_at=clock_timestamp() WHERE batch_id=$1`, [batchId, userId]);
      await this.evidence(tx, userId, batchId, 'GENEALOGY_IMPORT_ROLLED_BACK',
        { sourceHash: batch.source_hash, reason, archivedPersons: archived, removedParentLinks: removedParent, removedSpouseLinks: removedSpouse });
      return { batchId, state: 'ROLLED_BACK', archivedPersons: archived, removedParentLinks: removedParent, removedSpouseLinks: removedSpouse };
    });
  }
}
