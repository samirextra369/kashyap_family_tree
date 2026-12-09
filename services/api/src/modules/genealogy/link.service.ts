import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { createHash } from 'crypto';
import type { PoolClient } from 'pg';
import {
  AnalyticsEventName,
  ErrorCode,
  LinkRequestDto,
  LinkRequestListResponseDto,
  LinkRequestRelation,
  LinkRequestStatus,
  ParentType,
  PrivacyVisibility,
  Role,
} from '@kashyap/contracts';
import { scoreMatch } from '../../common/matching/name-matcher';
import { allowedFields, uuid } from '../../common/validation/request-fields';
import { DatabaseService } from '../../database/database.service';
import { AuditOutboxRepository } from '../../database/repositories/audit-outbox.repository';
import { GenealogyLinkRepository } from '../../database/repositories/genealogy-link.repository';
import { UserRepository } from '../../database/repositories/user.repository';
import { runsBackgroundJobs } from '../../platform/runtime/process-role';
import { AnalyticsService } from '../analytics';
import { ApplicationSettingsService } from '../application-settings';
import { AuthenticatedUser } from '../auth';
import { MinorPolicyService, minorNotAllowed } from '../profile';
import { FAMILY_SUGGESTIONS_MAX_DISTANCE, nptDayWindow } from './family-suggestions.service';
import {
  evaluateMutualConsentInvariants,
  ExistingVerifiedParent,
  extractAccountAdDob,
} from './link-eligibility';
import { KinshipReadPort } from './privacy/kinship-read';
import { PrivacyEngineService, ViewerContext } from './privacy/privacy-engine.service';

export const LINK_CLOCK = 'LINK_CLOCK';
export const LINK_REQUEST_OPEN_LIMIT = 10;
export const LINK_REQUEST_DAILY_LIMIT = 20;
export const LINK_REQUEST_EXPIRY_DAYS = 14;
const ACTIVE_CLAIM_STATUSES = [
  'PENDING_TIER1',
  'PENDING_TIER2',
  'CORRECTION_REQUESTED',
  'RESUBMITTED',
  'ESCALATED',
  'DISPUTED',
];
const OPEN_CHANGE_REQUEST_STATUSES = ['SUBMITTED', 'PENDING', 'CORRECTION_REQUESTED', 'RESUBMITTED', 'ESCALATED'];
const OPEN_CHANGE_REQUEST_TYPES = [
  'ADD_PARENT_LINK',
  'ADD_PARENT',
  'ADD_CHILD',
  'REMOVE_PARENT_LINK',
  'MERGE_PERSON',
];
const EXPIRY_POLL_INTERVAL_MS = 60_000;

