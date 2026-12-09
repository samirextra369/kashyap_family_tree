import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { Gender, LivingStatus, PrivacyVisibility, Role, ErrorCode } from '@kashyap/contracts';
import { createHmac, randomUUID } from 'crypto';
import * as request from 'supertest';
import { AppModule } from '../src/app.module';
import { APP_CONFIG, loadAppConfig } from '../src/platform/config/app-config';
import { getJwtSecret, JWT_ALGORITHM, JWT_AUDIENCE, JWT_ISSUER } from '../src/modules/auth/auth.constants';
import { DatabaseService } from '../src/database/database.service';
import { PersonRepository } from '../src/database/repositories/person.repository';
import { SessionRepository } from '../src/database/repositories/session.repository';
import { UserRepository } from '../src/database/repositories/user.repository';
import { RedisService } from '../src/redis/redis.service';
import { assertDatabaseIsolation, createDisposableDatabase, DisposableDatabase } from './helpers/disposable-db';

describe('E3-2 Find my family & createPerson duplicate privacy (integration)', () => {
  let isoDb: DisposableDatabase;
  let app: INestApplication;
  let db: DatabaseService;
  let jwt: JwtService;
  let sessions: SessionRepository;
  let users: UserRepository;
  let persons: PersonRepository;
  let redis: RedisService;

  let branch1Id: string;
  let branch2Id: string;

  let anilPersonId: string;
  let raviAccountId: string;
  let raviToken: string;
  let orphanAccountId: string;
  let orphanToken: string;
  let branchAdmin1Token: string;

  let far7PersonId: string;
  let unverifiedRelId: string;
  let hiddenPrivateId: string;
  let hiddenImmediateId: string;
  let hiddenRelativesId: string;
  let hiddenBranch2Id: string;

  const inviteHashKey = 'isolated-e3-2-access-invite-key-32';
  const NO_RESULT_MESSAGE = "We couldn't find your family yet. Ask the relative who invited you, or request review.";

  const tokenFor = async (accountId: string, extra: Record<string, unknown> = {}): Promise<string> => {
    const session = await sessions.createSession({
      userId: accountId,
      refreshTokenHash: randomUUID(),
      devicePlatform: 'web',
      ipAddress: '127.0.0.1',
      expiresAt: new Date(Date.now() + 3600_000),
    });
    return jwt.sign(
      { sub: accountId, sid: session.id, tokenType: 'access', ...extra },
      { secret: getJwtSecret(), issuer: JWT_ISSUER, audience: JWT_AUDIENCE, algorithm: JWT_ALGORITHM, expiresIn: '15m' },
    );
  };

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.ACCESS_INVITE_HASH_KEY = inviteHashKey;

    isoDb = await createDisposableDatabase('family_suggestions');
    await assertDatabaseIsolation(isoDb.client, isoDb.dbName);

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();

    db = moduleRef.get(DatabaseService);
    jwt = moduleRef.get(JwtService);
    sessions = moduleRef.get(SessionRepository);
    users = moduleRef.get(UserRepository);
    persons = moduleRef.get(PersonRepository);
    redis = moduleRef.get(RedisService);
    await assertDatabaseIsolation(db, isoDb.dbName);

    branch1Id = (
      await db.query<{ id: string }>(
        `INSERT INTO branches (name_nepali, name_english, code) VALUES ('कास्की (काल्पनिक)', 'Kaski (Fictional)', $1) RETURNING id`,
        ['KSK-' + randomUUID().slice(0, 8)],
      )
    ).rows[0].id;
    branch2Id = (
      await db.query<{ id: string }>(
        `INSERT INTO branches (name_nepali, name_english, code) VALUES ('तनहुँ (काल्पनिक)', 'Tanahun (Fictional)', $1) RETURNING id`,
        ['TNH-' + randomUUID().slice(0, 8)],
      )
    ).rows[0].id;

    const mkPerson = async (
      nameEn: string,
      nameNe: string,
      opts: {
        branchId?: string;
        generation?: number;
        gender?: Gender;
        livingStatus?: LivingStatus;
        birthDateAd?: string;
        birthYearBs?: number;
        visibility?: PrivacyVisibility;
        archived?: boolean;
        claimedUserId?: string;
      } = {},
    ) => {
      const p = await persons.createPerson(
        {
          branch_id: opts.branchId ?? branch1Id,
          generation: opts.generation ?? 3,
          gender: opts.gender ?? Gender.MALE,
          living_status: opts.livingStatus ?? LivingStatus.LIVING,
          birth_date_ad: opts.birthDateAd,
          birth_year_bs: opts.birthYearBs,
          profile_visibility: opts.visibility ?? PrivacyVisibility.VERIFIED_COMMUNITY,
          is_archived: opts.archived ?? false,
          is_claimed: Boolean(opts.claimedUserId),
          claimed_user_id: opts.claimedUserId,
        },
        [
          {
            language: 'en',
            first_name: nameEn.split(' ')[0],
            last_name: nameEn.split(' ').slice(1).join(' ') || 'Adhikari',
            full_name: nameEn,
            is_primary: true,
          },
          {
            language: 'ne',
            first_name: nameNe.split(' ')[0],
            last_name: nameNe.split(' ').slice(1).join(' ') || 'अधिकारी',
            full_name: nameNe,
            is_primary: true,
          },
        ],
      );
      if (opts.claimedUserId) {
        await db.query('UPDATE user_accounts SET person_id = $1 WHERE id = $2', [p.id, opts.claimedUserId]);
      }
      return p.id;
    };

    // Linked issuer Anil (distance 0)
    const anilAccount = await users.findOrCreateByPhone('+9779841000001');
    anilPersonId = (
      await mkPerson('Anil Adhikari', 'अनिल अधिकारी', {
        generation: 4,
        gender: Gender.MALE,
        birthDateAd: '1978-05-10',
        birthYearBs: 2035,
        claimedUserId: anilAccount.id,
      })
    );

    // Distance 1: Sita (spouse of Anil, female, 27 yrs older than Ravi)
    const sitaAccount = await users.findOrCreateByPhone('+9779841000002');
    const sitaId = await mkPerson('Sita Adhikari', 'सीता अधिकारी', {
      generation: 4,
      gender: Gender.FEMALE,
      birthDateAd: '1980-04-01',
      birthYearBs: 2037,
      claimedUserId: sitaAccount.id,
    });
    await db.query(`INSERT INTO spouse_links (person_id, spouse_id, status, confidence) VALUES ($1, $2, 'CURRENT', 'VERIFIED')`, [
      anilPersonId,
      sitaId,
    ]);

    // Distance 1..6 chain from Anil (using distinct names except at hop 6)
    let prev = anilPersonId;
    for (let hop = 1; hop <= 5; hop++) {
      const node = await mkPerson(`ChainHop${hop} Adhikari`, `शृंखला${hop} अधिकारी`, { generation: 4 + hop, birthDateAd: '1975-01-01' });
      await db.query(`INSERT INTO parent_links (parent_id, child_id, confidence) VALUES ($1, $2, 'VERIFIED')`, [prev, node]);
      prev = node;
    }
    const hop6Id = await mkPerson('DistantSix Adhikari', 'दूरीछ अधिकारी', { generation: 6, birthDateAd: '1975-01-01' });
    await db.query(`INSERT INTO parent_links (parent_id, child_id, confidence) VALUES ($1, $2, 'VERIFIED')`, [prev, hop6Id]);
    // Distance 7: Bikash (outside <= 6 scope)
    far7PersonId = await mkPerson('Bikash Adhikari', 'बिकास अधिकारी', {
      branchId: branch2Id,
      generation: 7,
      birthDateAd: '1976-01-01',
      visibility: PrivacyVisibility.PUBLIC,
    });
    await db.query(`INSERT INTO parent_links (parent_id, child_id, confidence) VALUES ($1, $2, 'VERIFIED')`, [hop6Id, far7PersonId]);

    // Unverified edge from Anil (distance would be 1 if verified, must be excluded)
    unverifiedRelId = await mkPerson('UnverifiedRel Adhikari', 'अप्रमाणित अधिकारी', { generation: 4, birthDateAd: '1975-01-01' });
    await db.query(`INSERT INTO parent_links (parent_id, child_id, confidence) VALUES ($1, $2, 'UNVERIFIED')`, [anilPersonId, unverifiedRelId]);

    // Hidden Persons at distance 1 from Anil
    hiddenPrivateId = await mkPerson('HiddenPrivate Adhikari', 'गोप्यव्यक्ति अधिकारी', {
      generation: 4,
      birthDateAd: '1975-01-01',
      visibility: PrivacyVisibility.PRIVATE,
    });
    hiddenImmediateId = await mkPerson('HiddenImmediate Adhikari', 'निकटपरिवार अधिकारी', {
      generation: 4,
      birthDateAd: '1975-01-01',
      visibility: PrivacyVisibility.IMMEDIATE_FAMILY,
    });
    hiddenRelativesId = await mkPerson('HiddenRelatives Adhikari', 'नातेदारमात्र अधिकारी', {
      generation: 4,
      birthDateAd: '1975-01-01',
      visibility: PrivacyVisibility.RELATIVES,
    });
    for (const hid of [hiddenPrivateId, hiddenImmediateId, hiddenRelativesId]) {
      await db.query(`INSERT INTO parent_links (parent_id, child_id, confidence) VALUES ($1, $2, 'VERIFIED')`, [anilPersonId, hid]);
    }

    // 7 siblings/cousins at distance 1 for max-5 cap test + age boundary tests
    for (let i = 1; i <= 6; i++) {
      const u = await users.findOrCreateByPhone(`+977984100010${i}`);
      const capNode = await mkPerson(`Nabin${i} Adhikari`, `नबिन${i} अधिकारी`, {
        generation: 3,
        gender: Gender.MALE,
        birthDateAd: '1975-01-01',
        claimedUserId: u.id,
      });
      await db.query(`INSERT INTO parent_links (parent_id, child_id, confidence) VALUES ($1, $2, 'VERIFIED')`, [anilPersonId, capNode]);
    }
    const tooYoungFather = await users.findOrCreateByPhone('+9779841000201');
    const youngNode = await mkPerson('Kiran Adhikari', 'किरण अधिकारी', {
      generation: 4,
      gender: Gender.MALE,
      birthDateAd: '1994-01-01', // 13 years older than Ravi (2007) -> excluded as father
      claimedUserId: tooYoungFather.id,
    });
    await db.query(`INSERT INTO parent_links (parent_id, child_id, confidence) VALUES ($1, $2, 'VERIFIED')`, [anilPersonId, youngNode]);

    // Unlinked newcomer Ravi, invited by Anil
    const raviAcc = await users.findOrCreateByPhone('+9779841000010');
    raviAccountId = raviAcc.id;
    await users.assignRole(raviAccountId, Role.REGISTERED_USER);
    await db.query(
      `UPDATE user_accounts SET preferred_language = 'ne', unlinked_profile = $1 WHERE id = $2`,
      [
        JSON.stringify({
          personalProfile: {
            fullName: 'Ravi Adhikari',
            nameLanguage: 'en',
            birthDate: { calendar: 'AD', value: '2007-05-10' },
            fatherName: 'Anil Adhikari',
            motherName: 'Sita Adhikari',
          },
        }),
        raviAccountId,
      ],
    );
    const raviHash = createHmac('sha256', inviteHashKey).update('access-invite:email:ravi@example.org').digest('hex');
    await db.query(
      `INSERT INTO access_invites (destination_hash, destination_hint, channel, issuer_kind, issuer_account_id, issuer_person_id, status, expires_at, used_by, used_at)
       VALUES ($1, 'r***@example.org', 'email', 'member', $2, $3, 'used', NOW() + interval '10 days', $4, NOW())`,
      [raviHash, anilAccount.id, anilPersonId, raviAccountId],
    );
    raviToken = await tokenFor(raviAccountId);

    // Unlinked orphan account with system invite (no issuer_person_id)
    const orphanAcc = await users.findOrCreateByPhone('+9779841000011');
    orphanAccountId = orphanAcc.id;
    await users.assignRole(orphanAccountId, Role.REGISTERED_USER);
    const orphanHash = createHmac('sha256', inviteHashKey).update('access-invite:email:orphan@example.org').digest('hex');
    await db.query(
      `INSERT INTO access_invites (destination_hash, destination_hint, channel, issuer_kind, issuer_account_id, issuer_person_id, status, expires_at, used_by, used_at)
       VALUES ($1, 'o***@example.org', 'email', 'system', NULL, NULL, 'used', NOW() + interval '10 days', $2, NOW())`,
      [orphanHash, orphanAccountId],
    );
    orphanToken = await tokenFor(orphanAccountId);

    // Branch Admin for branch1 + hidden PRIVATE person in branch2 (for createPerson follow-up test)
    const ba1 = await users.findOrCreateByPhone('+9779841000099');
    await users.assignRole(ba1.id, Role.BRANCH_ADMIN, branch1Id);
    branchAdmin1Token = await tokenFor(ba1.id);
    hiddenBranch2Id = await mkPerson('CrossBranch Secret', 'गोप्य शाखा', {
      branchId: branch2Id,
      generation: 4,
      gender: Gender.MALE,
      birthDateAd: '1985-05-10',
      birthYearBs: 2042,
      visibility: PrivacyVisibility.PRIVATE,
    });
  }, 60000);

  afterAll(async () => {
    if (app) await app.close();
    if (isoDb) await isoDb.drop();
  });

  it('requires authentication (401)', async () => {
    await request(app.getHttpServer()).get('/genealogy/family-suggestions?query=Anil').expect(401);
  });

  it('rejects empty or whitespace query with 400 QUERY_REQUIRED (M-12)', async () => {
    const res = await request(app.getHttpServer())
      .get('/genealogy/family-suggestions?query=%20%20%20')
      .set('Authorization', `Bearer ${raviToken}`)
      .expect(400);
    expect(res.body.errorCode).toBe('QUERY_REQUIRED');
  });

  it('returns neutral empty state when account has no invite issuer person (D-11)', async () => {
    const res = await request(app.getHttpServer())
      .get('/genealogy/family-suggestions?query=Anil%20Adhikari')
      .set('Authorization', `Bearer ${orphanToken}`)
      .expect(200);
    expect(res.body).toEqual({ items: [], message: NO_RESULT_MESSAGE });
  });

  it('returns scoped matches with only 07 §4 fields, localized displayName, and zero scores/signals/links', async () => {
    const countLinks = async () => ({
      parents: Number((await db.query('SELECT count(*) FROM parent_links')).rows[0].count),
      spouses: Number((await db.query('SELECT count(*) FROM spouse_links')).rows[0].count),
      claims: Number((await db.query('SELECT count(*) FROM profile_claims')).rows[0].count),
      personId: (await db.query<{ person_id: string | null }>('SELECT person_id FROM user_accounts WHERE id = $1', [raviAccountId])).rows[0].person_id,
    });
    const before = await countLinks();

    const resNe = await request(app.getHttpServer())
      .get('/genealogy/family-suggestions?role=father')
      .set('Authorization', `Bearer ${raviToken}`)
      .set('X-Request-Id', 'corr-e32-ne')
      .expect(200);
    expect(resNe.headers['x-request-id']).toBe('corr-e32-ne');
    expect(resNe.body.items).toHaveLength(1);
    expect(resNe.body.items[0]).toEqual({
      id: anilPersonId,
      displayName: 'अनिल अधिकारी',
      generation: 4,
      branchId: branch1Id,
      branchName: 'कास्की (काल्पनिक)',
    });

    // Cross-script Devanagari query finds Latin/Nepali record
    const resDeva = await request(app.getHttpServer())
      .get(`/genealogy/family-suggestions?query=${encodeURIComponent('अनिल')}`)
      .set('Authorization', `Bearer ${raviToken}`)
      .expect(200);
    expect(resDeva.body.items.some((i: { id: string }) => i.id === anilPersonId)).toBe(true);

    // No query params uses saved onboarding profile hints (finds father Anil & mother Sita)
    const resProfile = await request(app.getHttpServer())
      .get('/genealogy/family-suggestions')
      .set('Authorization', `Bearer ${raviToken}`)
      .expect(200);
    expect(resProfile.body.items.some((i: { id: string }) => i.id === anilPersonId)).toBe(true);

    const resEn = await request(app.getHttpServer())
      .get('/genealogy/family-suggestions?role=father&language=en')
      .set('Authorization', `Bearer ${raviToken}`)
      .expect(200);
    expect(resEn.body.items[0].displayName).toBe('Anil Adhikari');
    expect(resEn.body.items[0].branchName).toBe('Kaski (Fictional)');

    // Suggestions never create links or claims
    expect(await countLinks()).toEqual(before);

    // Correlation ID logged without plaintext query PII
    const qRow = (
      await db.query<{ correlation_id: string; result_count: number }>(
        'SELECT correlation_id, result_count FROM family_suggestion_queries WHERE account_id = $1 AND correlation_id = $2',
        [raviAccountId, 'corr-e32-ne'],
      )
    ).rows[0];
    expect(qRow).toEqual({ correlation_id: 'corr-e32-ne', result_count: 1 });
  });

  it('caps results at 5 per query and enforces role age bounds (excludes < 15 yrs older)', async () => {
    const capRes = await request(app.getHttpServer())
      .get('/genealogy/family-suggestions?query=Nabin')
      .set('Authorization', `Bearer ${raviToken}`)
      .expect(200);
    expect(capRes.body.items).toHaveLength(5);

    const youngRes = await request(app.getHttpServer())
      .get('/genealogy/family-suggestions?role=father&query=Kiran%20Adhikari')
      .set('Authorization', `Bearer ${raviToken}`)
      .expect(200);
    expect(youngRes.body).toEqual({ items: [], message: NO_RESULT_MESSAGE });
  });

  it('enforces distance <= 6 and hides PRIVATE/IMMEDIATE_FAMILY/RELATIVES/unverified with no existence oracle', async () => {
    const hop6Res = await request(app.getHttpServer())
      .get('/genealogy/family-suggestions?query=DistantSix')
      .set('Authorization', `Bearer ${raviToken}`)
      .expect(200);
    expect(hop6Res.body.items).toHaveLength(1);

    const queries = [
      'ZzzNonExistentPerson',
      'Bikash Adhikari', // distance 7
      'UnverifiedRel Adhikari', // unverified edge
      'HiddenPrivate Adhikari',
      'HiddenImmediate Adhikari',
      'HiddenRelatives Adhikari',
    ];
    const timings: number[] = [];
    for (const q of queries) {
      const start = performance.now();
      const res = await request(app.getHttpServer())
        .get(`/genealogy/family-suggestions?query=${encodeURIComponent(q)}`)
        .set('Authorization', `Bearer ${raviToken}`)
        .expect(200);
      timings.push(performance.now() - start);
      expect(res.body).toEqual({ items: [], message: NO_RESULT_MESSAGE });
      expect(JSON.stringify(res.body)).not.toContain(far7PersonId);
      expect(JSON.stringify(res.body)).not.toContain(hiddenPrivateId);
    }
    expect(Math.max(...timings) - Math.min(...timings)).toBeLessThan(1000);
  });

  it('enforces per-account 30/day limit with neutral 429 and Retry-After', async () => {
    const fresh = await users.findOrCreateByPhone('+9779841000055');
    await users.assignRole(fresh.id, Role.REGISTERED_USER);
    const freshToken = await tokenFor(fresh.id);

    // Seed 29 queries directly so 30th succeeds and 31st returns 429
    for (let i = 0; i < 29; i++) {
      await db.query(
        `INSERT INTO family_suggestion_queries (account_id, issuer_person_id, correlation_id, role, result_count)
         VALUES ($1, NULL, $2, 'any', 0)`,
        [fresh.id, `seed-${i}`],
      );
    }
    await request(app.getHttpServer())
      .get('/genealogy/family-suggestions?query=Anil')
      .set('Authorization', `Bearer ${freshToken}`)
      .expect(200);

    const blocked = await request(app.getHttpServer())
      .get('/genealogy/family-suggestions?query=Anil')
      .set('Authorization', `Bearer ${freshToken}`)
      .expect(429);
    expect(blocked.body.errorCode).toBe(ErrorCode.RATE_LIMIT_EXCEEDED);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    expect(JSON.stringify(blocked.body)).not.toContain('issuer');

    // Concurrent race at 29/30: exactly 1 succeeds and 2 get 429
    const raceUser = await users.findOrCreateByPhone('+9779841000056');
    await users.assignRole(raceUser.id, Role.REGISTERED_USER);
    const raceToken = await tokenFor(raceUser.id);
    for (let i = 0; i < 29; i++) {
      await db.query(
        `INSERT INTO family_suggestion_queries (account_id, issuer_person_id, correlation_id, role, result_count)
         VALUES ($1, NULL, $2, 'any', 0)`,
        [raceUser.id, `race-${i}`],
      );
    }
    const burst = await Promise.all(
      [1, 2, 3].map(() =>
        request(app.getHttpServer())
          .get('/genealogy/family-suggestions?query=Anil')
          .set('Authorization', `Bearer ${raceToken}`),
      ),
    );
    expect(burst.map((r) => r.status).sort()).toEqual([200, 429, 429]);
  });

  it('POST /genealogy/people blocks hidden strong duplicates neutrally without leaking them or scores', async () => {
    // 1. Hidden cross-branch duplicate only -> 400 blocked, NO details
    const hiddenOnly = await request(app.getHttpServer())
      .post('/genealogy/people')
      .set('Authorization', `Bearer ${branchAdmin1Token}`)
      .send({
        branchId: branch1Id,
        generation: 4,
        gender: Gender.MALE,
        livingStatus: LivingStatus.LIVING,
        birthYearBs: 2042,
        names: [{ language: 'en', firstName: 'CrossBranch', lastName: 'Secret', fullName: 'CrossBranch Secret', isPrimary: true }],
        justificationReason: 'Creating branch 1 person with hidden cross-branch match',
      })
      .expect(400);
    expect(hiddenOnly.body.errorCode).toBe(ErrorCode.DUPLICATE_CANDIDATE_DETECTED);
    expect(hiddenOnly.body.details).toBeUndefined();
    expect(JSON.stringify(hiddenOnly.body)).not.toContain(hiddenBranch2Id);
    expect(JSON.stringify(hiddenOnly.body)).not.toContain('score');

    // 2. Visible duplicate in branch1 + hidden duplicate in branch2 -> returns ONLY visible candidate with NO score/signals
    const visibleMixed = await persons.createPerson(
      { branch_id: branch1Id, generation: 4, gender: Gender.MALE, living_status: LivingStatus.LIVING, birth_year_bs: 2042 },
      [{ language: 'en', first_name: 'CrossBranch', last_name: 'Secret', full_name: 'CrossBranch Secret', is_primary: true }],
    );
    const visAndHidden = await request(app.getHttpServer())
      .post('/genealogy/people')
      .set('Authorization', `Bearer ${branchAdmin1Token}`)
      .send({
        branchId: branch1Id,
        generation: 4,
        gender: Gender.MALE,
        livingStatus: LivingStatus.LIVING,
        birthYearBs: 2042,
        names: [{ language: 'en', firstName: 'CrossBranch', lastName: 'Secret', fullName: 'CrossBranch Secret', isPrimary: true }],
        justificationReason: 'Creating duplicate in branch 1 with both visible and hidden matches',
      })
      .expect(400);
    expect(visAndHidden.body.errorCode).toBe(ErrorCode.DUPLICATE_CANDIDATE_DETECTED);
    expect(visAndHidden.body.details?.candidateMatches).toHaveLength(1);
    expect(visAndHidden.body.details.candidateMatches[0].person.id).toBe(visibleMixed.id);
    expect(visAndHidden.body.details.candidateMatches[0]).not.toHaveProperty('score');
    expect(visAndHidden.body.details.candidateMatches[0]).not.toHaveProperty('signals');
    expect(JSON.stringify(visAndHidden.body)).not.toContain(hiddenBranch2Id);
  });

  it('enforces per-IP rate limit across different accounts with neutral 429 and Retry-After', async () => {
    await redis.del(
      'family-suggestions:ratelimit:ip:127.0.0.1',
      'family-suggestions:ratelimit:ip:::ffff:127.0.0.1',
      'family-suggestions:ratelimit:ip:::1',
    );
    const throttledConfig = loadAppConfig({
      NODE_ENV: 'test',
      THROTTLE_LIMIT: '2',
      ACCESS_INVITE_HASH_KEY: inviteHashKey,
    });
    const throttledMod = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(APP_CONFIG)
      .useValue(throttledConfig)
      .compile();
    const throttledApp = throttledMod.createNestApplication();
    throttledApp.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await throttledApp.init();

    try {
      await request(throttledApp.getHttpServer())
        .get('/genealogy/family-suggestions?query=Anil')
        .set('Authorization', `Bearer ${raviToken}`)
        .expect(200);
      await request(throttledApp.getHttpServer())
        .get('/genealogy/family-suggestions?query=Anil')
        .set('Authorization', `Bearer ${orphanToken}`)
        .expect(200);
      const ipBlocked = await request(throttledApp.getHttpServer())
        .get('/genealogy/family-suggestions?query=Anil')
        .set('Authorization', `Bearer ${raviToken}`)
        .expect(429);
      expect(Number(ipBlocked.headers['retry-after'])).toBeGreaterThan(0);
    } finally {
      await throttledApp.close();
    }
  });
});
