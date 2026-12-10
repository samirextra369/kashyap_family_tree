import { ForbiddenException } from '@nestjs/common';
import { Role } from '@kashyap/contracts';
import { selectLinkSample } from '../src/modules/genealogy/link-eligibility';
import {
  LinkSampleEscalationPollerService,
  LinkSampleReviewService,
} from '../src/modules/genealogy/link-sample-review.service';

describe('E3-5 Link sample selection, independence, escalation & revert (unit)', () => {
  const branch1Id = '11111111-1111-4111-8111-111111111111';
  const branch2Id = '22222222-2222-4222-8222-222222222222';
  const parentAccountId = '33333333-3333-4333-8333-333333333333';
  const parentPersonId = '44444444-4444-4444-8444-444444444444';
  const childAccountId = '55555555-5555-4555-8555-555555555555';
  const childPersonId = '66666666-6666-4666-8666-666666666666';
  const verifierAccountId = '77777777-7777-4777-8777-777777777777';
  const verifierPersonId = '88888888-8888-4888-8888-888888888888';
  const requestId = '99999999-9999-4999-8999-999999999999';
  const sampleId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const claimId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const grantedRoleId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

  describe('AC-GEN-06-8: post-hoc sampling selector (table-driven over all 5 triggers + pilot)', () => {
    const now = new Date('2026-12-10T12:00:00.000Z');
    const oldDate = new Date('2026-10-01T12:00:00.000Z'); // 70 days old
    const exact30DaysAgo = new Date(now.getTime() - 30 * 86_400_000);
    const under30DaysAgo = new Date(now.getTime() - 29 * 86_400_000);

    const baseInput = {
      gaSamplingEnabled: true,
      matchScore: 0.95,
      autoProposeThreshold: 0.8,
      parentBranchId: branch1Id,
      childBranchId: branch1Id,
      parentAccountCreatedAt: oldDate,
      childAccountCreatedAt: oldDate,
      now,
      randomRoll: 0.99,
    };

    const cases: Array<{
      name: string;
      overrides: Partial<typeof baseInput>;
      expected: { sampled: boolean; sampleRate: number; sampleReason: string | null };
    }> = [
      {
        name: 'Pilot mode keeps 100% sampling even when GA roll misses and no triggers fire',
        overrides: { gaSamplingEnabled: false, randomRoll: 0.99 },
        expected: { sampled: true, sampleRate: 1, sampleReason: 'pilot_100_percent' },
      },
      {
        name: 'Trigger 1 (GA 20% random hit): randomRoll < 0.20 samples at 0.2 rate',
        overrides: { randomRoll: 0.19 },
        expected: { sampled: true, sampleRate: 0.2, sampleReason: 'ga_random_20_percent' },
      },
      {
        name: 'GA random miss: randomRoll = 0.20 with no deterministic triggers is not sampled',
        overrides: { randomRoll: 0.2 },
        expected: { sampled: false, sampleRate: 0.2, sampleReason: null },
      },
      {
        name: 'Trigger 2 (score within 0.1 of threshold, lower boundary 0.70 vs 0.80)',
        overrides: { matchScore: 0.7 },
        expected: { sampled: true, sampleRate: 1, sampleReason: 'ga_score_near_threshold' },
      },
      {
        name: 'Trigger 2 (score within 0.1 of threshold, upper boundary 0.90 vs 0.80)',
        overrides: { matchScore: 0.9 },
        expected: { sampled: true, sampleRate: 1, sampleReason: 'ga_score_near_threshold' },
      },
      {
        name: 'Score outside 0.1 of threshold (0.69 vs 0.80) does not trigger',
        overrides: { matchScore: 0.69 },
        expected: { sampled: false, sampleRate: 0.2, sampleReason: null },
      },
      {
        name: 'Trigger 3 (cross-branch parent): parentBranchId !== childBranchId samples 100%',
        overrides: { childBranchId: branch2Id },
        expected: { sampled: true, sampleRate: 1, sampleReason: 'ga_cross_branch_parent' },
      },
      {
        name: 'Trigger 4 (parent account < 30 days old): 29 days old samples 100%',
        overrides: { parentAccountCreatedAt: under30DaysAgo },
        expected: { sampled: true, sampleRate: 1, sampleReason: 'ga_new_account_parent' },
      },
      {
        name: 'Parent account exactly 30 days old does not trigger',
        overrides: { parentAccountCreatedAt: exact30DaysAgo },
        expected: { sampled: false, sampleRate: 0.2, sampleReason: null },
      },
      {
        name: 'Trigger 5 (child account < 30 days old): 29 days old samples 100%',
        overrides: { childAccountCreatedAt: under30DaysAgo },
        expected: { sampled: true, sampleRate: 1, sampleReason: 'ga_new_account_child' },
      },
      {
        name: 'Child account exactly 30 days old does not trigger',
        overrides: { childAccountCreatedAt: exact30DaysAgo },
        expected: { sampled: false, sampleRate: 0.2, sampleReason: null },
      },
    ];

    it.each(cases)('$name', ({ overrides, expected }) => {
      expect(selectLinkSample({ ...baseInput, ...overrides })).toEqual(expected);
    });
  });

  function makeReviewMocks(opts: {
    sampleStatus?: string;
    sampleBranchId?: string | null;
    isNewcomer?: boolean;
    callerPersonId?: string | null;
    kinshipDistanceToParent?: number | null;
    kinshipDistanceToChild?: number | null;
    proposerAccountId?: string;
    hasOtherClaim?: boolean;
    hasOtherLink?: boolean;
    grantedVerifiedRoleId?: string | null;
  } = {}) {
    const executedSql: string[] = [];
    const sampleRow = {
      id: sampleId,
      link_request_id: requestId,
      branch_id: opts.sampleBranchId === undefined ? branch1Id : opts.sampleBranchId,
      sample_rate: '1.0000',
      sample_reason: 'pilot_100_percent',
      status: opts.sampleStatus ?? 'pending',
      review_deadline_at: new Date('2026-12-17T10:00:00Z'),
      escalated_at: opts.sampleStatus === 'escalated' ? new Date('2026-12-17T10:05:00Z') : null,
      reviewed_by: null,
      reviewed_at: null,
      decision_reason: null,
      created_at: new Date('2026-12-10T10:00:00Z'),
      updated_at: new Date('2026-12-10T10:00:00Z'),
    };
    const linkRequestRow = {
      id: requestId,
      kind: 'parent_child',
      parent_person_id: parentPersonId,
      parent_account_id: parentAccountId,
      child_person_id: opts.isNewcomer === false ? childPersonId : null,
      child_account_id: opts.isNewcomer === false ? null : childAccountId,
      proposer_account_id: opts.proposerAccountId ?? childAccountId,
      proposer_relation: 'PARENT_OF_ME',
      parent_role: 'BIOLOGICAL',
      parent_accepted_at: new Date('2026-12-10T10:00:00Z'),
      child_accepted_at: new Date('2026-12-10T09:00:00Z'),
      status: 'committed',
      expires_at: new Date('2026-12-24T09:00:00Z'),
      committed_edge_id: 'edge-1',
      created_person_id: opts.isNewcomer === false ? null : childPersonId,
      granted_verified_role_id: opts.grantedVerifiedRoleId === undefined ? grantedRoleId : opts.grantedVerifiedRoleId,
      match_score: '0.92',
      review_reason: null,
      review_candidate_ids: null,
      review_candidates: null,
      decided_by: null,
      decided_at: null,
      created_at: new Date('2026-12-10T09:00:00Z'),
      updated_at: new Date('2026-12-10T10:00:00Z'),
      linked_child_account_id: childAccountId,
    };

    const tx = {
      query: jest.fn(async (sql: string, params: unknown[] = []) => {
        executedSql.push(sql);
        if (sql.includes('FROM link_samples ls') && sql.includes('WHERE ls.id = $1')) {
          return { rows: [sampleRow] };
        }
        if (sql.includes('FROM link_requests lr') && sql.includes('WHERE lr.id = $1')) {
          return { rows: [linkRequestRow] };
        }
        if (sql.includes('SELECT person_id FROM user_accounts WHERE id = $1')) {
          return { rows: [{ person_id: opts.callerPersonId === undefined ? verifierPersonId : opts.callerPersonId }] };
        }
        if (sql.includes('UPDATE link_samples') && sql.includes('RETURNING *')) {
          return {
            rows: [
              {
                ...sampleRow,
                status: sql.includes("'kept'") ? 'kept' : 'reverted',
                reviewed_by: params[1],
                decision_reason: params[3] ?? null,
              },
            ],
          };
        }
        if (sql.includes('FROM profile_claims') && sql.includes('has_other_claim')) {
          return {
            rows: [
              {
                has_other_claim: Boolean(opts.hasOtherClaim),
                has_other_link: Boolean(opts.hasOtherLink),
              },
            ],
          };
        }
        if (sql.includes('DELETE FROM user_roles')) {
          return { rowCount: 1, rows: [] };
        }
        if (sql.includes('UPDATE profile_claims')) {
          return { rowCount: 1, rows: [{ id: claimId }] };
        }
        if (sql.includes('UPDATE persons')) {
          return { rowCount: 1, rows: [{ id: childPersonId }] };
        }
        return { rows: [], rowCount: 1 };
      }),
    };

    const db = {
      query: jest.fn((sql: string, params: unknown[] = []) => tx.query(sql, params)),
      transaction: jest.fn(async (fn: (c: typeof tx) => Promise<unknown>) => fn(tx)),
    };
    const audit = { recordAuditIntent: jest.fn(async () => ({ id: 'outbox-rev-1' })) };
    const linkRepo = {
      removeParentLink: jest.fn(async () => true),
    };
    const kinship = {
      distance: jest.fn(async (_from: string | undefined, to: string) => {
        if (to === parentPersonId) return opts.kinshipDistanceToParent ?? null;
        if (to === childPersonId) return opts.kinshipDistanceToChild ?? null;
        return null;
      }),
      distancesFrom: jest.fn(async () => new Map()),
    };

    const service = new LinkSampleReviewService(db as never, audit as never, linkRepo as never, kinship as never);
    return { service, tx, executedSql, audit, linkRepo, kinship };
  }

  const independentVerifier = {
    id: verifierAccountId,
    phoneNumber: '+9779847000099',
    roles: [Role.BRANCH_VERIFIER],
    branchIds: [branch1Id],
    roleAssignments: [{ role: Role.BRANCH_VERIFIER, branchId: branch1Id }],
    sessionId: 'sess-1',
    personId: verifierPersonId,
  };

  describe('07 §2 Reviewer independence rule', () => {
    it('blocks a reviewer who is either party or proposer/acceptor with 403 and a neutral code', async () => {
      const { service } = makeReviewMocks({ callerPersonId: parentPersonId });
      await expect(
        service.decideSample(
          { ...independentVerifier, id: parentAccountId, personId: parentPersonId },
          sampleId,
          { decision: 'keep' },
        ),
      ).rejects.toMatchObject({
        status: 403,
        response: expect.objectContaining({ code: 'REVIEWER_INDEPENDENCE_VIOLATION' }),
      });

      const { service: svc2 } = makeReviewMocks({ proposerAccountId: verifierAccountId });
      await expect(service.decideSample(independentVerifier, sampleId, { decision: 'revert' })).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      await expect(svc2.decideSample(independentVerifier, sampleId, { decision: 'keep' })).rejects.toMatchObject({
        status: 403,
        response: expect.objectContaining({ code: 'REVIEWER_INDEPENDENCE_VIOLATION' }),
      });
    });

    it('blocks a reviewer within verified kinship distance <= 1 of either party with 403 neutral code', async () => {
      const { service: nearParent } = makeReviewMocks({ kinshipDistanceToParent: 1 });
      await expect(nearParent.decideSample(independentVerifier, sampleId, { decision: 'keep' })).rejects.toMatchObject({
        status: 403,
        response: expect.objectContaining({ code: 'REVIEWER_INDEPENDENCE_VIOLATION' }),
      });

      const { service: nearChild } = makeReviewMocks({ kinshipDistanceToChild: 1 });
      await expect(nearChild.decideSample(independentVerifier, sampleId, { decision: 'revert' })).rejects.toMatchObject({
        status: 403,
        response: expect.objectContaining({ code: 'REVIEWER_INDEPENDENCE_VIOLATION' }),
      });
    });

    it('blocks branch verifier from another branch or on an escalated sample', async () => {
      const { service: otherBranch } = makeReviewMocks({ sampleBranchId: branch2Id });
      await expect(otherBranch.decideSample(independentVerifier, sampleId, { decision: 'keep' })).rejects.toBeInstanceOf(
        ForbiddenException,
      );

      const { service: escalated } = makeReviewMocks({ sampleStatus: 'escalated' });
      await expect(escalated.decideSample(independentVerifier, sampleId, { decision: 'keep' })).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });
  });

  describe('AC-REV-1: revert transaction paths', () => {
    it('newcomer revert archives edge via removeParentLink, revokes claim, archives Person with link_reverted, unlinks account, removes commit-granted VERIFIED_MEMBER, writes 1 audit & 2 neutral inbox items', async () => {
      const { service, executedSql, linkRepo, audit } = makeReviewMocks({ isNewcomer: true });
      const result = await service.decideSample(independentVerifier, sampleId, {
        decision: 'revert',
        reason: 'Parent mismatch',
      });

      expect(result).toMatchObject({
        linkRequestStatus: 'reverted',
        edgeArchived: true,
        personArchived: true,
        claimRevoked: true,
        verifiedRoleRemoved: true,
      });
      expect(linkRepo.removeParentLink).toHaveBeenCalledWith(parentPersonId, childPersonId, expect.anything());
      expect(executedSql.some((s) => s.includes('UPDATE profile_claims') && s.includes("'REVOKED'"))).toBe(true);
      expect(executedSql.some((s) => s.includes('UPDATE persons') && s.includes("'link_reverted'"))).toBe(true);
      expect(executedSql.some((s) => s.includes('UPDATE user_accounts') && s.includes('person_id = NULL'))).toBe(true);
      expect(executedSql.some((s) => s.includes('DELETE FROM user_roles'))).toBe(true);
      expect(executedSql.filter((s) => s.includes('INSERT INTO notification_inbox'))).toHaveLength(2);
      expect(audit.recordAuditIntent).toHaveBeenCalledTimes(1);
      expect(audit.recordAuditIntent).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'LINK_REQUEST_REVERTED', entityType: 'LINK_REQUEST', entityId: requestId }),
        expect.anything(),
      );
    });

    it('keeps VERIFIED_MEMBER role if account holds it from another source', async () => {
      const { service, executedSql } = makeReviewMocks({
        isNewcomer: true,
        hasOtherClaim: true,
      });
      const result = await service.decideSample(independentVerifier, sampleId, {
        decision: 'revert',
        reason: 'Wrong link',
      });
      expect(result.verifiedRoleRemoved).toBe(false);
      expect(executedSql.some((s) => s.includes('DELETE FROM user_roles'))).toBe(false);
    });

    it('linked<->linked revert archives only the edge without archiving Person or revoking claim', async () => {
      const { service, executedSql, linkRepo, audit } = makeReviewMocks({ isNewcomer: false });
      const result = await service.decideSample(independentVerifier, sampleId, {
        decision: 'revert',
        reason: 'Incorrect parent-child pair',
      });

      expect(result).toMatchObject({
        linkRequestStatus: 'reverted',
        edgeArchived: true,
        personArchived: false,
        claimRevoked: false,
        verifiedRoleRemoved: false,
      });
      expect(linkRepo.removeParentLink).toHaveBeenCalledWith(parentPersonId, childPersonId, expect.anything());
      expect(executedSql.some((s) => s.includes('UPDATE persons'))).toBe(false);
      expect(executedSql.some((s) => s.includes('UPDATE profile_claims'))).toBe(false);
      expect(executedSql.some((s) => s.includes('UPDATE user_accounts'))).toBe(false);
      expect(audit.recordAuditIntent).toHaveBeenCalledTimes(1);
    });
  });

  describe('AC-GEN-06-9: overdue sample escalation poller', () => {
    it('escalates overdue pending samples using SKIP LOCKED, writes 1 audit each, and never touches edges or link_requests', async () => {
      const executedSql: string[] = [];
      const tx = {
        query: jest.fn(async (sql: string) => {
          executedSql.push(sql);
          if (sql.includes('FROM link_samples ls') && sql.includes('FOR UPDATE OF ls SKIP LOCKED')) {
            return {
              rows: [
                {
                  id: sampleId,
                  link_request_id: requestId,
                  branch_id: branch1Id,
                  status: 'pending',
                  review_deadline_at: new Date('2026-12-10T00:00:00Z'),
                },
              ],
            };
          }
          if (sql.includes('UPDATE link_samples')) {
            return {
              rows: [
                {
                  id: sampleId,
                  link_request_id: requestId,
                  branch_id: branch1Id,
                  status: 'escalated',
                  review_deadline_at: new Date('2026-12-10T00:00:00Z'),
                },
              ],
            };
          }
          return { rows: [], rowCount: 1 };
        }),
      };
      const db = {
        transaction: jest.fn(async (fn: (c: typeof tx) => Promise<unknown>) => fn(tx)),
      };
      const audit = { recordAuditIntent: jest.fn(async () => ({ id: 'outbox-esc-1' })) };
      const poller = new LinkSampleEscalationPollerService(db as never, audit as never);

      const count = await poller.escalateOverdueSamples(new Date('2026-12-10T12:00:00Z'));
      expect(count).toBe(1);
      expect(executedSql.some((s) => s.includes('FOR UPDATE OF ls SKIP LOCKED'))).toBe(true);
      expect(executedSql.some((s) => s.includes("status = 'escalated'"))).toBe(true);
      expect(executedSql.some((s) => s.includes('parent_links') || s.includes('UPDATE link_requests'))).toBe(false);
      expect(audit.recordAuditIntent).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'LINK_SAMPLE_ESCALATED', entityType: 'LINK_SAMPLE', entityId: sampleId }),
        expect.anything(),
      );
    });
  });
});