export class LinkRequestRateLimitException extends HttpException {
  constructor(readonly retryAfterSeconds: number, message: string) {
    super(
      {
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        code: ErrorCode.RATE_LIMIT_EXCEEDED,
        errorCode: ErrorCode.RATE_LIMIT_EXCEEDED,
        message,
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}

export interface LinkRequestRow {
  id: string;
  kind: 'parent_child';
  parent_person_id: string;
  parent_account_id: string;
  child_person_id: string | null;
  child_account_id: string | null;
  proposer_account_id: string;
  proposer_relation: LinkRequestRelation;
  parent_role: ParentType;
  parent_accepted_at: Date | string | null;
  child_accepted_at: Date | string | null;
  status: LinkRequestStatus;
  expires_at: Date | string;
  committed_edge_id: string | null;
  created_person_id: string | null;
  match_score: string | number | null;
  review_reason: string | null;
  review_candidate_ids: string[] | null;
  review_candidates: unknown;
  decided_by: string | null;
  decided_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
  linked_child_account_id?: string | null;
}

export interface AccountEligibilityRow {
  id: string;
  person_id: string | null;
  is_phone_verified: boolean;
  has_verified_email: boolean;
  is_active: boolean;
  is_suspended: boolean;
  deleted_at: Date | null;
  unlinked_profile: unknown;
  min_age_attested_at?: Date | null;
  created_at?: Date | null;
}

export interface PersonRow {
  id: string;
  branch_id: string | null;
  generation: number;
  gender: string;
  living_status: string;
  birth_year_bs: number | null;
  birth_date_ad_text: string | null;
  profile_visibility: PrivacyVisibility;
  is_archived: boolean;
  is_claimed: boolean;
  claimed_user_id: string | null;
}

interface RoleRow {
  role: Role;
  branch_id: string | null;
}

interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[]; rowCount?: number | null }>;
}

function hashPayload(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return new Date(value).toISOString();
}

export function neutralLinkInboxMessage(action: string): string {
  switch (action) {
    case 'LINK_REQUEST_PROPOSED':
      return 'एक नातेदारले तपाईंसँग वंशवृक्षमा जोडिन अनुरोध पठाएका छन्। (A relative asked to link with you)';
    case 'LINK_REQUEST_ACCEPTED':
      return 'तपाईंको पारिवारिक सम्बन्ध अनुरोधमा स्वीकृति प्राप्त भएको छ। (A family link request was accepted by the other party)';
    case 'LINK_REQUEST_COMMITTED':
      return 'पारिवारिक सम्बन्ध अनुरोध पूरा भएको छ। (A family link request was completed)';
    case 'LINK_REQUEST_NEEDS_REVIEW':
      return 'पारिवारिक सम्बन्ध अनुरोध प्रमाणिकरण समीक्षाको लागि पठाइएको छ। (A family link request was sent for verifier review)';
    case 'LINK_REQUEST_DECLINED':
      return 'पारिवारिक सम्बन्ध अनुरोध अस्वीकार गरिएको छ। (A family link request was declined)';
    case 'LINK_REQUEST_WITHDRAWN':
      return 'पारिवारिक सम्बन्ध अनुरोध फिर्ता लिइएको छ। (A family link request was withdrawn)';
    case 'LINK_REQUEST_EXPIRED':
      return '१४ दिन पूरा भएकाले पारिवारिक सम्बन्ध अनुरोधको म्याद सकिएको छ। (A family link request expired after 14 days)';
    default:
      return 'पारिवारिक सम्बन्ध अनुरोधमा अपडेट छ। (A family link request has an update)';
  }
}

export async function insertNeutralLinkInboxItems(
  tx: Queryable,
  outboxId: string,
  action: string,
  recipientUserIds: ReadonlyArray<string>,
): Promise<void> {
  const uniqueIds = Array.from(new Set(recipientUserIds.filter((id) => typeof id === 'string' && id.length > 0)));
  if (uniqueIds.length === 0) return;
  const message = neutralLinkInboxMessage(action);
  for (const recipientId of uniqueIds) {
    await tx.query(
      `INSERT INTO notification_inbox (
         outbox_id, recipient_user_id, category, action, message, destination, chat_message_id
       )
       SELECT $1, u.id, 'WORKFLOW', $3, $4, '/link-requests', NULL
       FROM user_accounts u
       LEFT JOIN notification_preferences np ON np.user_id = u.id
       WHERE u.id = $2
         AND u.is_active = TRUE
         AND u.is_suspended = FALSE
         AND u.deleted_at IS NULL
         AND COALESCE(np.in_app_enabled, TRUE) = TRUE
         AND COALESCE(np.workflow_enabled, TRUE) = TRUE
       ON CONFLICT (outbox_id, recipient_user_id) DO NOTHING`,
      [outboxId, recipientId, action, message],
    );
  }
}

@Injectable()
export class LinkService {
  private readonly logger = new Logger(LinkService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditOutboxRepository,
    private readonly linkRepo: GenealogyLinkRepository,
    private readonly users: UserRepository,
    private readonly kinship: KinshipReadPort,
    private readonly privacyEngine: PrivacyEngineService,
    private readonly minorPolicy: MinorPolicyService,
    private readonly settings: ApplicationSettingsService,
    @Optional() private readonly analytics?: AnalyticsService,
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
          throw new ServiceUnavailableException('Linking operation is busy; please retry the same request');
        }
        throw error;
      }
    }
  }

  private mapDto(row: LinkRequestRow, viewerAccountId: string): LinkRequestDto {
    const viewerSide: 'parent' | 'child' = row.parent_account_id === viewerAccountId ? 'parent' : 'child';
    return {
      id: row.id,
      kind: 'parent_child',
      parentPersonId: row.parent_person_id,
      childPersonId: row.child_person_id,
      childAccountId: row.child_account_id,
      proposerAccountId: row.proposer_account_id,
      proposerRelation: row.proposer_relation,
      parentRole: row.parent_role,
      viewerSide,
      status: row.status,
      parentAcceptedAt: toIso(row.parent_accepted_at),
      childAcceptedAt: toIso(row.child_accepted_at),
      expiresAt: new Date(row.expires_at).toISOString(),
      committedEdgeId: row.committed_edge_id,
      createdPersonId: row.created_person_id,
      reviewReason: row.review_reason,
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
    };
  }

  private async loadAccount(tx: Queryable, accountId: string, forUpdate = false): Promise<AccountEligibilityRow | null> {
    const lock = forUpdate ? ' FOR UPDATE OF u' : '';
    const res = await tx.query<AccountEligibilityRow>(
      `SELECT u.id, u.person_id, u.is_phone_verified, u.is_active, u.is_suspended, u.deleted_at,
              u.unlinked_profile, u.min_age_attested_at, u.created_at,
              EXISTS(SELECT 1 FROM account_email_identities e WHERE e.user_id = u.id AND e.verified_at IS NOT NULL) AS has_verified_email
       FROM user_accounts u
       WHERE u.id = $1${lock}`,
      [accountId],
    );
    return res.rows[0] ?? null;
  }

  private async loadPerson(tx: Queryable, personId: string, forUpdate = false): Promise<PersonRow | null> {
    const lock = forUpdate ? ' FOR UPDATE' : '';
    const res = await tx.query<PersonRow>(
      `SELECT id, branch_id, generation, gender, living_status, birth_year_bs,
              TO_CHAR(birth_date_ad, 'YYYY-MM-DD') AS birth_date_ad_text,
              profile_visibility, is_archived, is_claimed, claimed_user_id
       FROM persons
       WHERE id = $1${lock}`,
      [personId],
    );
    return res.rows[0] ?? null;
  }

  private async assertAccountEligibleForSide(
    tx: Queryable,
    account: AccountEligibilityRow | null,
    person: PersonRow | null,
    side: 'caller' | 'counterpart',
  ): Promise<string> {
    if (!account || !account.is_active || account.is_suspended || account.deleted_at) {
      if (side === 'caller') {
        throw new ForbiddenException({
          statusCode: 403,
          code: 'ACCOUNT_INACTIVE',
          errorCode: 'ACCOUNT_INACTIVE',
          message: 'Active account required',
        });
      }
      throw new UnprocessableEntityException({
        statusCode: 422,
        code: 'COUNTERPART_INELIGIBLE',
        errorCode: 'COUNTERPART_INELIGIBLE',
        message: 'Counterpart account is unavailable for mutual-consent linking',
      });
    }

    if (!account.is_phone_verified && !account.has_verified_email) {
      if (side === 'caller') {
        throw new ForbiddenException({
          statusCode: 403,
          code: 'ACCOUNT_NOT_VERIFIED',
          errorCode: 'ACCOUNT_NOT_VERIFIED',
          message: 'A verified account is required for mutual-consent linking',
        });
      }
      throw new UnprocessableEntityException({
        statusCode: 422,
        code: 'COUNTERPART_INELIGIBLE',
        errorCode: 'COUNTERPART_INELIGIBLE',
        message: 'Both accounts must be verified for mutual-consent linking',
      });
    }

    if (await this.minorPolicy.isKnownMinor(account.id, tx)) {
      if (side === 'caller') {
        throw minorNotAllowed();
      }
      throw new UnprocessableEntityException({
        statusCode: 422,
        code: 'COUNTERPART_INELIGIBLE',
        errorCode: 'COUNTERPART_INELIGIBLE',
        message: 'Both accounts must be adults for mutual-consent linking',
      });
    }

    const dobAd = extractAccountAdDob(account.unlinked_profile, person?.birth_date_ad_text ?? null);
    if (!dobAd) {
      throw new UnprocessableEntityException({
        statusCode: 422,
        code: 'DOB_REQUIRED',
        errorCode: 'DOB_REQUIRED',
        message: 'Both accounts must have a recorded date of birth for mutual-consent linking',
      });
    }
    return dobAd;
  }

  private async canProposerSeeTarget(
    tx: PoolClient,
    callerAccount: AccountEligibilityRow,
    targetPerson: PersonRow,
  ): Promise<boolean> {
    if (targetPerson.is_archived) return false;

    const rolesRes = await tx.query<RoleRow>('SELECT role, branch_id FROM user_roles WHERE user_id = $1', [
      callerAccount.id,
    ]);
    const roleAssignments = rolesRes.rows.map((r) => ({ role: r.role, branchId: r.branch_id }));
    const roles = roleAssignments.map((r) => r.role);
    const branchIds = roleAssignments.map((r) => r.branchId).filter((b): b is string => Boolean(b));
    const verifiedFamilyPersonIds = callerAccount.person_id
      ? await this.linkRepo.getVerifiedImmediateFamilyIds(callerAccount.person_id, tx)
      : undefined;

    const viewer: ViewerContext = {
      userId: callerAccount.id,
      personId: callerAccount.person_id ?? undefined,
      roles,
      roleAssignments,
      branchId: branchIds[0],
      branchIds,
      isVerifiedMember: roles.some((r) =>
        [
          Role.VERIFIED_MEMBER,
          Role.BRANCH_VERIFIER,
          Role.BRANCH_ADMIN,
          Role.CENTRAL_ADMIN,
          Role.SUPER_ADMIN,
        ].includes(r),
      ),
      verifiedFamilyPersonIds,
    };

    if (
      this.privacyEngine.isRecordVisible(
        {
          id: targetPerson.id,
          is_archived: targetPerson.is_archived,
          branch_id: targetPerson.branch_id ?? undefined,
          living_status: targetPerson.living_status as never,
          profile_visibility: targetPerson.profile_visibility,
          claimed_user_id: targetPerson.claimed_user_id ?? undefined,
        },
        viewer,
      )
    ) {
      return true;
    }

    // E3-2 Find-my-family scope: access-invite issuer neighbourhood <= 6 hops for PUBLIC / VERIFIED_COMMUNITY.
    if (targetPerson.profile_visibility === PrivacyVisibility.PUBLIC || targetPerson.profile_visibility === PrivacyVisibility.VERIFIED_COMMUNITY) {
      const inviteRes = await tx.query<{ issuer_person_id: string | null }>(
        `SELECT issuer_person_id
         FROM access_invites
         WHERE used_by = $1 AND status = 'used'
         ORDER BY used_at DESC NULLS LAST, created_at DESC
         LIMIT 1`,
        [callerAccount.id],
      );
      const issuerPersonId = inviteRes.rows[0]?.issuer_person_id ?? null;
      if (issuerPersonId) {
        const dist = await this.kinship.distance(issuerPersonId, targetPerson.id, FAMILY_SUGGESTIONS_MAX_DISTANCE, tx);
        if (dist !== null && dist <= FAMILY_SUGGESTIONS_MAX_DISTANCE) {
          return true;
        }
      }
    }

    return false;
  }

  private async hasOpenExternalConflict(
    tx: Queryable,
    parentPersonId: string,
    parentAccountId: string,
    childPersonId: string | null,
    childAccountId: string,
  ): Promise<boolean> {
    const personIds = childPersonId ? [parentPersonId, childPersonId] : [parentPersonId];
    const accountIds = [parentAccountId, childAccountId];
    const claimConflict = await tx.query<{ id: string }>(
      `SELECT id FROM profile_claims
       WHERE status = ANY($1::text[])
         AND (target_person_id = ANY($2::uuid[]) OR claimant_user_id = ANY($3::uuid[]))
       LIMIT 1`,
      [ACTIVE_CLAIM_STATUSES, personIds, accountIds],
    );
    if (claimConflict.rows.length > 0) return true;

    const changeConflict = await tx.query<{ id: string }>(
      `SELECT id FROM genealogy_change_requests
       WHERE status = ANY($1::text[])
         AND request_type = ANY($2::text[])
         AND (
           (target_person_id = $3 AND ($4::uuid IS NULL OR proposed_changes::text LIKE '%' || $4::text || '%'))
           OR ($4::uuid IS NOT NULL AND target_person_id = $4 AND proposed_changes::text LIKE '%' || $3::text || '%')
           OR (requester_user_id = ANY($5::uuid[]) AND target_person_id = ANY($6::uuid[]))
         )
       LIMIT 1`,
      [
        OPEN_CHANGE_REQUEST_STATUSES,
        OPEN_CHANGE_REQUEST_TYPES,
        parentPersonId,
        childPersonId,
        accountIds,
        personIds,
      ],
    );
    return changeConflict.rows.length > 0;
  }

  private async loadExistingVerifiedParents(
    tx: Queryable,
    childPersonId: string | null,
  ): Promise<ExistingVerifiedParent[]> {
    if (!childPersonId) return [];
    const res = await tx.query<{ parent_id: string; gender: string; parent_type: string }>(
      `SELECT pl.parent_id, p.gender, pl.parent_type
       FROM parent_links pl
       JOIN persons p ON p.id = pl.parent_id
       WHERE pl.child_id = $1
         AND pl.confidence = 'VERIFIED'
         AND p.is_archived = FALSE`,
      [childPersonId],
    );
    return res.rows.map((r) => ({
      personId: r.parent_id,
      sex: r.gender,
      parentType: r.parent_type,
    }));
  }

  private async computeProposalMatchScore(
    tx: Queryable,
    parentPerson: PersonRow,
    childAccount: AccountEligibilityRow,
    childPerson: PersonRow | null,
  ): Promise<number | null> {
    const parentNamesRes = await tx.query<{ full_name: string }>(
      'SELECT full_name FROM person_names WHERE person_id = $1',
      [parentPerson.id],
    );
    const parentNames = parentNamesRes.rows.map((r) => r.full_name).filter(Boolean);
    if (parentNames.length === 0) return null;

    let profileRaw = childAccount.unlinked_profile;
    if (typeof profileRaw === 'string') {
      try {
        profileRaw = JSON.parse(profileRaw) as unknown;
      } catch {
        profileRaw = {};
      }
    }
    const pp = (profileRaw as { personalProfile?: { fullName?: string; fatherName?: string; motherName?: string } } | null)
      ?.personalProfile;
    const hintNames = [pp?.fatherName, pp?.motherName].filter((s): s is string => typeof s === 'string' && s.trim().length > 0);
    if (hintNames.length === 0) {
      if (childPerson) {
        const childNamesRes = await tx.query<{ full_name: string }>(
          'SELECT full_name FROM person_names WHERE person_id = $1',
          [childPerson.id],
        );
        const childNames = childNamesRes.rows.map((r) => r.full_name).filter(Boolean);
        if (childNames.length === 0) return null;
        return scoreMatch(
          { names: childNames, branchId: childPerson.branch_id, intent: 'proposal' },
          {
            personId: parentPerson.id,
            names: parentNames,
            birth: { ad: parentPerson.birth_date_ad_text ? Number(parentPerson.birth_date_ad_text.slice(0, 4)) : null, bs: parentPerson.birth_year_bs },
            branchId: parentPerson.branch_id,
            sex: parentPerson.gender,
          },
        ).score;
      }
      return null;
    }

    const res = scoreMatch(
      {
        names: hintNames,
        branchId: parentPerson.branch_id,
        intent: 'proposal',
      },
      {
        personId: parentPerson.id,
        names: parentNames,
        birth: {
          ad: parentPerson.birth_date_ad_text ? Number(parentPerson.birth_date_ad_text.slice(0, 4)) : null,
          bs: parentPerson.birth_year_bs,
        },
        branchId: parentPerson.branch_id,
        sex: parentPerson.gender,
      },
    );
    return res.score;
  }

  private async checkIdempotencyReplay<T>(
    tx: Queryable,
    accountId: string,
    route: string,
    idempotencyKey: string | undefined,
    payloadHash: string,
  ): Promise<T | null> {
    if (!idempotencyKey) return null;
    const res = await tx.query<{ payload_hash: string; response_json: T }>(
      `SELECT payload_hash, response_json
       FROM link_request_receipts
       WHERE account_id = $1 AND route = $2 AND idempotency_key = $3`,
      [accountId, route, idempotencyKey],
    );
    const row = res.rows[0];
    if (!row) return null;
    if (row.payload_hash !== payloadHash) {
      throw new ConflictException({
        statusCode: 409,
        code: 'IDEMPOTENCY_KEY_REUSED',
        errorCode: 'IDEMPOTENCY_KEY_REUSED',
        message: 'Idempotency-Key was already used with a different request payload',
      });
    }
    return row.response_json;
  }

  private async saveIdempotencyReceipt(
    tx: Queryable,
    accountId: string,
    route: string,
    idempotencyKey: string | undefined,
    payloadHash: string,
    statusCode: number,
    response: unknown,
  ): Promise<void> {
    if (!idempotencyKey) return;
    await tx.query(
      `INSERT INTO link_request_receipts (account_id, route, idempotency_key, payload_hash, status_code, response_json)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (account_id, route, idempotency_key) DO NOTHING`,
      [accountId, route, idempotencyKey, payloadHash, statusCode, JSON.stringify(response)],
    );
  }

  private resolveCallerSide(row: LinkRequestRow, callerId: string): 'parent' | 'child' {
    const isParent = row.parent_account_id === callerId;
    const isChild =
      row.child_account_id === callerId || (row.child_person_id !== null && row.linked_child_account_id === callerId);
    if (isParent) return 'parent';
    if (isChild) return 'child';
    throw new NotFoundException({
      statusCode: 404,
      code: 'LINK_REQUEST_NOT_FOUND',
      errorCode: 'LINK_REQUEST_NOT_FOUND',
      message: 'Link request not found',
    });
  }

  private resolveParties(row: LinkRequestRow): { parentAccountId: string; childAccountId: string } {
    const childAccountId = row.child_account_id ?? row.linked_child_account_id ?? '';
    return { parentAccountId: row.parent_account_id, childAccountId };
  }

  private async expireSingleInTx(tx: Queryable, row: LinkRequestRow, now: Date): Promise<void> {
    await tx.query('UPDATE link_requests SET status = $2, updated_at = $3 WHERE id = $1', [
      row.id,
      'expired',
      now.toISOString(),
    ]);
    const outbox = await this.audit.recordAuditIntent(
      {
        action: 'LINK_REQUEST_EXPIRED',
        entityType: 'LINK_REQUEST',
        entityId: row.id,
        actorId: null,
        actorRole: 'SYSTEM',
        oldValue: { status: row.status },
        newValue: { status: 'expired' },
      },
      tx,
    );
    const { parentAccountId, childAccountId } = this.resolveParties(row);
    await insertNeutralLinkInboxItems(tx, outbox.id, 'LINK_REQUEST_EXPIRED', [parentAccountId, childAccountId]);
  }

  async propose(
    actor: AuthenticatedUser,
    rawBody: unknown,
    idempotencyKey?: string,
    nowOverride?: Date,
  ): Promise<LinkRequestDto> {
    allowedFields(rawBody, ['targetPersonId', 'relation', 'parentRole']);
    const body = rawBody as { targetPersonId?: unknown; relation?: unknown; parentRole?: unknown };
    const targetPersonId = uuid(body.targetPersonId, 'Target person');
    if (body.relation !== 'PARENT_OF_ME' && body.relation !== 'CHILD_OF_ME') {
      throw new BadRequestException({
        statusCode: 400,
        code: 'INVALID_RELATION',
        errorCode: 'INVALID_RELATION',
        message: 'relation must be PARENT_OF_ME or CHILD_OF_ME',
      });
    }
    const relation: LinkRequestRelation = body.relation;
    const parentRole: ParentType =
      body.parentRole === undefined
        ? ParentType.BIOLOGICAL
        : body.parentRole === ParentType.BIOLOGICAL || body.parentRole === ParentType.ADOPTIVE
          ? body.parentRole
          : (() => {
              throw new BadRequestException('parentRole must be BIOLOGICAL or ADOPTIVE');
            })();

    const now = this.now(nowOverride);
    const payloadHash = hashPayload({ targetPersonId, relation, parentRole });

    const { dto, analyticsStart } = await this.transaction(async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('link-request:propose:' || $1, 0))", [actor.id]);

      const replay = await this.checkIdempotencyReplay<LinkRequestDto>(
        tx,
        actor.id,
        'POST:/genealogy/link-requests',
        idempotencyKey,
        payloadHash,
      );
      if (replay) {
        return { dto: replay, analyticsStart: false };
      }

      const callerAccount = await this.loadAccount(tx, actor.id);
      if (!callerAccount) {
        throw new ForbiddenException('Active account required');
      }

      // Visibility check MUST happen before parent-linked / eligibility checks to prevent enumeration (Invariant 6).
      const targetPerson = await this.loadPerson(tx, targetPersonId);
      if (!targetPerson || !(await this.canProposerSeeTarget(tx, callerAccount, targetPerson))) {
        throw new NotFoundException({
          statusCode: 404,
          code: ErrorCode.PERSON_NOT_FOUND,
          errorCode: ErrorCode.PERSON_NOT_FOUND,
          message: 'Target person not found',
        });
      }

      let parentPerson: PersonRow;
      let parentAccount: AccountEligibilityRow | null;
      let childPerson: PersonRow | null = null;
      let childAccount: AccountEligibilityRow | null;

      if (relation === 'PARENT_OF_ME') {
        parentPerson = targetPerson;
        if (!parentPerson.is_claimed || !parentPerson.claimed_user_id) {
          throw new UnprocessableEntityException({
            statusCode: 422,
            code: 'PARENT_NOT_LINKED',
            errorCode: 'PARENT_NOT_LINKED',
            message: 'The parent must have a linked account; ask a verifier instead',
          });
        }
        if (parentPerson.living_status !== 'LIVING') {
          throw new UnprocessableEntityException({
            statusCode: 422,
            code: 'COUNTERPART_INELIGIBLE',
            errorCode: 'COUNTERPART_INELIGIBLE',
            message: 'The parent record is unavailable for mutual-consent linking',
          });
        }
        parentAccount = await this.loadAccount(tx, parentPerson.claimed_user_id);
        if (!parentAccount || parentAccount.person_id !== parentPerson.id) {
          throw new UnprocessableEntityException({
            statusCode: 422,
            code: 'PARENT_NOT_LINKED',
            errorCode: 'PARENT_NOT_LINKED',
            message: 'The parent must have a linked account; ask a verifier instead',
          });
        }

        childAccount = callerAccount;
        if (callerAccount.person_id) {
          childPerson = await this.loadPerson(tx, callerAccount.person_id);
          if (!childPerson || childPerson.is_archived) {
            throw new ConflictException('Linked account Person record is unavailable');
          }
        }
      } else {
        if (!callerAccount.person_id) {
          throw new UnprocessableEntityException({
            statusCode: 422,
            code: 'PARENT_NOT_LINKED',
            errorCode: 'PARENT_NOT_LINKED',
            message: 'Link to the family tree before proposing a child link; ask a verifier instead',
          });
        }
        const loadedCallerPerson = await this.loadPerson(tx, callerAccount.person_id);
        if (
          !loadedCallerPerson ||
          loadedCallerPerson.is_archived ||
          !loadedCallerPerson.is_claimed ||
          loadedCallerPerson.claimed_user_id !== callerAccount.id
        ) {
          throw new UnprocessableEntityException({
            statusCode: 422,
            code: 'PARENT_NOT_LINKED',
            errorCode: 'PARENT_NOT_LINKED',
            message: 'Link to the family tree before proposing a child link; ask a verifier instead',
          });
        }
        parentPerson = loadedCallerPerson;
        parentAccount = callerAccount;

        if (!targetPerson.is_claimed || !targetPerson.claimed_user_id) {
          throw new UnprocessableEntityException({
            statusCode: 422,
            code: 'UNCLAIMED_PERSON_OUT_OF_SCOPE',
            errorCode: 'UNCLAIMED_PERSON_OUT_OF_SCOPE',
            message: 'Unclaimed Persons use Person invitations or verifier review',
          });
        }
        if (targetPerson.living_status !== 'LIVING') {
          throw new UnprocessableEntityException({
            statusCode: 422,
            code: 'COUNTERPART_INELIGIBLE',
            errorCode: 'COUNTERPART_INELIGIBLE',
            message: 'Target person is unavailable for mutual-consent linking',
          });
        }
        childPerson = targetPerson;
        childAccount = await this.loadAccount(tx, targetPerson.claimed_user_id);
        if (!childAccount || childAccount.person_id !== childPerson.id) {
          throw new UnprocessableEntityException({
            statusCode: 422,
            code: 'COUNTERPART_INELIGIBLE',
            errorCode: 'COUNTERPART_INELIGIBLE',
            message: 'Target person is unavailable for mutual-consent linking',
          });
        }
      }

      if (parentPerson.id === childPerson?.id || parentAccount.id === childAccount.id) {
        throw new BadRequestException({
          statusCode: 400,
          code: ErrorCode.SELF_LINK_PROHIBITED,
          errorCode: ErrorCode.SELF_LINK_PROHIBITED,
          message: 'Cannot link an account or Person to itself',
        });
      }

      const callerSideIsParent = relation === 'CHILD_OF_ME';
      const callerDob = await this.assertAccountEligibleForSide(
        tx,
        callerSideIsParent ? parentAccount : childAccount,
        callerSideIsParent ? parentPerson : childPerson,
        'caller',
      );
      const counterpartDob = await this.assertAccountEligibleForSide(
        tx,
        callerSideIsParent ? childAccount : parentAccount,
        callerSideIsParent ? childPerson : parentPerson,
        'counterpart',
      );
      const parentDob = callerSideIsParent ? callerDob : counterpartDob;
      const childDob = callerSideIsParent ? counterpartDob : callerDob;

      // Rate limit checks (open cap + daily NPT cap)
      const openCountRes = await tx.query<{ count: number }>(
        `SELECT count(*)::int AS count
         FROM link_requests
         WHERE proposer_account_id = $1
           AND status IN ('proposed', 'half_accepted', 'committing')`,
        [actor.id],
      );
      if ((openCountRes.rows[0]?.count ?? 0) >= LINK_REQUEST_OPEN_LIMIT) {
        throw new LinkRequestRateLimitException(60, 'Too many open link requests; resolve existing ones first');
      }

      const { start, nextStart } = nptDayWindow(now);
      const dailyCountRes = await tx.query<{ count: number }>(
        `SELECT count(*)::int AS count
         FROM link_requests
         WHERE proposer_account_id = $1
           AND created_at >= $2
           AND created_at < $3`,
        [actor.id, start.toISOString(), nextStart.toISOString()],
      );
      if ((dailyCountRes.rows[0]?.count ?? 0) >= LINK_REQUEST_DAILY_LIMIT) {
        const retryAfter = Math.max(1, Math.ceil((nextStart.getTime() - now.getTime()) / 1000));
        throw new LinkRequestRateLimitException(retryAfter, 'Daily link request limit reached; try again tomorrow');
      }

      if (childPerson) {
        const existingEdge = await tx.query<{ id: string }>(
          'SELECT id FROM parent_links WHERE parent_id = $1 AND child_id = $2 LIMIT 1',
          [parentPerson.id, childPerson.id],
        );
        if (existingEdge.rows.length > 0) {
          throw new ConflictException({
            statusCode: 409,
            code: ErrorCode.DUPLICATE_PARENT_LINK,
            errorCode: ErrorCode.DUPLICATE_PARENT_LINK,
            message: 'Parent-child relationship already exists',
          });
        }
      }

      const childKey = childPerson ? childPerson.id : childAccount.id;
      const existingOpen = await tx.query<{ id: string }>(
        `SELECT id FROM link_requests
         WHERE parent_person_id = $1
           AND COALESCE(child_person_id, child_account_id) = $2
           AND status IN ('proposed', 'half_accepted', 'committing')
         LIMIT 1`,
        [parentPerson.id, childKey],
      );
      if (existingOpen.rows.length > 0) {
        throw new ConflictException({
          statusCode: 409,
          code: 'LINK_REQUEST_ALREADY_OPEN',
          errorCode: 'LINK_REQUEST_ALREADY_OPEN',
          message: 'An open link request already exists for this relationship',
        });
      }

      const mutualConsentBranches = await this.settings.mutualConsentBranches(tx);
      const existingParents = await this.loadExistingVerifiedParents(tx, childPerson?.id ?? null);
      const hasOpenConflict = await this.hasOpenExternalConflict(
        tx,
        parentPerson.id,
        parentAccount.id,
        childPerson?.id ?? null,
        childAccount.id,
      );
      const wouldCycle = childPerson
        ? await this.linkRepo.checkWouldCreateCycle(parentPerson.id, childPerson.id, tx)
        : false;
      const matchScore = await this.computeProposalMatchScore(tx, parentPerson, childAccount, childPerson);

      const check = evaluateMutualConsentInvariants({
        parentDobAd: parentDob,
        childDobAd: childDob,
        parentSex: parentPerson.gender,
        parentRole,
        existingVerifiedParents: existingParents,
        hasOpenConflict,
        wouldCycle,
        parentBranchId: parentPerson.branch_id,
        childBranchId: childPerson ? childPerson.branch_id : undefined,
        mutualConsentBranches,
      });

      const initialStatus: LinkRequestStatus = check.eligible ? 'proposed' : 'needs_review';
      const expiresAt = new Date(now.getTime() + LINK_REQUEST_EXPIRY_DAYS * 86_400_000);

      const inserted = await tx.query<LinkRequestRow>(
        `INSERT INTO link_requests (
           parent_person_id, parent_account_id, child_person_id, child_account_id,
           proposer_account_id, proposer_relation, parent_role, status,
           review_reason, match_score, expires_at, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12)
         RETURNING *`,
        [
          parentPerson.id,
          parentAccount.id,
          childPerson ? childPerson.id : null,
          childPerson ? null : childAccount.id,
          actor.id,
          relation,
          parentRole,
          initialStatus,
          check.reason,
          matchScore,
          expiresAt.toISOString(),
          now.toISOString(),
        ],
      );
      const row = inserted.rows[0];
      const mapped = this.mapDto(row, actor.id);

      const counterpartId = actor.id === parentAccount.id ? childAccount.id : parentAccount.id;
      const action = initialStatus === 'proposed' ? 'LINK_REQUEST_PROPOSED' : 'LINK_REQUEST_NEEDS_REVIEW';
      const outbox = await this.audit.recordAuditIntent(
        {
          action,
          entityType: 'LINK_REQUEST',
          entityId: row.id,
          actorId: actor.id,
          newValue: {
            status: initialStatus,
            relation,
            parentRole,
            ...(check.reason ? { reviewReason: check.reason } : {}),
          },
        },
        tx,
      );

      const notifyRecipients = initialStatus === 'proposed' ? [counterpartId] : [parentAccount.id, childAccount.id];
      await insertNeutralLinkInboxItems(tx, outbox.id, action, notifyRecipients);
      await this.saveIdempotencyReceipt(
        tx,
        actor.id,
        'POST:/genealogy/link-requests',
        idempotencyKey,
        payloadHash,
        201,
        mapped,
      );

      return { dto: mapped, analyticsStart: initialStatus === 'proposed' };
    });

    if (analyticsStart) {
      this.analytics?.record(AnalyticsEventName.LINK_PATH_STARTED, actor.id, { path: 'find_my_family' });
    }
    return dto;
  }

  async listMine(actor: AuthenticatedUser): Promise<LinkRequestListResponseDto> {
    const res = await this.db.query<LinkRequestRow>(
      `SELECT lr.*, cp.claimed_user_id AS linked_child_account_id
       FROM link_requests lr
       LEFT JOIN persons cp ON cp.id = lr.child_person_id
       WHERE lr.parent_account_id = $1
          OR lr.child_account_id = $1
          OR cp.claimed_user_id = $1
       ORDER BY lr.created_at DESC, lr.id DESC
       LIMIT 100`,
      [actor.id],
    );
    const incoming: LinkRequestDto[] = [];
    const outgoing: LinkRequestDto[] = [];
    for (const row of res.rows) {
      const dto = this.mapDto(row, actor.id);
      if (row.proposer_account_id === actor.id) {
        outgoing.push(dto);
      } else {
        incoming.push(dto);
      }
    }
    return { incoming, outgoing };
  }

  async accept(
    actor: AuthenticatedUser,
    requestIdRaw: string,
    idempotencyKey?: string,
    nowOverride?: Date,
  ): Promise<LinkRequestDto> {
    const requestId = uuid(requestIdRaw, 'Link request');
    const now = this.now(nowOverride);
    const route = `POST:/genealogy/link-requests/${requestId}/accept`;
    const payloadHash = hashPayload({ action: 'accept', requestId });

    const { dto, committedChildAccountId } = await this.transaction(async (tx) => {
      const replay = await this.checkIdempotencyReplay<LinkRequestDto>(tx, actor.id, route, idempotencyKey, payloadHash);
      if (replay) {
        return { dto: replay, committedChildAccountId: null as string | null };
      }

      const row = (
        await tx.query<LinkRequestRow>(
          `SELECT lr.*, cp.claimed_user_id AS linked_child_account_id
           FROM link_requests lr
           LEFT JOIN persons cp ON cp.id = lr.child_person_id
           WHERE lr.id = $1
           FOR UPDATE OF lr`,
          [requestId],
        )
      ).rows[0];

      if (!row) {
        throw new NotFoundException({
          statusCode: 404,
          code: 'LINK_REQUEST_NOT_FOUND',
          errorCode: 'LINK_REQUEST_NOT_FOUND',
          message: 'Link request not found',
        });
      }

      const side = this.resolveCallerSide(row, actor.id);

      const callerAccount = await this.loadAccount(tx, actor.id);
      const callerPerson = callerAccount?.person_id ? await this.loadPerson(tx, callerAccount.person_id) : null;
      await this.assertAccountEligibleForSide(tx, callerAccount, callerPerson, 'caller');

      if (row.status !== 'proposed' && row.status !== 'half_accepted') {
        throw new ConflictException({
          statusCode: 409,
          code: 'INVALID_LINK_REQUEST_STATE',
          errorCode: 'INVALID_LINK_REQUEST_STATE',
          message: `Cannot accept link request in status ${row.status}`,
        });
      }

      if (new Date(row.expires_at).getTime() <= now.getTime()) {
        await this.expireSingleInTx(tx, row, now);
        throw new ConflictException({
          statusCode: 409,
          code: 'LINK_REQUEST_EXPIRED',
          errorCode: 'LINK_REQUEST_EXPIRED',
          message: 'Link request has expired',
        });
      }

      const alreadyAccepted = side === 'parent' ? Boolean(row.parent_accepted_at) : Boolean(row.child_accepted_at);
      if (alreadyAccepted) {
        throw new ConflictException({
          statusCode: 409,
          code: 'ALREADY_ACCEPTED',
          errorCode: 'ALREADY_ACCEPTED',
          message: 'You have already accepted this link request',
        });
      }

      const isFirstAcceptance = !row.parent_accepted_at && !row.child_accepted_at;
      if (isFirstAcceptance) {
        const updatedRes = await tx.query<LinkRequestRow>(
          `UPDATE link_requests
           SET parent_accepted_at = CASE WHEN $2 = 'parent' THEN $3 ELSE parent_accepted_at END,
               child_accepted_at = CASE WHEN $2 = 'child' THEN $3 ELSE child_accepted_at END,
               status = 'half_accepted',
               updated_at = $3
           WHERE id = $1
           RETURNING *`,
          [row.id, side, now.toISOString()],
        );
        const updated = { ...updatedRes.rows[0], linked_child_account_id: row.linked_child_account_id };
        const mapped = this.mapDto(updated, actor.id);

        const { parentAccountId, childAccountId } = this.resolveParties(updated);
        const otherId = actor.id === parentAccountId ? childAccountId : parentAccountId;
        const outbox = await this.audit.recordAuditIntent(
          {
            action: 'LINK_REQUEST_ACCEPTED',
            entityType: 'LINK_REQUEST',
            entityId: row.id,
            actorId: actor.id,
            oldValue: { status: row.status },
            newValue: { status: 'half_accepted', acceptedSide: side },
          },
          tx,
        );
        await insertNeutralLinkInboxItems(tx, outbox.id, 'LINK_REQUEST_ACCEPTED', [otherId]);
        await this.saveIdempotencyReceipt(tx, actor.id, route, idempotencyKey, payloadHash, 200, mapped);

        return { dto: mapped, committedChildAccountId: null as string | null };
      }

      // Second acceptance: transition to committing and execute LinkService.commit() in the same transaction.
      await tx.query(
        `UPDATE link_requests
         SET parent_accepted_at = CASE WHEN $2 = 'parent' THEN $3 ELSE parent_accepted_at END,
             child_accepted_at = CASE WHEN $2 = 'child' THEN $3 ELSE child_accepted_at END,
             status = 'committing',
             updated_at = $3
         WHERE id = $1`,
        [row.id, side, now.toISOString()],
      );

      const committed = await this.commitInTransaction(tx, row.id, actor.id, now);
      const mapped = this.mapDto(committed.row, actor.id);
      await this.saveIdempotencyReceipt(tx, actor.id, route, idempotencyKey, payloadHash, 200, mapped);

      return {
        dto: mapped,
        committedChildAccountId: committed.row.status === 'committed' ? committed.childAccountId : null,
      };
    });

    if (committedChildAccountId) {
      await this.recordLinkCompletedAnalytics(committedChildAccountId, now);
    }

    return dto;
  }

  async commit(
    requestIdRaw: string,
    options?: { tx?: PoolClient; acceptorId?: string; now?: Date },
  ): Promise<LinkRequestDto> {
    const requestId = uuid(requestIdRaw, 'Link request');
    const now = this.now(options?.now);
    if (options?.tx) {
      const result = await this.commitInTransaction(options.tx, requestId, options.acceptorId ?? null, now);
      return this.mapDto(result.row, result.row.proposer_account_id);
    }
    const { dto, committedChildAccountId } = await this.transaction(async (tx) => {
      const result = await this.commitInTransaction(tx, requestId, options?.acceptorId ?? null, now);
      return {
        dto: this.mapDto(result.row, result.row.proposer_account_id),
        committedChildAccountId: result.row.status === 'committed' ? result.childAccountId : null,
      };
    });
    if (committedChildAccountId) {
      await this.recordLinkCompletedAnalytics(committedChildAccountId, now);
    }
    return dto;
  }

  // Implemented in E3-4 (next commit).
  private async commitInTransaction(
    _tx: PoolClient,
    _requestId: string,
    _acceptorId: string | null,
    _now: Date,
  ): Promise<{ row: LinkRequestRow; childAccountId: string }> {
    throw new ServiceUnavailableException('LinkService.commit() is not yet enabled');
  }

  private async recordLinkCompletedAnalytics(_childAccountId: string, _now: Date): Promise<void> {
    // Implemented in E3-4.
  }

  async decline(
    actor: AuthenticatedUser,
    requestIdRaw: string,
    idempotencyKey?: string,
    nowOverride?: Date,
  ): Promise<LinkRequestDto> {
    const requestId = uuid(requestIdRaw, 'Link request');
    const now = this.now(nowOverride);
    const route = `POST:/genealogy/link-requests/${requestId}/decline`;
    const payloadHash = hashPayload({ action: 'decline', requestId });

    return this.transaction(async (tx) => {
      const replay = await this.checkIdempotencyReplay<LinkRequestDto>(tx, actor.id, route, idempotencyKey, payloadHash);
      if (replay) return replay;

      const row = (
        await tx.query<LinkRequestRow>(
          `SELECT lr.*, cp.claimed_user_id AS linked_child_account_id
           FROM link_requests lr
           LEFT JOIN persons cp ON cp.id = lr.child_person_id
           WHERE lr.id = $1
           FOR UPDATE OF lr`,
          [requestId],
        )
      ).rows[0];

      if (!row) {
        throw new NotFoundException({
          statusCode: 404,
          code: 'LINK_REQUEST_NOT_FOUND',
          errorCode: 'LINK_REQUEST_NOT_FOUND',
          message: 'Link request not found',
        });
      }

      this.resolveCallerSide(row, actor.id);

      if (row.status !== 'proposed' && row.status !== 'half_accepted') {
        throw new ConflictException({
          statusCode: 409,
          code: 'INVALID_LINK_REQUEST_STATE',
          errorCode: 'INVALID_LINK_REQUEST_STATE',
          message: `Cannot decline link request in status ${row.status}`,
        });
      }

      if (new Date(row.expires_at).getTime() <= now.getTime()) {
        await this.expireSingleInTx(tx, row, now);
        throw new ConflictException({
          statusCode: 409,
          code: 'LINK_REQUEST_EXPIRED',
          errorCode: 'LINK_REQUEST_EXPIRED',
          message: 'Link request has expired',
        });
      }

      const updated = (
        await tx.query<LinkRequestRow>(
          `UPDATE link_requests
           SET status = 'declined', decided_by = $2, decided_at = $3, updated_at = $3
           WHERE id = $1
           RETURNING *`,
          [row.id, actor.id, now.toISOString()],
        )
      ).rows[0];
      const full = { ...updated, linked_child_account_id: row.linked_child_account_id };
      const mapped = this.mapDto(full, actor.id);

      const { parentAccountId, childAccountId } = this.resolveParties(full);
      const otherId = actor.id === parentAccountId ? childAccountId : parentAccountId;
      const outbox = await this.audit.recordAuditIntent(
        {
          action: 'LINK_REQUEST_DECLINED',
          entityType: 'LINK_REQUEST',
          entityId: row.id,
          actorId: actor.id,
          oldValue: { status: row.status },
          newValue: { status: 'declined' },
        },
        tx,
      );
      await insertNeutralLinkInboxItems(tx, outbox.id, 'LINK_REQUEST_DECLINED', [otherId]);
      await this.saveIdempotencyReceipt(tx, actor.id, route, idempotencyKey, payloadHash, 200, mapped);
      return mapped;
    });
  }

  async withdraw(
    actor: AuthenticatedUser,
    requestIdRaw: string,
    idempotencyKey?: string,
    nowOverride?: Date,
  ): Promise<LinkRequestDto> {
    const requestId = uuid(requestIdRaw, 'Link request');
    const now = this.now(nowOverride);
    const route = `POST:/genealogy/link-requests/${requestId}/withdraw`;
    const payloadHash = hashPayload({ action: 'withdraw', requestId });

    return this.transaction(async (tx) => {
      const replay = await this.checkIdempotencyReplay<LinkRequestDto>(tx, actor.id, route, idempotencyKey, payloadHash);
      if (replay) return replay;

      const row = (
        await tx.query<LinkRequestRow>(
          `SELECT lr.*, cp.claimed_user_id AS linked_child_account_id
           FROM link_requests lr
           LEFT JOIN persons cp ON cp.id = lr.child_person_id
           WHERE lr.id = $1
           FOR UPDATE OF lr`,
          [requestId],
        )
      ).rows[0];

      if (!row) {
        throw new NotFoundException({
          statusCode: 404,
          code: 'LINK_REQUEST_NOT_FOUND',
          errorCode: 'LINK_REQUEST_NOT_FOUND',
          message: 'Link request not found',
        });
      }

      this.resolveCallerSide(row, actor.id);

      if (row.proposer_account_id !== actor.id) {
        throw new ForbiddenException({
          statusCode: 403,
          code: 'ONLY_PROPOSER_CAN_WITHDRAW',
          errorCode: 'ONLY_PROPOSER_CAN_WITHDRAW',
          message: 'Only the proposer may withdraw a link request',
        });
      }

      if (row.status !== 'proposed' && row.status !== 'half_accepted') {
        throw new ConflictException({
          statusCode: 409,
          code: 'INVALID_LINK_REQUEST_STATE',
          errorCode: 'INVALID_LINK_REQUEST_STATE',
          message: `Cannot withdraw link request in status ${row.status}`,
        });
      }

      if (new Date(row.expires_at).getTime() <= now.getTime()) {
        await this.expireSingleInTx(tx, row, now);
        throw new ConflictException({
          statusCode: 409,
          code: 'LINK_REQUEST_EXPIRED',
          errorCode: 'LINK_REQUEST_EXPIRED',
          message: 'Link request has expired',
        });
      }

      const updated = (
        await tx.query<LinkRequestRow>(
          `UPDATE link_requests
           SET status = 'withdrawn', decided_by = $2, decided_at = $3, updated_at = $3
           WHERE id = $1
           RETURNING *`,
          [row.id, actor.id, now.toISOString()],
        )
      ).rows[0];
      const full = { ...updated, linked_child_account_id: row.linked_child_account_id };
      const mapped = this.mapDto(full, actor.id);

      const { parentAccountId, childAccountId } = this.resolveParties(full);
      const otherId = actor.id === parentAccountId ? childAccountId : parentAccountId;
      const outbox = await this.audit.recordAuditIntent(
        {
          action: 'LINK_REQUEST_WITHDRAWN',
          entityType: 'LINK_REQUEST',
          entityId: row.id,
          actorId: actor.id,
          oldValue: { status: row.status },
          newValue: { status: 'withdrawn' },
        },
        tx,
      );
      await insertNeutralLinkInboxItems(tx, outbox.id, 'LINK_REQUEST_WITHDRAWN', [otherId]);
      await this.saveIdempotencyReceipt(tx, actor.id, route, idempotencyKey, payloadHash, 200, mapped);
      return mapped;
    });
  }
}

