import { ForbiddenException } from '@nestjs/common';
import { AnalyticsEventName, ParentType, Role } from '@kashyap/contracts';
import { LinkService } from '../src/modules/genealogy/link.service';
import { PrivacyEngineService } from '../src/modules/genealogy/privacy/privacy-engine.service';

describe('E3-4 LinkService.commit() (unit)', () => {
  const branchId = '11111111-1111-4111-8111-111111111111';
  const otherBranchId = '22222222-2222-4222-8222-222222222222';
  const anilAccountId = '33333333-3333-4333-8333-333333333333';
  const anilPersonId = '44444444-4444-4444-8444-444444444444';
  const raviAccountId = '55555555-5555-4555-8555-555555555555';
  const newRaviPersonId = '66666666-6666-4666-8666-666666666666';
  const existingChildPersonId = '77777777-7777-4777-8777-777777777777';
  const requestId = '88888888-8888-4888-8888-888888888888';

  function makeCommitMocks(opts: {
    requestOverrides?: Record<string, unknown>;
    parentPersonOverrides?: Record<string, unknown>;
    childPersonOverrides?: Record<string, unknown> | null;
    childAccountOverrides?: Record<string, unknown>;
    existingParents?: Array<{ parent_id: string; gender: string; parent_type: string }>;
    unclaimedChildren?: Array<Record<string, unknown>>;
    wouldCycle?: boolean;
    mutualConsentBranches?: 'ALL' | ReadonlySet<string>;
    openClaim?: boolean;
  } = {}) {
    const executedSql: string[] = [];
    const lockOrder: string[] = [];

    const requestRow: Record<string, unknown> = {
      id: requestId,
      kind: 'parent_child',
      parent_person_id: anilPersonId,
      parent_account_id: anilAccountId,
      child_person_id: null,
      child_account_id: raviAccountId,
      proposer_account_id: raviAccountId,
      proposer_relation: 'PARENT_OF_ME',
      parent_role: ParentType.BIOLOGICAL,
      parent_accepted_at: new Date('2026-12-09T10:00:00Z'),
      child_accepted_at: new Date('2026-12-09T09:00:00Z'),
      status: 'half_accepted',
      expires_at: new Date('2026-12-23T09:00:00Z'),
      committed_edge_id: null,
      created_person_id: null,
      match_score: null,
      review_reason: null,
      review_candidate_ids: null,
      review_candidates: null,
      created_at: new Date('2026-12-09T09:00:00Z'),
      updated_at: new Date('2026-12-09T10:00:00Z'),
      ...(opts.requestOverrides ?? {}),
    };

    const parentPerson: Record<string, unknown> = {
      id: anilPersonId,
      branch_id: branchId,
      generation: 4,
      gender: 'MALE',
      living_status: 'LIVING',
      birth_year_bs: 2045,
      birth_date_ad_text: '1988-05-10',
      profile_visibility: 'VERIFIED_COMMUNITY',
      is_archived: false,
      is_claimed: true,
      claimed_user_id: anilAccountId,
      ...(opts.parentPersonOverrides ?? {}),
    };

    const childPerson: Record<string, unknown> | null =
      opts.childPersonOverrides === undefined ? null : opts.childPersonOverrides;

    const parentAccount: Record<string, unknown> = {
      id: anilAccountId,
      person_id: anilPersonId,
      is_phone_verified: true,
      has_verified_email: false,
      is_active: true,
      is_suspended: false,
      deleted_at: null,
      unlinked_profile: {},
      created_at: new Date('2026-12-01T00:00:00Z'),
    };

    const childAccount: Record<string, unknown> = {
      id: raviAccountId,
      person_id: childPerson ? childPerson.id : null,
      is_phone_verified: true,
      has_verified_email: false,
      is_active: true,
      is_suspended: false,
      deleted_at: null,
      unlinked_profile: {
        personalProfile: {
          fullName: 'Ravi Adhikari',
          nameLanguage: 'en',
          birthDate: { calendar: 'AD', value: '2007-05-10' },
        },
      },
      created_at: new Date('2026-12-08T00:00:00Z'),
      ...(opts.childAccountOverrides ?? {}),
    };

    const tx = {
      query: jest.fn(async (sql: string, params: unknown[] = []) => {
        executedSql.push(sql);
        if (sql.includes('FOR UPDATE')) {
          if (sql.includes('FROM link_requests')) lockOrder.push('request');
          else if (sql.includes('FROM persons')) lockOrder.push(`person:${String(params[0])}`);
          else if (sql.includes('FROM user_accounts')) lockOrder.push(`account:${String(params[0])}`);
        }
        if (sql.includes('FROM link_requests') && sql.includes('WHERE lr.id = $1')) {
          return { rows: [{ ...requestRow, linked_child_account_id: childPerson ? childAccount.id : null }] };
        }
        if (sql.includes('FROM persons') && sql.includes('WHERE id = $1')) {
          if (params[0] === anilPersonId) return { rows: [parentPerson] };
          if (childPerson && params[0] === childPerson.id) return { rows: [childPerson] };
          return { rows: [] };
        }
        if (sql.includes('FROM user_accounts u') && sql.includes('WHERE u.id = $1')) {
          if (params[0] === anilAccountId) return { rows: [parentAccount] };
          if (params[0] === raviAccountId) return { rows: [childAccount] };
          return { rows: [] };
        }
        if (sql.includes('FROM profile_claims') && opts.openClaim) {
          return { rows: [{ id: 'claim-conflict' }] };
        }
        if (sql.includes('FROM parent_links pl') && sql.includes('pl.child_id = $1')) {
          return { rows: opts.existingParents ?? [] };
        }
        if (sql.includes('FROM parent_links pl') && sql.includes('pl.parent_id = $1') && sql.includes('p.is_claimed = FALSE')) {
          return { rows: opts.unclaimedChildren ?? [] };
        }
        if (sql.includes('INSERT INTO persons')) {
          return { rows: [{ id: newRaviPersonId }] };
        }
        if (sql.includes('INSERT INTO profile_claims')) {
          return { rows: [{ id: 'new-claim-1' }] };
        }
        if (sql.includes('INSERT INTO parent_links')) {
          return { rows: [{ id: 'new-edge-1' }] };
        }
        if (sql.includes('INSERT INTO link_samples')) {
          return { rows: [{ id: 'new-sample-1' }] };
        }
        if (sql.includes('UPDATE link_requests') && sql.includes('RETURNING *')) {
          const isNeedsReview = sql.includes("'needs_review'");
          return {
            rows: [
              {
                ...requestRow,
                status: isNeedsReview ? 'needs_review' : 'committed',
                review_reason: isNeedsReview ? params[1] : null,
                created_person_id: isNeedsReview ? null : childPerson ? null : newRaviPersonId,
                committed_edge_id: isNeedsReview ? null : 'new-edge-1',
                updated_at: new Date(),
              },
            ],
          };
        }
        if (sql.includes('FROM audit_outbox') && sql.includes('PERSONAL_PROFILE_COMPLETED')) {
          return { rows: [{ created_at: new Date('2026-12-08T00:00:00Z') }] };
        }
        return { rows: [] };
      }),
    };

    const db = {
      query: jest.fn((sql: string, params: unknown[] = []) => tx.query(sql, params)),
      transaction: jest.fn(async (fn: (c: typeof tx) => Promise<unknown>) => fn(tx)),
    };
    const audit = { recordAuditIntent: jest.fn(async () => ({ id: 'outbox-1' })) };
    const linkRepo = {
      acquireGraphMutationLock: jest.fn(async () => undefined),
      checkWouldCreateCycle: jest.fn(async () => Boolean(opts.wouldCycle)),
    };
    const users = { assignRole: jest.fn(async () => undefined) };
    const kinship = { distance: jest.fn(async () => null), distancesFrom: jest.fn(async () => new Map()) };
    const privacyEngine = new PrivacyEngineService();
    const minorPolicy = { isKnownMinor: jest.fn(async () => false) };
    const settings = {
      mutualConsentBranches: jest.fn(async () => opts.mutualConsentBranches ?? 'ALL'),
      matchingAutoProposeThreshold: jest.fn(async () => 0.8),
    };
    const analytics = { record: jest.fn() };

    const service = new LinkService(
      db as never,
      audit as never,
      linkRepo as never,
      users as never,
      kinship as never,
      privacyEngine as never,
      minorPolicy as never,
      settings as never,
      analytics as never,
    );

    return { service, tx, executedSql, lockOrder, audit, users, analytics, linkRepo };
  }

  it('AC-GEN-06-1: locks request -> Person -> account, commits newcomer in one tx, bumps graph_version, writes 1 audit + 100% sample, records analytics post-commit', async () => {
    const { service, executedSql, lockOrder, audit, users, analytics } = makeCommitMocks();

    const dto = await service.commit(requestId, { acceptorId: anilAccountId });
    expect(dto.status).toBe('committed');
    expect(dto.createdPersonId).toBe(newRaviPersonId);
    expect(dto.committedEdgeId).toBe('new-edge-1');

    expect(lockOrder).toEqual(['request', `person:${anilPersonId}`, `account:${raviAccountId}`]);
    expect(executedSql.some((s) => s.includes('SAVEPOINT link_commit_work'))).toBe(true);
    expect(executedSql.some((s) => s.includes('INSERT INTO persons') && s.includes('self_claim'))).toBe(true);
    expect(executedSql.some((s) => s.includes('INSERT INTO person_names') && s.includes('self_reported'))).toBe(true);
    expect(executedSql.some((s) => s.includes('INSERT INTO profile_claims') && s.includes('mutual_consent'))).toBe(true);
    expect(executedSql.some((s) => s.includes('INSERT INTO parent_links') && s.includes('mutual_consent'))).toBe(true);
    expect(executedSql.some((s) => s.includes('UPDATE graph_state SET graph_version = graph_version + 1'))).toBe(true);
    expect(executedSql.some((s) => s.includes('INSERT INTO link_samples'))).toBe(true);
    expect(users.assignRole).toHaveBeenCalledWith(raviAccountId, Role.VERIFIED_MEMBER, branchId, anilAccountId, expect.anything());
    expect(audit.recordAuditIntent).toHaveBeenCalledTimes(1);
    expect(audit.recordAuditIntent).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'LINK_REQUEST_COMMITTED', entityId: requestId }),
      expect.anything(),
    );
    expect(analytics.record).toHaveBeenCalledWith(
      AnalyticsEventName.LINK_COMPLETED,
      raviAccountId,
      expect.objectContaining({ path: 'find_my_family' }),
    );
  });

  it('AC-GEN-06-2: rolls back to savepoint on fault after Person insert and marks request needs_review without recording analytics', async () => {
    const { service, executedSql, analytics } = makeCommitMocks();
    service.setFaultAfterPersonInsertForTest(async () => {
      throw new Error('INJECTED_FAULT');
    });

    const dto = await service.commit(requestId, { acceptorId: anilAccountId });
    expect(dto.status).toBe('needs_review');
    expect(dto.reviewReason).toBe('COMMIT_TRANSACTION_FAILED');
    expect(executedSql.some((s) => s.includes('ROLLBACK TO SAVEPOINT link_commit_work'))).toBe(true);
    expect(analytics.record).not.toHaveBeenCalled();
  });

  it('AC-GEN-06-3: stops newcomer commit when an unclaimed child Person under the parent matches above review threshold', async () => {
    const { service, executedSql, analytics } = makeCommitMocks({
      unclaimedChildren: [
        {
          person_id: existingChildPersonId,
          gender: 'MALE',
          living_status: 'LIVING',
          branch_id: branchId,
          birth_year_bs: 2064,
          birth_year_ad: 2007,
          names: ['Ravi Adhikari'],
        },
      ],
    });

    const dto = await service.commit(requestId, { acceptorId: anilAccountId });
    expect(dto.status).toBe('needs_review');
    expect(dto.reviewReason).toBe('DUPLICATE_CANDIDATE_FOUND');
    // Proposer DTO must never expose candidate details or scores
    expect((dto as unknown as Record<string, unknown>).reviewCandidateIds).toBeUndefined();
    expect((dto as unknown as Record<string, unknown>).matchScore).toBeUndefined();
    expect(executedSql.some((s) => s.includes('INSERT INTO persons'))).toBe(false);
    expect(analytics.record).not.toHaveBeenCalled();
  });

  it('re-checks G-13 rules 2-4, cycle, parent count < 2, and branch scope inside commit transaction', async () => {
    const cycleCase = makeCommitMocks({
      requestOverrides: { child_person_id: existingChildPersonId, child_account_id: null },
      childPersonOverrides: {
        id: existingChildPersonId,
        branch_id: branchId,
        generation: 5,
        gender: 'MALE',
        living_status: 'LIVING',
        birth_year_bs: 2064,
        birth_date_ad_text: '2007-05-10',
        profile_visibility: 'VERIFIED_COMMUNITY',
        is_archived: false,
        is_claimed: true,
        claimed_user_id: raviAccountId,
      },
      wouldCycle: true,
    });
    expect((await cycleCase.service.commit(requestId)).reviewReason).toBe('CYCLE_DETECTED');

    const tooManyParentsCase = makeCommitMocks({
      requestOverrides: { child_person_id: existingChildPersonId, child_account_id: null },
      childPersonOverrides: {
        id: existingChildPersonId,
        branch_id: branchId,
        generation: 5,
        gender: 'MALE',
        living_status: 'LIVING',
        birth_year_bs: 2064,
        birth_date_ad_text: '2007-05-10',
        profile_visibility: 'VERIFIED_COMMUNITY',
        is_archived: false,
        is_claimed: true,
        claimed_user_id: raviAccountId,
      },
      existingParents: [
        { parent_id: 'p1', gender: 'OTHER', parent_type: 'BIOLOGICAL' },
        { parent_id: 'p2', gender: 'FEMALE', parent_type: 'BIOLOGICAL' },
      ],
    });
    expect((await tooManyParentsCase.service.commit(requestId)).reviewReason).toBe('TOO_MANY_PARENTS');

    const branchDisabledCase = makeCommitMocks({
      mutualConsentBranches: new Set([otherBranchId]),
    });
    expect((await branchDisabledCase.service.commit(requestId)).reviewReason).toBe('BRANCH_NOT_ENABLED');

    const openClaimCase = makeCommitMocks({ openClaim: true });
    expect((await openClaimCase.service.commit(requestId)).reviewReason).toBe('OPEN_CONFLICT');
  });

  it('enforces verifier branch scope on getReviewCandidates', async () => {
    const { service } = makeCommitMocks();
    await expect(
      service.getReviewCandidates(
        { id: anilAccountId, roles: [Role.VERIFIED_MEMBER], roleAssignments: [{ role: Role.VERIFIED_MEMBER, branchId }] } as never,
        requestId,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});
