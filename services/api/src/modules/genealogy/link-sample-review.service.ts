import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { PoolClient } from 'pg';
import {
  DecideLinkSampleResponseDto,
  LinkRequestRelation,
  LinkRequestStatus,
  LinkReviewCandidateDto,
  LinkSampleDecision,
  LinkSampleDetailDto,
  LinkSampleEscalatedCountDto,
  LinkSamplePersonFactsDto,
  LinkSampleQueueItemDto,
  LinkSampleQueueListResponseDto,
  LinkSampleStatus,
  ParentType,
  Role,
} from '@kashyap/contracts';
import { allowedFields, textField, uuid } from '../../common/validation/request-fields';
import { DatabaseService } from '../../database/database.service';
import { AuditOutboxRepository } from '../../database/repositories/audit-outbox.repository';
import { GenealogyLinkRepository } from '../../database/repositories/genealogy-link.repository';
import { runsBackgroundJobs } from '../../platform/runtime/process-role';
import { AuthenticatedUser } from '../auth';
import { insertNeutralLinkInboxItems, LINK_CLOCK, LinkRequestRow } from './link.service';
import { KinshipReadPort } from './privacy/kinship-read';

const ESCALATION_POLL_INTERVAL_MS = 60_000;
const VALID_SAMPLE_STATUSES: ReadonlyArray<LinkSampleStatus> = ['pending', 'escalated', 'kept', 'reverted'];

interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[]; rowCount?: number | null }>;
}