@Injectable()
export class LinkExpiryPollerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(LinkExpiryPollerService.name);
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
          this.work = this.expireDueRequests()
            .catch(() => {
              this.logger.warn('Link request expiry cycle failed; pending requests remain guarded');
              return 0;
            })
            .finally(() => {
              this.work = undefined;
            });
        }
      }, EXPIRY_POLL_INTERVAL_MS);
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

  /** Worker-only 14-day expiry poller (AC-GEN-06-7): marks expired requests and writes neutral inbox items to both sides. */
  async expireDueRequests(nowOverride?: Date): Promise<number> {
    const now = nowOverride ?? (this.clock ? this.clock() : new Date());
    let totalExpired = 0;

    for (let batch = 0; batch < 20; batch++) {
      const expiredInBatch = await this.db.transaction(async (tx) => {
        const due = await tx.query<LinkRequestRow>(
          `SELECT lr.*, cp.claimed_user_id AS linked_child_account_id
           FROM link_requests lr
           LEFT JOIN persons cp ON cp.id = lr.child_person_id
           WHERE lr.status IN ('proposed', 'half_accepted')
             AND lr.expires_at <= $1::timestamptz
           ORDER BY lr.expires_at ASC, lr.id ASC
           LIMIT 50
           FOR UPDATE OF lr SKIP LOCKED`,
          [now.toISOString()],
        );
        if (due.rows.length === 0) return 0;

        for (const row of due.rows) {
          await tx.query('UPDATE link_requests SET status = $2, updated_at = $3 WHERE id = $1', [
            row.id,
            'expired',
            now.toISOString(),
          ]);
          const outbox = await this.audit.recordAuditIntent(
            {
              action: 'LINK_REQUEST_EXPIRED',
              entityType: 'LINK_REQUEST',
              entityId: row.id,
              actorId: null,
              actorRole: 'SYSTEM',
              oldValue: { status: row.status },
              newValue: { status: 'expired' },
            },
            tx,
          );
          const childAccountId = row.child_account_id ?? row.linked_child_account_id ?? '';
          await insertNeutralLinkInboxItems(tx, outbox.id, 'LINK_REQUEST_EXPIRED', [
            row.parent_account_id,
            childAccountId,
          ]);
        }

        return due.rows.length;
      });

      totalExpired += expiredInBatch;
      if (expiredInBatch < 50) break;
    }

    return totalExpired;
  }
}
