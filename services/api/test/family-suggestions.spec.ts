import { BadRequestException, HttpStatus } from '@nestjs/common';
import { ErrorCode, Gender, LivingStatus, Role } from '@kashyap/contracts';
import { loadAppConfig } from '../src/platform/config/app-config';
import { GenealogyService } from '../src/modules/genealogy/genealogy.service';
import { FamilySuggestionsService, NO_FAMILY_SUGGESTIONS_MESSAGE } from '../src/modules/genealogy/family-suggestions.service';
import { FamilySuggestionsIpThrottleGuard } from '../src/modules/genealogy/family-suggestions-throttle.guard';

describe('E3-2 Find my family & createPerson duplicate privacy (unit)', () => {
  const issuerPersonId = '11111111-1111-4111-8111-111111111111';
  const accountId = '22222222-2222-4222-8222-222222222222';
  const branchId = '33333333-3333-4333-8333-333333333333';

  function buildMocks(overrides: {
    issuerPersonId?: string | null;
    account?: Record<string, unknown>;
    distances?: Map<string, number>;
    candidates?: Array<Record<string, unknown>>;
    dailyCount?: number;
  } = {}) {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const dailyCount = overrides.dailyCount ?? 0;

    const tx = {
      query: jest.fn(async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
        if (sql.includes('FROM family_suggestion_queries')) return { rows: [{ count: dailyCount }] };
        if (sql.includes('INSERT INTO family_suggestion_queries')) return { rows: [] };
        if (sql.includes('FROM person_names n') && sql.includes('JOIN persons p')) {
          return { rows: overrides.candidates ?? [] };
        }
        if (sql.includes('FROM parent_links pl')) return { rows: [] };
        return { rows: [] };
      }),
    };

    const db = {
      query: jest.fn(async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        if (sql.includes('FROM user_accounts')) {
          return {
            rows: [
              overrides.account ?? {
                id: accountId,
                person_id: null,
                preferred_language: 'en',
                is_active: true,
                is_suspended: false,
                deleted_at: null,
                unlinked_profile: {
                  personalProfile: {
                    fullName: 'Ravi Adhikari',
                    nameLanguage: 'en',
                    birthDate: { calendar: 'AD', value: '2007-05-10' },
                    fatherName: 'Anil Adhikari',
                    motherName: 'Sita Adhikari',
                  },
                },
              },
            ],
          };
        }
        if (sql.includes('FROM access_invites')) {
          const issuer = overrides.issuerPersonId === undefined ? issuerPersonId : overrides.issuerPersonId;
          return { rows: issuer ? [{ issuer_person_id: issuer }] : [] };
        }
        return { rows: [] };
      }),
      transaction: jest.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
    };

    const kinship = {
      distancesFrom: jest.fn(async () => overrides.distances ?? new Map([[issuerPersonId, 0]])),
      distance: jest.fn(),
    };

    const auditOutbox = {
      recordAuditIntent: jest.fn(async () => ({ id: 'audit-1' })),
    };

    const service = new FamilySuggestionsService(db as never, kinship as never, auditOutbox as never);
    return { service, db, tx, kinship, auditOutbox, queries };
  }

  it('rejects empty or whitespace queries with 400 QUERY_REQUIRED without running kinship/table scans (M-12)', async () => {
    const { service, kinship } = buildMocks();
    await expect(
      service.getSuggestions({ id: accountId, roles: [Role.REGISTERED_USER] } as never, { query: '   ' }, 'corr-m12'),
    ).rejects.toMatchObject({
      status: 400,
      response: { errorCode: 'QUERY_REQUIRED' },
    });
    expect(kinship.distancesFrom).not.toHaveBeenCalled();
  });

  it('returns neutral empty state when the account has no access-invite issuer (D-11 default)', async () => {
    const { service, kinship } = buildMocks({ issuerPersonId: null });
    const res = await service.getSuggestions(
      { id: accountId, roles: [Role.REGISTERED_USER] } as never,
      { query: 'Anil Adhikari' },
      'corr-no-issuer',
    );
    expect(res).toEqual({
      items: [],
      message: NO_FAMILY_SUGGESTIONS_MESSAGE,
    });
    expect(kinship.distancesFrom).not.toHaveBeenCalled();
  });

  it('bounds kinship search to distance <= 6, caps at 5, returns only 07 §4 fields, and omits scores/signals', async () => {
    const ids = Array.from({ length: 7 }, (_, i) => `44444444-4444-4444-8444-44444444440${i + 1}`);
    const distances = new Map<string, number>([[issuerPersonId, 0], ...ids.map((id, idx) => [id, idx === 6 ? 6 : 1] as [string, number])]);
    const candidates = ids.map((id, idx) => ({
      person_id: id,
      generation: 3 + (idx % 2),
      branch_id: branchId,
      branch_name_nepali: 'कास्की शाखा',
      branch_name_english: 'Kaski Branch',
      gender: 'MALE',
      living_status: 'LIVING',
      birth_year_bs: 2035,
      birth_year_ad: 1978,
      birth_date_ad: '1978-05-10',
      is_claimed: true,
      claimed_user_id: `55555555-5555-4555-8555-55555555550${idx + 1}`,
      names: [
        { language: 'en', full_name: 'Anil Adhikari', is_primary: true },
        { language: 'ne', full_name: 'अनिल अधिकारी', is_primary: true },
      ],
    }));

    const { service, kinship, auditOutbox } = buildMocks({ distances, candidates });
    const res = await service.getSuggestions(
      { id: accountId, roles: [Role.REGISTERED_USER] } as never,
      { query: 'Anil Adhikari', language: 'ne' },
      'corr-cap-5',
    );

    expect(kinship.distancesFrom).toHaveBeenCalledWith(issuerPersonId, 6, expect.anything());
    expect(res.items).toHaveLength(5);
    expect(res.message).toBeUndefined();
    for (const item of res.items) {
      expect(Object.keys(item).sort()).toEqual(['branchId', 'branchName', 'displayName', 'generation', 'id']);
      expect(item.displayName).toBe('अनिल अधिकारी');
      expect(item.branchName).toBe('कास्की शाखा');
      expect(item).not.toHaveProperty('score');
      expect(item).not.toHaveProperty('signals');
      expect(item).not.toHaveProperty('birthDate');
      expect(item).not.toHaveProperty('birthYearBs');
      expect(item).not.toHaveProperty('claimedByUserId');
    }
    expect(auditOutbox.recordAuditIntent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'FAMILY_SUGGESTIONS_QUERIED',
        newValue: expect.objectContaining({ correlationId: 'corr-cap-5', resultCount: 5 }),
      }),
      expect.anything(),
    );
    const auditPayload = JSON.stringify(auditOutbox.recordAuditIntent.mock.calls[0]);
    expect(auditPayload).not.toContain('Anil Adhikari');
  });

  it('enforces role=father filters (linked account, MALE, 15-60 years older)', async () => {
    const validFatherId = '66666666-6666-4666-8666-666666666601';
    const tooYoungId = '66666666-6666-4666-8666-666666666602';
    const tooOldId = '66666666-6666-4666-8666-666666666603';
    const unlinkedId = '66666666-6666-4666-8666-666666666604';
    const wrongSexId = '66666666-6666-4666-8666-666666666605';
    const distances = new Map([
      [validFatherId, 0],
      [tooYoungId, 1],
      [tooOldId, 1],
      [unlinkedId, 1],
      [wrongSexId, 1],
    ]);

    const mk = (id: string, overrides: Record<string, unknown>) => ({
      person_id: id,
      generation: 3,
      branch_id: branchId,
      branch_name_nepali: 'कास्की',
      branch_name_english: 'Kaski',
      gender: 'MALE',
      living_status: 'LIVING',
      birth_year_bs: 2035,
      birth_year_ad: 1978,
      birth_date_ad: '1978-05-10',
      is_claimed: true,
      claimed_user_id: `77777777-7777-4777-8777-${id.slice(-12)}`,
      names: [{ language: 'en', full_name: 'Anil Adhikari', is_primary: true }],
      ...overrides,
    });

    const { service } = buildMocks({
      distances,
      candidates: [
        mk(validFatherId, { birth_date_ad: '1978-05-10', birth_year_ad: 1978 }), // 29 yrs older
        mk(tooYoungId, { birth_date_ad: '1993-05-10', birth_year_ad: 1993 }), // 14 yrs older
        mk(tooOldId, { birth_date_ad: '1945-05-10', birth_year_ad: 1945 }), // 62 yrs older
        mk(unlinkedId, { is_claimed: false, claimed_user_id: null }),
        mk(wrongSexId, { gender: 'FEMALE' }),
      ],
    });

    const res = await service.getSuggestions(
      { id: accountId, roles: [Role.REGISTERED_USER] } as never,
      { role: 'father', language: 'en' },
      'corr-father',
    );
    expect(res.items.map((i) => i.id)).toEqual([validFatherId]);
  });

  it('returns neutral 429 after 30 queries per account per NPT day', async () => {
    const { service } = buildMocks({ dailyCount: 30 });
    await expect(
      service.getSuggestions({ id: accountId, roles: [Role.REGISTERED_USER] } as never, { query: 'Anil' }, 'corr-31'),
    ).rejects.toMatchObject({
      status: HttpStatus.TOO_MANY_REQUESTS,
      response: { errorCode: ErrorCode.RATE_LIMIT_EXCEEDED },
    });
  });

  it('enforces per-IP rate limit in FamilySuggestionsIpThrottleGuard with neutral 429 and Retry-After', async () => {
    const config = loadAppConfig({ NODE_ENV: 'production', JWT_SECRET: 'x'.repeat(32), DATABASE_URL: 'postgresql://u:p@h/d', THROTTLE_LIMIT: '2' });
    const guard = new FamilySuggestionsIpThrottleGuard(config);
    const headers: Record<string, string> = {};
    const makeCtx = (ip: string) =>
      ({
        getType: () => 'http',
        switchToHttp: () => ({
          getRequest: () => ({ ip, socket: { remoteAddress: ip } }),
          getResponse: () => ({
            setHeader: (k: string, v: string) => {
              headers[k] = v;
            },
          }),
        }),
      }) as never;

    expect(await guard.canActivate(makeCtx('198.51.100.10'))).toBe(true);
    expect(await guard.canActivate(makeCtx('198.51.100.10'))).toBe(true);
    await expect(guard.canActivate(makeCtx('198.51.100.10'))).rejects.toMatchObject({
      status: HttpStatus.TOO_MANY_REQUESTS,
      response: { errorCode: ErrorCode.RATE_LIMIT_EXCEEDED },
    });
    expect(Number(headers['Retry-After'])).toBeGreaterThan(0);
    // Different IP still succeeds
    expect(await guard.canActivate(makeCtx('198.51.100.11'))).toBe(true);
  });

  it('createPerson duplicate stop returns only visible candidates without scores, and hides hidden matches with neutral message', async () => {
    const hiddenId = '88888888-8888-4888-8888-888888888801';
    const visibleId = '88888888-8888-4888-8888-888888888802';
    const makeSummary = (id: string, name: string) => ({
      id,
      primaryNameNepali: name,
      primaryNameEnglish: name,
      gender: Gender.MALE,
      livingStatus: LivingStatus.LIVING,
      generation: 4,
      branchId,
      branchName: 'कास्की',
      isClaimed: false,
    });

    const evaluateProposedPerson = jest.fn(async (_dto, _viewer, _client, options?: { scope?: string }) => {
      if (options?.scope === 'system') {
        return [
          { person: makeSummary(hiddenId, 'Secret Relative'), score: 0.95, signals: { reasons: ['Exact match'] } },
          { person: makeSummary(visibleId, 'Visible Relative'), score: 0.85, signals: { reasons: ['Exact match'] } },
        ];
      }
      return [{ person: makeSummary(visibleId, 'Visible Relative'), score: 0.85, signals: { reasons: ['Exact match'] } }];
    });

    const mockTx = { query: jest.fn(async () => ({ rows: [] })) };
    const db = {
      query: jest.fn(async (sql: string) => (sql.includes('FROM branches') ? { rows: [{ id: branchId }] } : { rows: [] })),
      transaction: jest.fn(async (fn: (c: typeof mockTx) => Promise<unknown>) => fn(mockTx)),
    };
    const linkRepo = { acquireGraphMutationLock: jest.fn(async () => undefined) };
    const privacyEngine = { isAuthorizedAdmin: jest.fn(() => true) };

    const service = new GenealogyService(
      {} as never,
      linkRepo as never,
      db as never,
      {} as never,
      privacyEngine as never,
      { evaluateProposedPerson } as never,
    );

    const dto = {
      branchId,
      generation: 4,
      gender: Gender.MALE,
      livingStatus: LivingStatus.LIVING,
      names: [{ language: 'en' as const, firstName: 'Visible', lastName: 'Relative', fullName: 'Visible Relative', isPrimary: true }],
      justificationReason: 'Valid administrative creation reason for test',
    };
    const actor = { id: accountId, roles: [Role.BRANCH_ADMIN], branchId, branchIds: [branchId] };

    let thrown: BadRequestException | undefined;
    try {
      await service.createPerson(dto, actor);
    } catch (err) {
      thrown = err as BadRequestException;
    }
    expect(thrown).toBeInstanceOf(BadRequestException);
    const body = thrown!.getResponse() as { errorCode: string; details?: { candidateMatches?: Array<Record<string, unknown>> } };
    expect(body.errorCode).toBe(ErrorCode.DUPLICATE_CANDIDATE_DETECTED);
    expect(body.details?.candidateMatches).toHaveLength(1);
    expect((body.details?.candidateMatches?.[0]?.person as { id: string }).id).toBe(visibleId);
    expect(body.details?.candidateMatches?.[0]).not.toHaveProperty('score');
    expect(body.details?.candidateMatches?.[0]).not.toHaveProperty('signals');
    expect(JSON.stringify(body)).not.toContain(hiddenId);
    expect(JSON.stringify(body)).not.toContain('Secret Relative');

    // When ONLY a hidden strong match exists: still blocks with neutral message and NO details
    evaluateProposedPerson.mockImplementation(async (_dto, _viewer, _client, options?: { scope?: string }) =>
      options?.scope === 'system'
        ? [{ person: makeSummary(hiddenId, 'Secret Relative'), score: 0.95, signals: { reasons: ['Exact match'] } }]
        : [],
    );

    let hiddenThrown: BadRequestException | undefined;
    try {
      await service.createPerson(dto, actor);
    } catch (err) {
      hiddenThrown = err as BadRequestException;
    }
    expect(hiddenThrown).toBeInstanceOf(BadRequestException);
    const hiddenBody = hiddenThrown!.getResponse() as Record<string, unknown>;
    expect(hiddenBody.errorCode).toBe(ErrorCode.DUPLICATE_CANDIDATE_DETECTED);
    expect(hiddenBody.details).toBeUndefined();
    expect(JSON.stringify(hiddenBody)).not.toContain(hiddenId);
    expect(JSON.stringify(hiddenBody)).not.toContain('Secret Relative');
    expect(JSON.stringify(hiddenBody)).not.toContain('0.95');
  });
});