export interface LinkSampleRow {
  id: string;
  link_request_id: string;
  branch_id: string | null;
  sample_rate: string | number;
  sample_reason: string;
  status: LinkSampleStatus;
  review_deadline_at: Date | string;
  escalated_at: Date | string | null;
  reviewed_by: string | null;
  reviewed_at: Date | string | null;
  decision_reason: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface LinkRequestWithRoleRow extends LinkRequestRow {
  granted_verified_role_id?: string | null;
}

interface PersonDetailFactRow {
  id: string;
  branch_id: string | null;
  generation: number;
  gender: string;
  living_status: string;
  birth_year_bs: number | null;
  birth_year_ad: number | null;
  birth_source: 'verified' | 'self_reported' | null;
  created_via: string | null;
  is_claimed: boolean;
  is_archived: boolean;
  display_name: string | null;
  name_source: 'verified' | 'self_reported' | null;
}

function toIsoOrNull(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return new Date(value).toISOString();
}

function mapSampleItem(row: LinkSampleRow): LinkSampleQueueItemDto {
  return {
    id: row.id,
    linkRequestId: row.link_request_id,
    branchId: row.branch_id,
    sampleRate: Number(row.sample_rate),
    sampleReason: row.sample_reason,
    status: row.status,
    reviewDeadlineAt: new Date(row.review_deadline_at).toISOString(),
    escalatedAt: toIsoOrNull(row.escalated_at),
    reviewedBy: row.reviewed_by,
    reviewedAt: toIsoOrNull(row.reviewed_at),
    decisionReason: row.decision_reason,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

function primaryReviewRole(actor: AuthenticatedUser): Role {
  if (actor.roles.includes(Role.SUPER_ADMIN)) return Role.SUPER_ADMIN;
  if (actor.roles.includes(Role.BRANCH_ADMIN)) return Role.BRANCH_ADMIN;
  if (actor.roles.includes(Role.BRANCH_VERIFIER)) return Role.BRANCH_VERIFIER;
  return actor.roles[0] ?? Role.REGISTERED_USER;
}

@Injectable()
export class LinkSampleReviewService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditOutboxRepository,
    private readonly linkRepo: GenealogyLinkRepository,
    private readonly kinship: KinshipReadPort,
    @Optional() @Inject(LINK_CLOCK) private readonly clock?: () => Date,
  ) {}

  private now(explicit?: Date): Date {
    return explicit ?? (this.clock ? this.clock() : new Date());
  }

  private async transaction<T>(run: (tx: PoolClient) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.db.transaction(async (tx) => {
          await tx.query("SET LOCAL lock_timeout = '5s'");
          return run(tx);
        });
      } catch (error: unknown) {
        const code = (error as { code?: string } | null)?.code;
        if ((code === '40P01' || code === '40001') && attempt < 1) continue;
        if (code === '40P01' || code === '40001' || code === '55P03') {
          throw new ServiceUnavailableException('Link sample review is busy; please retry');
        }
        throw error;
      }
    }
  }

  private reviewerBranchIds(actor: AuthenticatedUser): string[] {
    const assignments = actor.roleAssignments ?? [];
    const fromAssignments = assignments
      .filter((a) => (a.role === Role.BRANCH_VERIFIER || a.role === Role.BRANCH_ADMIN) && Boolean(a.branchId))
      .map((a) => a.branchId as string);
    if (fromAssignments.length > 0) {
      return Array.from(new Set(fromAssignments));
    }
    if (actor.roles.includes(Role.BRANCH_VERIFIER) || actor.roles.includes(Role.BRANCH_ADMIN)) {
      return Array.from(new Set((actor.branchIds ?? []).filter((b): b is string => Boolean(b))));
    }
    return [];
  }

  private assertSampleScope(actor: AuthenticatedUser, sample: LinkSampleRow): void {
    const isSuperAdmin = actor.roles.includes(Role.SUPER_ADMIN);
    if (sample.status === 'escalated') {
      if (!isSuperAdmin) {
        throw new ForbiddenException({
          statusCode: 403,
          code: 'ESCALATED_SAMPLE_SUPER_ADMIN_ONLY',
          errorCode: 'ESCALATED_SAMPLE_SUPER_ADMIN_ONLY',
          message: 'Escalated link samples require Super Admin review',
        });
      }
      return;
    }

    if (isSuperAdmin) return;

    const allowedBranches = this.reviewerBranchIds(actor);
    if (!sample.branch_id || !allowedBranches.includes(sample.branch_id)) {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'BRANCH_REVIEW_AUTHORITY_REQUIRED',
        errorCode: 'BRANCH_REVIEW_AUTHORITY_REQUIRED',
        message: 'Branch verifier or admin authority for the parent branch is required',
      });
    }
  }

  /**
   * 07 §2 Reviewer independence rule:
   * A reviewer who is either party, proposed/accepted the request, or is within verified kinship distance <= 1
   * of either party cannot view review details or decide the sample (403 with a neutral code).
   */
  private async assertReviewerIndependence(
    tx: Queryable,
    actor: AuthenticatedUser,
    linkReq: LinkRequestWithRoleRow,
    poolClient?: PoolClient,
  ): Promise<void> {
    const childAccountId = linkReq.child_account_id ?? linkReq.linked_child_account_id ?? null;
    if (
      actor.id === linkReq.parent_account_id ||
      actor.id === childAccountId ||
      actor.id === linkReq.proposer_account_id ||
      actor.id === linkReq.decided_by
    ) {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'REVIEWER_INDEPENDENCE_VIOLATION',
        errorCode: 'REVIEWER_INDEPENDENCE_VIOLATION',
        message: 'Reviewer independence rules prevent reviewing this link sample',
      });
    }

    const accountRes = await tx.query<{ person_id: string | null }>(
      'SELECT person_id FROM user_accounts WHERE id = $1',
      [actor.id],
    );
    const reviewerPersonId = accountRes.rows[0]?.person_id ?? null;
    if (!reviewerPersonId) {
      return;
    }

    const childPersonId = linkReq.created_person_id ?? linkReq.child_person_id;
    if (reviewerPersonId === linkReq.parent_person_id || (childPersonId && reviewerPersonId === childPersonId)) {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'REVIEWER_INDEPENDENCE_VIOLATION',
        errorCode: 'REVIEWER_INDEPENDENCE_VIOLATION',
        message: 'Reviewer independence rules prevent reviewing this link sample',
      });
    }

    const distParent = await this.kinship.distance(reviewerPersonId, linkReq.parent_person_id, 1, poolClient);
    if (distParent !== null && distParent <= 1) {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'REVIEWER_INDEPENDENCE_VIOLATION',
        errorCode: 'REVIEWER_INDEPENDENCE_VIOLATION',
        message: 'Reviewer independence rules prevent reviewing this link sample',
      });
    }

    if (childPersonId) {
      const distChild = await this.kinship.distance(reviewerPersonId, childPersonId, 1, poolClient);
      if (distChild !== null && distChild <= 1) {
        throw new ForbiddenException({
          statusCode: 403,
          code: 'REVIEWER_INDEPENDENCE_VIOLATION',
          errorCode: 'REVIEWER_INDEPENDENCE_VIOLATION',
          message: 'Reviewer independence rules prevent reviewing this link sample',
        });
      }
    }
  }

  async listSamples(
    actor: AuthenticatedUser,
    query: Record<string, unknown> = {},
  ): Promise<LinkSampleQueueListResponseDto> {
    allowedFields(query, ['status', 'branchId', 'limit']);

    const statusRaw = query.status === undefined ? 'pending' : query.status;
    if (typeof statusRaw !== 'string' || !VALID_SAMPLE_STATUSES.includes(statusRaw as LinkSampleStatus)) {
      throw new BadRequestException('status must be one of pending, escalated, kept, reverted');
    }
    const status = statusRaw as LinkSampleStatus;

    const isSuperAdmin = actor.roles.includes(Role.SUPER_ADMIN);
    if (status === 'escalated' && !isSuperAdmin) {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'ESCALATED_SAMPLE_SUPER_ADMIN_ONLY',
        errorCode: 'ESCALATED_SAMPLE_SUPER_ADMIN_ONLY',
        message: 'Super Admin authority is required to view escalated samples',
      });
    }

    const allowedBranches = isSuperAdmin ? null : this.reviewerBranchIds(actor);
    if (allowedBranches !== null && allowedBranches.length === 0) {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'BRANCH_REVIEW_AUTHORITY_REQUIRED',
        errorCode: 'BRANCH_REVIEW_AUTHORITY_REQUIRED',
        message: 'Branch verifier or admin authority is required',
      });
    }

    let branchFilter: string | null = null;
    if (query.branchId !== undefined) {
      branchFilter = uuid(query.branchId, 'Branch');
      if (allowedBranches !== null && !allowedBranches.includes(branchFilter)) {
        throw new ForbiddenException({
          statusCode: 403,
          code: 'BRANCH_REVIEW_AUTHORITY_REQUIRED',
          errorCode: 'BRANCH_REVIEW_AUTHORITY_REQUIRED',
          message: 'Requested branch is outside your review scope',
        });
      }
    }

    const limit = query.limit === undefined ? 50 : Number(query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new BadRequestException('limit must be an integer between 1 and 100');
    }

    const params: unknown[] = [status];
    const conditions = ['ls.status = $1'];

    if (branchFilter !== null) {
      params.push(branchFilter);
      conditions.push(`ls.branch_id = $${params.length}`);
    } else if (allowedBranches !== null) {
      params.push(allowedBranches);
      conditions.push(`ls.branch_id = ANY($${params.length}::uuid[])`);
    }

    params.push(limit);
    const res = await this.db.query<LinkSampleRow>(
      `SELECT ls.*
       FROM link_samples ls
       WHERE ${conditions.join(' AND ')}
       ORDER BY ls.review_deadline_at ASC, ls.created_at ASC, ls.id ASC
       LIMIT $${params.length}`,
      params,
    );

    return { items: res.rows.map(mapSampleItem) };
  }

  async getEscalatedCount(actor: AuthenticatedUser): Promise<LinkSampleEscalatedCountDto> {
    if (!actor.roles.includes(Role.SUPER_ADMIN)) {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'ESCALATED_SAMPLE_SUPER_ADMIN_ONLY',
        errorCode: 'ESCALATED_SAMPLE_SUPER_ADMIN_ONLY',
        message: 'Super Admin authority is required for escalated link sample counts',
      });
    }

    const res = await this.db.query<{ escalated_count: number; pending_count: number }>(
      `SELECT
         count(*) FILTER (WHERE status = 'escalated')::int AS escalated_count,
         count(*) FILTER (WHERE status = 'pending')::int AS pending_count
       FROM link_samples`,
    );
    const row = res.rows[0] ?? { escalated_count: 0, pending_count: 0 };
    return {
      count: row.escalated_count,
      escalatedCount: row.escalated_count,
      pendingCount: row.pending_count,
      generatedAt: this.now().toISOString(),
    };
  }

  private async loadPersonFacts(tx: Queryable, personId: string): Promise<LinkSamplePersonFactsDto> {
    const res = await tx.query<PersonDetailFactRow>(
      `SELECT p.id,
              p.branch_id,
              p.generation,
              p.gender,
              p.living_status,
              p.birth_year_bs,
              EXTRACT(YEAR FROM p.birth_date_ad)::int AS birth_year_ad,
              p.birth_source,
              p.created_via,
              p.is_claimed,
              p.is_archived,
              pn.full_name AS display_name,
              pn.source AS name_source
       FROM persons p
       LEFT JOIN LATERAL (
         SELECT full_name, source
         FROM person_names
         WHERE person_id = p.id
         ORDER BY is_primary DESC, created_at ASC
         LIMIT 1
       ) pn ON TRUE
       WHERE p.id = $1`,
      [personId],
    );
    const row = res.rows[0];
    if (!row) {
      return {
        personId,
        displayName: 'Unknown',
        branchId: null,
        generation: 1,
        gender: 'UNKNOWN',
        livingStatus: 'LIVING',
        birthYearBs: null,
        birthYearAd: null,
        birthSource: null,
        createdVia: null,
        nameSource: null,
        isClaimed: false,
        isArchived: false,
      };
    }
    return {
      personId: row.id,
      displayName: row.display_name ?? 'Unknown',
      branchId: row.branch_id,
      generation: row.generation,
      gender: row.gender,
      livingStatus: row.living_status,
      birthYearBs: row.birth_year_bs,
      birthYearAd: row.birth_year_ad,
      birthSource: row.birth_source,
      createdVia: row.created_via,
      nameSource: row.name_source,
      isClaimed: row.is_claimed,
      isArchived: row.is_archived,
    };
  }

  async getSampleDetail(actor: AuthenticatedUser, sampleIdRaw: string): Promise<LinkSampleDetailDto> {
    const sampleId = uuid(sampleIdRaw, 'Link sample');

    return this.db.transaction(async (tx) => {
      const sampleRow = (
        await tx.query<LinkSampleRow>('SELECT * FROM link_samples WHERE id = $1', [sampleId])
      ).rows[0];
      if (!sampleRow) {
        throw new NotFoundException({
          statusCode: 404,
          code: 'LINK_SAMPLE_NOT_FOUND',
          errorCode: 'LINK_SAMPLE_NOT_FOUND',
          message: 'Link sample not found',
        });
      }

      this.assertSampleScope(actor, sampleRow);

      const linkReq = (
        await tx.query<LinkRequestWithRoleRow>(
          `SELECT lr.*, cp.claimed_user_id AS linked_child_account_id
           FROM link_requests lr
           LEFT JOIN persons cp ON cp.id = lr.child_person_id
           WHERE lr.id = $1`,
          [sampleRow.link_request_id],
        )
      ).rows[0];
      if (!linkReq) {
        throw new NotFoundException({
          statusCode: 404,
          code: 'LINK_REQUEST_NOT_FOUND',
          errorCode: 'LINK_REQUEST_NOT_FOUND',
          message: 'Associated link request not found',
        });
      }

      await this.assertReviewerIndependence(tx, actor, linkReq, tx);

      const childPersonId = linkReq.created_person_id ?? linkReq.child_person_id;
      if (!childPersonId) {
        throw new NotFoundException('Committed child person record is unavailable');
      }

      const [parentFacts, childFacts] = await Promise.all([
        this.loadPersonFacts(tx, linkReq.parent_person_id),
        this.loadPersonFacts(tx, childPersonId),
      ]);

      const edgeRes = await tx.query<{
        id: string;
        parent_id: string;
        child_id: string;
        parent_type: ParentType;
        confidence: string;
        trust: string;
        created_at: Date | string;
      }>(
        `SELECT id, parent_id, child_id, parent_type, confidence, trust, created_at
         FROM parent_links
         WHERE ($1::uuid IS NOT NULL AND id = $1) OR (parent_id = $2 AND child_id = $3)
         LIMIT 1`,
        [linkReq.committed_edge_id, linkReq.parent_person_id, childPersonId],
      );
      const edgeRow = edgeRes.rows[0] ?? null;

      let claimVia: string | null = null;
      if (linkReq.created_person_id) {
        const claimRes = await tx.query<{ via: string }>(
          `SELECT via
           FROM profile_claims
           WHERE target_person_id = $1
           ORDER BY created_at DESC
           LIMIT 1`,
          [linkReq.created_person_id],
        );
        claimVia = claimRes.rows[0]?.via ?? null;
      }

      // Merge stored report-threshold candidates on link_requests with any open duplicate_candidates rows.
      const storedCandidates = Array.isArray(linkReq.review_candidates)
        ? (linkReq.review_candidates as Array<{ personId: string; score: number; signals?: Record<string, unknown> }>)
        : [];
      const candidateMap = new Map<string, { score: number; signals: Record<string, unknown> }>();
      for (const entry of storedCandidates) {
        if (entry?.personId) {
          candidateMap.set(entry.personId, { score: Number(entry.score), signals: entry.signals ?? {} });
        }
      }

      const dupRows = (
        await tx.query<{
          other_id: string;
          confidence_score: string | number;
          detection_signals: Record<string, unknown> | null;
        }>(
          `SELECT CASE WHEN dc.person_a_id = $1 THEN dc.person_b_id ELSE dc.person_a_id END AS other_id,
                  dc.confidence_score,
                  dc.detection_signals
           FROM duplicate_candidates dc
           JOIN persons op ON op.id = CASE WHEN dc.person_a_id = $1 THEN dc.person_b_id ELSE dc.person_a_id END
           WHERE (dc.person_a_id = $1 OR dc.person_b_id = $1)
             AND dc.status IN ('DETECTED', 'UNDER_REVIEW')
             AND op.is_archived = FALSE`,
          [childPersonId],
        )
      ).rows;
      for (const dup of dupRows) {
        if (!candidateMap.has(dup.other_id)) {
          candidateMap.set(dup.other_id, {
            score: Number(dup.confidence_score),
            signals: dup.detection_signals ?? {},
          });
        }
      }

      const candidateIds = Array.from(candidateMap.keys());
      const duplicateCandidates: LinkReviewCandidateDto[] = [];
      if (candidateIds.length > 0) {
        const personMetaRows = (
          await tx.query<{
            id: string;
            birth_year_bs: number | null;
            birth_year_ad: number | null;
            display_name: string | null;
          }>(
            `SELECT p.id, p.birth_year_bs, EXTRACT(YEAR FROM p.birth_date_ad)::int AS birth_year_ad,
                    (SELECT full_name FROM person_names pn WHERE pn.person_id = p.id ORDER BY pn.is_primary DESC, pn.created_at ASC LIMIT 1) AS display_name
             FROM persons p
             WHERE p.id = ANY($1::uuid[])
               AND p.is_archived = FALSE`,
            [candidateIds],
          )
        ).rows;
        const metaById = new Map(personMetaRows.map((p) => [p.id, p]));
        for (const [candidatePersonId, meta] of candidateMap.entries()) {
          const personMeta = metaById.get(candidatePersonId);
          if (!personMeta) continue;
          duplicateCandidates.push({
            personId: candidatePersonId,
            displayName: personMeta.display_name ?? 'Unknown',
            ...(personMeta.birth_year_bs !== null ? { birthYearBs: personMeta.birth_year_bs } : {}),
            ...(personMeta.birth_year_ad !== null ? { birthYearAd: personMeta.birth_year_ad } : {}),
            score: meta.score,
            signals: meta.signals,
          });
        }
        duplicateCandidates.sort((a, b) => b.score - a.score || a.personId.localeCompare(b.personId));
      }

      return {
        ...mapSampleItem(sampleRow),
        proposerRelation: linkReq.proposer_relation as LinkRequestRelation,
        parentRole: linkReq.parent_role as ParentType,
        parentAcceptedAt: toIsoOrNull(linkReq.parent_accepted_at),
        childAcceptedAt: toIsoOrNull(linkReq.child_accepted_at),
        committedEdgeId: linkReq.committed_edge_id,
        createdPersonId: linkReq.created_person_id,
        reviewReason: linkReq.review_reason,
        edge: edgeRow
          ? {
              id: edgeRow.id,
              parentId: edgeRow.parent_id,
              childId: edgeRow.child_id,
              parentType: edgeRow.parent_type,
              confidence: edgeRow.confidence,
              trust: edgeRow.trust,
              createdAt: new Date(edgeRow.created_at).toISOString(),
            }
          : null,
        parent: parentFacts,
        child: childFacts,
        selfReportedMarkers: {
          isNewcomerCommit: linkReq.created_person_id !== null,
          personCreatedVia: childFacts.createdVia,
          birthSource: childFacts.birthSource,
          nameSource: childFacts.nameSource,
          claimVia,
          edgeTrust: edgeRow?.trust ?? 'mutual_consent',
        },
        duplicateCandidates,
      };
    });
  }

  async decideSample(
    actor: AuthenticatedUser,
    sampleIdRaw: string,
    rawBody: unknown,
    nowOverride?: Date,
  ): Promise<DecideLinkSampleResponseDto> {
    const sampleId = uuid(sampleIdRaw, 'Link sample');
    allowedFields(rawBody, ['decision', 'reason']);
    const body = rawBody as { decision?: unknown; reason?: unknown };
    if (body.decision !== 'keep' && body.decision !== 'approve' && body.decision !== 'revert') {
      throw new BadRequestException({
        statusCode: 400,
        code: 'INVALID_LINK_SAMPLE_DECISION',
        errorCode: 'INVALID_LINK_SAMPLE_DECISION',
        message: 'decision must be keep, approve, or revert',
      });
    }
    const decision: LinkSampleDecision = body.decision;
    const reason =
      body.reason === undefined || body.reason === null
        ? null
        : textField(body.reason, 'Review reason', 1000, 1);

    const now = this.now(nowOverride);

    return this.transaction(async (tx) => {
      // Lock order: link_samples -> link_requests -> persons (sorted) -> child account.
      const sampleRow = (
        await tx.query<LinkSampleRow>('SELECT * FROM link_samples ls WHERE ls.id = $1 FOR UPDATE OF ls', [sampleId])
      ).rows[0];
      if (!sampleRow) {
        throw new NotFoundException({
          statusCode: 404,
          code: 'LINK_SAMPLE_NOT_FOUND',
          errorCode: 'LINK_SAMPLE_NOT_FOUND',
          message: 'Link sample not found',
        });
      }

      this.assertSampleScope(actor, sampleRow);

      const linkReq = (
        await tx.query<LinkRequestWithRoleRow>(
          `SELECT lr.*, cp.claimed_user_id AS linked_child_account_id
           FROM link_requests lr
           LEFT JOIN persons cp ON cp.id = lr.child_person_id
           WHERE lr.id = $1
           FOR UPDATE OF lr`,
          [sampleRow.link_request_id],
        )
      ).rows[0];
      if (!linkReq) {
        throw new NotFoundException({
          statusCode: 404,
          code: 'LINK_REQUEST_NOT_FOUND',
          errorCode: 'LINK_REQUEST_NOT_FOUND',
          message: 'Associated link request not found',
        });
      }

      await this.assertReviewerIndependence(tx, actor, linkReq, tx);

      if (sampleRow.status !== 'pending' && sampleRow.status !== 'escalated') {
        throw new ConflictException({
          statusCode: 409,
          code: 'INVALID_LINK_SAMPLE_STATE',
          errorCode: 'INVALID_LINK_SAMPLE_STATE',
          message: `Cannot decide link sample in status ${sampleRow.status}`,
        });
      }

      if (decision === 'keep' || decision === 'approve') {
        const updatedSample = (
          await tx.query<LinkSampleRow>(
            `UPDATE link_samples
             SET status = 'kept',
                 reviewed_by = $2,
                 reviewed_at = $3,
                 decision_reason = $4,
                 updated_at = $3
             WHERE id = $1
             RETURNING *`,
            [sampleRow.id, actor.id, now.toISOString(), reason],
          )
        ).rows[0];

        await this.audit.recordAuditIntent(
          {
            action: 'LINK_SAMPLE_KEPT',
            entityType: 'LINK_SAMPLE',
            entityId: sampleRow.id,
            actorId: actor.id,
            actorRole: primaryReviewRole(actor),
            oldValue: { status: sampleRow.status },
            newValue: {
              status: 'kept',
              linkRequestId: linkReq.id,
              ...(reason ? { reason } : {}),
            },
          },
          tx,
        );

        return {
          sample: mapSampleItem(updatedSample),
          linkRequestStatus: linkReq.status as LinkRequestStatus,
          edgeArchived: false,
          personArchived: false,
          claimRevoked: false,
          verifiedRoleRemoved: false,
        };
      }

      // Revert path (AC-REV-1, G-02), one atomic transaction.
      if (linkReq.status !== 'committed') {
        throw new ConflictException({
          statusCode: 409,
          code: 'INVALID_LINK_REQUEST_STATE',
          errorCode: 'INVALID_LINK_REQUEST_STATE',
          message: `Cannot revert link request in status ${linkReq.status}`,
        });
      }

      const isNewcomerCommit = linkReq.created_person_id !== null;
      const childPersonId = linkReq.created_person_id ?? linkReq.child_person_id;
      if (!childPersonId) {
        throw new ConflictException({
          statusCode: 409,
          code: 'INVALID_LINK_REQUEST_STATE',
          errorCode: 'INVALID_LINK_REQUEST_STATE',
          message: 'Committed link request is missing child Person reference',
        });
      }

      const personIdsToLock = [linkReq.parent_person_id, childPersonId].sort();
      for (const pid of personIdsToLock) {
        await tx.query('SELECT id FROM persons WHERE id = $1 FOR UPDATE', [pid]);
      }

      const childAccountId = linkReq.child_account_id ?? linkReq.linked_child_account_id ?? null;
      if (isNewcomerCommit && childAccountId) {
        await tx.query('SELECT id FROM user_accounts WHERE id = $1 FOR UPDATE', [childAccountId]);
      }

      // Archive the parent_links edge via removeParentLink (acquires graph lock and fires E3-6 delete cascade trigger).
      const edgeRemoved = await this.linkRepo.removeParentLink(linkReq.parent_person_id, childPersonId, tx);

      let personArchived = false;
      let claimRevoked = false;
      let verifiedRoleRemoved = false;

      if (isNewcomerCommit) {
        const claimRes = await tx.query<{ id: string }>(
          `UPDATE profile_claims
           SET status = 'REVOKED',
               reviewed_by = $2,
               reviewed_at = $3,
               review_notes = COALESCE($4, review_notes),
               version = version + 1,
               updated_at = $3
           WHERE target_person_id = $1
             AND via = 'mutual_consent'
             AND status = 'APPROVED'
           RETURNING id`,
          [childPersonId, actor.id, now.toISOString(), reason],
        );
        claimRevoked = claimRes.rows.length > 0;

        // Archive Person with reason link_reverted (also fires E3-6 trg_persons_archive_cascade).
        const personArchiveRes = await tx.query<{ id: string }>(
          `UPDATE persons
           SET is_archived = TRUE,
               archive_reason = 'link_reverted',
               is_claimed = FALSE,
               claimed_user_id = NULL,
               updated_by = $2,
               version = version + 1,
               updated_at = $3
           WHERE id = $1
             AND is_archived = FALSE
           RETURNING id`,
          [childPersonId, actor.id, now.toISOString()],
        );
        personArchived = personArchiveRes.rows.length > 0;

        if (childAccountId) {
          // Return account to unlinked (person_id NULL) while keeping unlinked_profile intact.
          await tx.query(
            `UPDATE user_accounts
             SET person_id = NULL,
                 updated_at = $2
             WHERE id = $1
               AND person_id = $3`,
            [childAccountId, now.toISOString(), childPersonId],
          );

          // Remove VERIFIED_MEMBER role granted by this commit unless held from another source.
          const otherSourceRes = await tx.query<{ has_other_claim: boolean; has_other_link: boolean }>(
            `SELECT
               EXISTS(
                 SELECT 1 FROM profile_claims
                 WHERE claimant_user_id = $1 AND status = 'APPROVED'
               ) AS has_other_claim,
               EXISTS(
                 SELECT 1 FROM link_requests
                 WHERE id <> $2
                   AND status = 'committed'
                   AND (parent_account_id = $1 OR child_account_id = $1)
               ) AS has_other_link`,
            [childAccountId, linkReq.id],
          );
          const otherSource = otherSourceRes.rows[0];
          if (!otherSource?.has_other_claim && !otherSource?.has_other_link) {
            if (linkReq.granted_verified_role_id) {
              const delRes = await tx.query(
                `DELETE FROM user_roles
                 WHERE id = $1 AND user_id = $2 AND role = 'VERIFIED_MEMBER'`,
                [linkReq.granted_verified_role_id, childAccountId],
              );
              verifiedRoleRemoved = (delRes.rowCount ?? 0) > 0;
            } else {
              const delRes = await tx.query(
                `DELETE FROM user_roles
                 WHERE user_id = $1
                   AND role = 'VERIFIED_MEMBER'
                   AND branch_id IS NOT DISTINCT FROM $2
                   AND granted_by = $3`,
                [childAccountId, sampleRow.branch_id, linkReq.parent_account_id],
              );
              verifiedRoleRemoved = (delRes.rowCount ?? 0) > 0;
            }
          }
        }
      }

      await tx.query(
        `UPDATE link_requests
         SET status = 'reverted',
             committed_edge_id = NULL,
             decided_by = $2,
             decided_at = $3,
             updated_at = $3
         WHERE id = $1`,
        [linkReq.id, actor.id, now.toISOString()],
      );

      const updatedSample = (
        await tx.query<LinkSampleRow>(
          `UPDATE link_samples
           SET status = 'reverted',
               reviewed_by = $2,
               reviewed_at = $3,
               decision_reason = $4,
               updated_at = $3
           WHERE id = $1
           RETURNING *`,
          [sampleRow.id, actor.id, now.toISOString(), reason],
        )
      ).rows[0];

      const outbox = await this.audit.recordAuditIntent(
        {
          action: 'LINK_REQUEST_REVERTED',
          entityType: 'LINK_REQUEST',
          entityId: linkReq.id,
          actorId: actor.id,
          actorRole: primaryReviewRole(actor),
          oldValue: {
            linkRequestStatus: linkReq.status,
            sampleStatus: sampleRow.status,
          },
          newValue: {
            linkRequestStatus: 'reverted',
            sampleStatus: 'reverted',
            sampleId: sampleRow.id,
            path: isNewcomerCommit ? 'newcomer' : 'linked_pair',
            parentPersonId: linkReq.parent_person_id,
            childPersonId,
            edgeArchived: edgeRemoved,
            ...(isNewcomerCommit
              ? {
                  archivedPersonId: childPersonId,
                  archiveReason: 'link_reverted',
                  claimRevoked,
                  verifiedRoleRemoved,
                }
              : {}),
            ...(reason ? { reason } : {}),
          },
        },
        tx,
      );

      await insertNeutralLinkInboxItems(tx, outbox.id, 'LINK_REQUEST_REVERTED', [
        linkReq.parent_account_id,
        childAccountId ?? '',
      ]);

      return {
        sample: mapSampleItem(updatedSample),
        linkRequestStatus: 'reverted',
        edgeArchived: edgeRemoved,
        personArchived,
        claimRevoked,
        verifiedRoleRemoved,
      };
    });
  }
}

