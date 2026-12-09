import { Role } from '@kashyap/contracts';
import {
  evaluateClearParentChildMatch,
  isParentAgeGapValid,
} from '../src/modules/genealogy/link-eligibility';
import {
  LINK_REQUEST_DAILY_LIMIT,
  LINK_REQUEST_OPEN_LIMIT,
  LinkExpiryPollerService,
  LinkService,
} from '../src/modules/genealogy/link.service';

describe('E3-3 Mutual-consent link requests & G-13 eligibility (unit)', () => {
  const branchId = '11111111-1111-4111-8111-111111111111';
  const otherBranchId = '22222222-2222-4222-8222-222222222222';
  const anilAccountId = '33333333-3333-4333-8333-333333333333';
  const anilPersonId = '44444444-4444-4444-8444-444444444444';
  const raviAccountId = '55555555-5555-4555-8555-555555555555';
  const mayaAccountId = '66666666-6666-4666-8666-666666666666';
  const outsiderAccountId = '77777777-7777-4777-8777-777777777777';
  const requestId = '88888888-8888-4888-8888-888888888888';

  describe('G-13 clear parent-child match rules (AC-GEN-06-5)', () => {
    const baseInput = {
      matchScore: 0.9,
      parentMatchSignals: 1,
      autoProposeThreshold: 0.8,
      parentDobAd: '1978-05-10',
      childDobAd: '2007-05-10',
      parentSex: 'MALE' as const,
      existingVerifiedParents: [] as Array<{ personId: string; sex: string; parentType: string }>,
      hasOpenConflict: false,
      parentBranchId: branchId,
      childBranchId: branchId,
      mutualConsentBranches: 'ALL' as const,
    };

    it('AC-GEN-06-5: rejects mutual consent and routes to review when parent is only 14 years older (G-13 rule 2)', () => {
      const res = evaluateClearParentChildMatch({
        ...baseInput,
        parentDobAd: '1993-05-11',
        childDobAd: '2007-05-10',
      });
      expect(res.eligible).toBe(false);
      expect(res.routeToReview).toBe(true);
      expect(res.reason).toBe('AGE_GAP_OUT_OF_RANGE');
      expect(isParentAgeGapValid('1993-05-11', '2007-05-10')).toBe(false);
    });

    it('accepts exact 15-year and 60-year day-precision boundaries', () => {
      expect(isParentAgeGapValid('1992-05-10', '2007-05-10')).toBe(true);
      expect(isParentAgeGapValid('1947-05-10', '2007-05-10')).toBe(true);
      expect(isParentAgeGapValid('1947-05-09', '2007-05-10')).toBe(false);
    });

    it('routes to review when match score is below threshold or lacks a parent signal (G-13 rule 1)', () => {
      expect(evaluateClearParentChildMatch({ ...baseInput, matchScore: 0.79 })).toMatchObject({
        eligible: false,
        routeToReview: true,
        reason: 'MATCH_SCORE_BELOW_THRESHOLD',
      });
      expect(evaluateClearParentChildMatch({ ...baseInput, parentMatchSignals: 0 })).toMatchObject({
        eligible: false,
        routeToReview: true,
        reason: 'MATCH_SCORE_BELOW_THRESHOLD',
      });
    });

    it('routes to review when child already has a verified parent of the same sex or >= 2 biological parents (G-13 rule 3)', () => {
      expect(
        evaluateClearParentChildMatch({
          ...baseInput,
          existingVerifiedParents: [{ personId: 'p1', sex: 'MALE', parentType: 'BIOLOGICAL' }],
        }),
      ).toMatchObject({
        eligible: false,
        routeToReview: true,
        reason: 'SAME_SEX_PARENT_EXISTS',
      });

      expect(
        evaluateClearParentChildMatch({
          ...baseInput,
          parentSex: 'OTHER',
          existingVerifiedParents: [
            { personId: 'p1', sex: 'MALE', parentType: 'BIOLOGICAL' },
            { personId: 'p2', sex: 'FEMALE', parentType: 'BIOLOGICAL' },
          ],
        }),
      ).toMatchObject({
        eligible: false,
        routeToReview: true,
        reason: 'TOO_MANY_PARENTS',
      });
    });

    it('routes to review when an open claim/request exists or branch is excluded (G-13 rules 4 & 5)', () => {
      expect(evaluateClearParentChildMatch({ ...baseInput, hasOpenConflict: true })).toMatchObject({
        eligible: false,
        routeToReview: true,
        reason: 'OPEN_CONFLICT',
      });

      expect(
        evaluateClearParentChildMatch({
          ...baseInput,
          mutualConsentBranches: new Set([otherBranchId]),
        }),
      ).toMatchObject({
        eligible: false,
        routeToReview: true,
        reason: 'BRANCH_NOT_ENABLED',
      });
    });
  });

  describe('LinkService guards & transitions', () => {
    function makeMocks(opts: {
      isKnownMinor?: (id: string) => Promise<boolean>;
      openCount?: number;
      dailyCount?: number;
      targetPerson?: Record<string, unknown> | null;
      callerAccount?: Record<string, unknown>;
      counterpartAccount?: Record<string, unknown>;
      requestRow?: Record<string, unknown> | null;
      issuerPersonId?: string | null;
    } = {}) {
      const queries: Array<{ sql: string; params: unknown[] }> = [];
      const callerAccount = opts.callerAccount ?? {
        id: raviAccountId,
        person_id: null,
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
      };
      const counterpartAccount = opts.counterpartAccount ?? {
        id: anilAccountId,
        person_id: anilPersonId,
        is_phone_verified: true,
        has_verified_email: false,
        is_active: true,
        is_suspended: false,
        deleted_at: null,
        unlinked_profile: {},
      };
      const targetPerson =
        opts.targetPerson === undefined
          ? {
              id: anilPersonId,
              branch_id: branchId,
              generation: 4,
              gender: 'MALE',
              living_status: 'LIVING',
              birth_date_ad_text: '1978-05-10',
              profile_visibility: 'PUBLIC',
              is_archived: false,
              is_claimed: true,
              claimed_user_id: anilAccountId,
            }
          : opts.targetPerson;

      const tx = {
        query: jest.fn(async (sql: string, params: unknown[] = []) => {
          queries.push({ sql, params });
          if (sql.includes('pg_advisory_xact_lock') || sql.includes('SET LOCAL lock_timeout')) return { rows: [] };
          if (sql.includes('FROM link_request_receipts')) return { rows: [] };
          if (sql.includes('FROM user_accounts u') && sql.includes('WHERE u.id = $1')) {
            const id = params[0];
            if (id === callerAccount.id) return { rows: [callerAccount] };
            if (id === counterpartAccount.id) return { rows: [counterpartAccount] };
            return { rows: [] };
          }
          if (sql.includes('FROM access_invites')) {
            return { rows: opts.issuerPersonId ? [{ issuer_person_id: opts.issuerPersonId }] : [] };
          }
          if (sql.includes('FROM persons') && sql.includes('WHERE id = $1')) {
            return { rows: targetPerson ? [targetPerson] : [] };
          }
          if (sql.includes('FROM person_names WHERE person_id')) {
            return { rows: [{ full_name: 'Anil Adhikari' }] };
          }
          if (sql.includes('FROM link_requests lr') && sql.includes('WHERE lr.id = $1')) {
            return { rows: opts.requestRow ? [opts.requestRow] : [] };
          }
          if (sql.includes('FROM link_requests') && sql.includes("status IN ('proposed', 'half_accepted', 'committing')")) {
            return { rows: [{ count: opts.openCount ?? 0 }] };
          }
          if (sql.includes('FROM link_requests') && sql.includes('created_at >= $2')) {
            return { rows: [{ count: opts.dailyCount ?? 0 }] };
          }
          if (sql.includes('INSERT INTO link_requests')) {
            return {
              rows: [
                {
                  id: requestId,
                  kind: 'parent_child',
                  parent_person_id: anilPersonId,
                  parent_account_id: anilAccountId,
                  child_person_id: null,
                  child_account_id: raviAccountId,
                  proposer_account_id: raviAccountId,
                  proposer_relation: 'PARENT_OF_ME',
                  parent_role: 'BIOLOGICAL',
                  parent_accepted_at: null,
                  child_accepted_at: null,
                  status: params[7] ?? 'proposed',
                  expires_at: new Date(Date.now() + 14 * 86400_000),
                  committed_edge_id: null,
                  created_person_id: null,
                  review_reason: params[8] ?? null,
                  created_at: new Date(),
                  updated_at: new Date(),
                },
              ],
            };
          }
          if (sql.includes('UPDATE link_requests')) {
            const base = opts.requestRow ?? {};
            return {
              rows: [
                {
                  ...base,
                  status: sql.includes("status = 'half_accepted'")
                    ? 'half_accepted'
                    : sql.includes("status = 'declined'")
                      ? 'declined'
                      : sql.includes("status = 'withdrawn'")
                        ? 'withdrawn'
                        : base.status,
                  updated_at: new Date(),
                },
              ],
            };
          }
          return { rows: [] };
        }),
      };

      const db = {
        query: jest.fn((sql: string, params: unknown[] = []) => tx.query(sql, params)),
        transaction: jest.fn(async (fn: (c: typeof tx) => Promise<unknown>) => fn(tx)),
      };
      const minorPolicy = {
        isKnownMinor: jest.fn(opts.isKnownMinor ?? (async () => false)),
      };
      const settings = {
        mutualConsentBranches: jest.fn(async () => 'ALL' as const),
        matchingAutoProposeThreshold: jest.fn(async () => 0.8),
      };
      const kinship = {
        distance: jest.fn(async () => null),
        distancesFrom: jest.fn(async () => new Map()),
      };
      const privacyEngine = {
        isRecordVisible: jest.fn(() => true),
      };
      const linkRepo = {
        acquireGraphMutationLock: jest.fn(async () => undefined),
        checkWouldCreateCycle: jest.fn(async () => false),
      };
      const users = {
        assignRole: jest.fn(async () => undefined),
      };
      const audit = {
        recordAuditIntent: jest.fn(async () => ({ id: 'outbox-1' })),
      };
      const analytics = {
        record: jest.fn(),
      };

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
      return { service, db, tx, minorPolicy, privacyEngine, audit, analytics, queries };
    }

    it('Invariant 1: rejects known minor via MinorPolicyService.isKnownMinor regardless of MIN_AGE_ENFORCEMENT_ENABLED', async () => {
      const { service, minorPolicy } = makeMocks({
        isKnownMinor: async (id) => id === mayaAccountId,
        callerAccount: {
          id: mayaAccountId,
          person_id: null,
          is_phone_verified: true,
          has_verified_email: false,
          is_active: true,
          is_suspended: false,
          deleted_at: null,
          unlinked_profile: {
            personalProfile: {
              fullName: 'Maya Adhikari',
              nameLanguage: 'en',
              birthDate: { calendar: 'AD', value: '2009-05-10' },
            },
          },
        },
      });

      await expect(
        service.propose(
          { id: mayaAccountId, roles: [Role.REGISTERED_USER] } as never,
          { targetPersonId: anilPersonId, relation: 'PARENT_OF_ME' },
        ),
      ).rejects.toMatchObject({ status: 403, response: { code: 'MINOR_NOT_ALLOWED' } });
      expect(minorPolicy.isKnownMinor).toHaveBeenCalledWith(mayaAccountId, expect.anything());
    });

    it('Invariant 1: rejects an account with no recorded DOB with 422 DOB_REQUIRED', async () => {
      const { service } = makeMocks({
        callerAccount: {
          id: raviAccountId,
          person_id: null,
          is_phone_verified: true,
          has_verified_email: false,
          is_active: true,
          is_suspended: false,
          deleted_at: null,
          unlinked_profile: {},
        },
      });

      await expect(
        service.propose(
          { id: raviAccountId, roles: [Role.REGISTERED_USER] } as never,
          { targetPersonId: anilPersonId, relation: 'PARENT_OF_ME' },
        ),
      ).rejects.toMatchObject({ status: 422, response: { code: 'DOB_REQUIRED' } });
    });

    it('Invariant 2 (AC-GEN-06-4): returns 422 PARENT_NOT_LINKED when parent side is unclaimed', async () => {
      const { service } = makeMocks({
        targetPerson: {
          id: anilPersonId,
          branch_id: branchId,
          generation: 4,
          gender: 'MALE',
          living_status: 'LIVING',
          birth_date_ad_text: '1978-05-10',
          profile_visibility: 'PUBLIC',
          is_archived: false,
          is_claimed: false,
          claimed_user_id: null,
        },
      });

      await expect(
        service.propose(
          { id: raviAccountId, roles: [Role.REGISTERED_USER] } as never,
          { targetPersonId: anilPersonId, relation: 'PARENT_OF_ME' },
        ),
      ).rejects.toMatchObject({ status: 422, response: { code: 'PARENT_NOT_LINKED' } });
    });

    it('Invariant 6: returns identical 404 for unknown or invisible targets and non-party requests', async () => {
      const missingMocks = makeMocks({ targetPerson: null });
      await expect(
        missingMocks.service.propose(
          { id: raviAccountId, roles: [Role.REGISTERED_USER] } as never,
          { targetPersonId: anilPersonId, relation: 'PARENT_OF_ME' },
        ),
      ).rejects.toMatchObject({ status: 404 });

      const hiddenMocks = makeMocks();
      hiddenMocks.privacyEngine.isRecordVisible.mockReturnValue(false);
      await expect(
        hiddenMocks.service.propose(
          { id: raviAccountId, roles: [Role.REGISTERED_USER] } as never,
          { targetPersonId: anilPersonId, relation: 'PARENT_OF_ME' },
        ),
      ).rejects.toMatchObject({ status: 404 });

      const nonPartyMocks = makeMocks({
        requestRow: {
          id: requestId,
          kind: 'parent_child',
          parent_person_id: anilPersonId,
          parent_account_id: anilAccountId,
          child_person_id: null,
          child_account_id: raviAccountId,
          proposer_account_id: raviAccountId,
          proposer_relation: 'PARENT_OF_ME',
          parent_role: 'BIOLOGICAL',
          status: 'proposed',
          expires_at: new Date(Date.now() + 86400_000),
        },
      });
      await expect(
        nonPartyMocks.service.accept({ id: outsiderAccountId, roles: [Role.VERIFIED_MEMBER] } as never, requestId),
      ).rejects.toMatchObject({ status: 404 });
    });

    it('Invariant 6: enforces open and daily proposal rate limits (429)', async () => {
      const openCap = makeMocks({ openCount: LINK_REQUEST_OPEN_LIMIT });
      await expect(
        openCap.service.propose(
          { id: raviAccountId, roles: [Role.REGISTERED_USER] } as never,
          { targetPersonId: anilPersonId, relation: 'PARENT_OF_ME' },
        ),
      ).rejects.toMatchObject({ status: 429 });

      const dailyCap = makeMocks({ dailyCount: LINK_REQUEST_DAILY_LIMIT });
      await expect(
        dailyCap.service.propose(
          { id: raviAccountId, roles: [Role.REGISTERED_USER] } as never,
          { targetPersonId: anilPersonId, relation: 'PARENT_OF_ME' },
        ),
      ).rejects.toMatchObject({ status: 429 });
    });

    it('enforces 409 on invalid state transitions and non-proposer withdraw', async () => {
      const declinedMocks = makeMocks({
        requestRow: {
          id: requestId,
          kind: 'parent_child',
          parent_person_id: anilPersonId,
          parent_account_id: anilAccountId,
          child_person_id: null,
          child_account_id: raviAccountId,
          proposer_account_id: raviAccountId,
          proposer_relation: 'PARENT_OF_ME',
          parent_role: 'BIOLOGICAL',
          parent_accepted_at: null,
          child_accepted_at: null,
          status: 'declined',
          expires_at: new Date(Date.now() + 86400_000),
        },
      });
      await expect(
        declinedMocks.service.accept({ id: anilAccountId, roles: [Role.VERIFIED_MEMBER] } as never, requestId),
      ).rejects.toMatchObject({ status: 409 });

      const doubleAcceptMocks = makeMocks({
        requestRow: {
          id: requestId,
          kind: 'parent_child',
          parent_person_id: anilPersonId,
          parent_account_id: anilAccountId,
          child_person_id: null,
          child_account_id: raviAccountId,
          proposer_account_id: raviAccountId,
          proposer_relation: 'PARENT_OF_ME',
          parent_role: 'BIOLOGICAL',
          parent_accepted_at: null,
          child_accepted_at: new Date(),
          status: 'half_accepted',
          expires_at: new Date(Date.now() + 86400_000),
        },
      });
      await expect(
        doubleAcceptMocks.service.accept({ id: raviAccountId, roles: [Role.REGISTERED_USER] } as never, requestId),
      ).rejects.toMatchObject({ status: 409 });

      const withdrawByCounterpart = makeMocks({
        requestRow: {
          id: requestId,
          kind: 'parent_child',
          parent_person_id: anilPersonId,
          parent_account_id: anilAccountId,
          child_person_id: null,
          child_account_id: raviAccountId,
          proposer_account_id: raviAccountId,
          proposer_relation: 'PARENT_OF_ME',
          parent_role: 'BIOLOGICAL',
          parent_accepted_at: null,
          child_accepted_at: null,
          status: 'proposed',
          expires_at: new Date(Date.now() + 86400_000),
        },
      });
      await expect(
        withdrawByCounterpart.service.withdraw({ id: anilAccountId, roles: [Role.VERIFIED_MEMBER] } as never, requestId),
      ).rejects.toMatchObject({ status: 403 });
    });

    it('AC-GEN-06-7: LinkExpiryPollerService expires due requests and inserts neutral inbox items for both sides', async () => {
      const queries: string[] = [];
      const tx = {
        query: jest.fn(async (sql: string) => {
          queries.push(sql);
          if (sql.includes('FROM link_requests lr')) {
            return {
              rows: [
                {
                  id: requestId,
                  status: 'half_accepted',
                  parent_account_id: anilAccountId,
                  child_account_id: raviAccountId,
                  linked_child_account_id: null,
                },
              ],
            };
          }
          return { rows: [] };
        }),
      };
      const db = { transaction: jest.fn(async (fn: (c: typeof tx) => Promise<unknown>) => fn(tx)) };
      const audit = { recordAuditIntent: jest.fn(async () => ({ id: 'outbox-exp-1' })) };
      const poller = new LinkExpiryPollerService(db as never, audit as never);
      const count = await poller.expireDueRequests(new Date('2026-12-25T00:00:00.000Z'));

      expect(count).toBe(1);
      expect(audit.recordAuditIntent).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'LINK_REQUEST_EXPIRED', entityType: 'LINK_REQUEST', entityId: requestId }),
        tx,
      );
      expect(queries.some((q) => q.includes('INSERT INTO notification_inbox'))).toBe(true);
    });
  });
});