@Injectable()
export class LinkSampleEscalationPollerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(LinkSampleEscalationPollerService.name);
  private timer?: NodeJS.Timeout;
  private work?: Promise<number>;
  private stopped = false;

  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditOutboxRepository,
    @Optional() @Inject(LINK_CLOCK) private readonly clock?: () => Date,
  ) {}

  onModuleInit(): void {
    if (process.env.NODE_ENV !== 'test' && runsBackgroundJobs()) {
      this.timer = setInterval(() => {
        if (!this.work && !this.stopped) {
          this.work = this.escalateOverdueSamples()
            .catch(() => {
              this.logger.warn('Link sample escalation cycle failed; overdue samples remain guarded');
              return 0;
            })
            .finally(() => {
              this.work = undefined;
            });
        }
      }, ESCALATION_POLL_INTERVAL_MS);
      this.timer.unref();
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    await this.work;
  }

  /**
   * Worker-only deadline escalation poller (AC-GEN-06-9):
   * Escalates overdue pending samples to the Super Admin queue exactly once (idempotent, SKIP LOCKED)
   * and writes an audit event. Never modifies or auto-approves/auto-reverts the committed edge.
   */
  async escalateOverdueSamples(nowOverride?: Date): Promise<number> {
    const now = nowOverride ?? (this.clock ? this.clock() : new Date());
    let totalEscalated = 0;

    for (let batch = 0; batch < 20; batch++) {
      const escalatedInBatch = await this.db.transaction(async (tx) => {
        const due = await tx.query<LinkSampleRow>(
          `SELECT ls.*
           FROM link_samples ls
           WHERE ls.status = 'pending'
             AND ls.review_deadline_at <= $1::timestamptz
           ORDER BY ls.review_deadline_at ASC, ls.id ASC
           LIMIT 50
           FOR UPDATE OF ls SKIP LOCKED`,
          [now.toISOString()],
        );
        if (due.rows.length === 0) return 0;

        let count = 0;
        for (const row of due.rows) {
          const updatedRes = await tx.query<LinkSampleRow>(
            `UPDATE link_samples
             SET status = 'escalated',
                 escalated_at = $2::timestamptz,
                 updated_at = $2::timestamptz
             WHERE id = $1
               AND status = 'pending'
             RETURNING *`,
            [row.id, now.toISOString()],
          );
          if (updatedRes.rows.length === 0) continue;
          count++;

          await this.audit.recordAuditIntent(
            {
              action: 'LINK_SAMPLE_ESCALATED',
              entityType: 'LINK_SAMPLE',
              entityId: row.id,
              actorId: null,
              actorRole: 'SYSTEM',
              oldValue: {
                status: 'pending',
                branchId: row.branch_id,
                linkRequestId: row.link_request_id,
              },
              newValue: {
                status: 'escalated',
                escalatedAt: now.toISOString(),
                reviewDeadlineAt: new Date(row.review_deadline_at).toISOString(),
                branchId: row.branch_id,
                linkRequestId: row.link_request_id,
              },
            },
            tx,
          );
        }

        return count;
      });

      totalEscalated += escalatedInBatch;
      if (escalatedInBatch < 50) break;
    }

    return totalEscalated;
  }
}
