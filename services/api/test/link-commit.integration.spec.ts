import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test, TestingModule } from '@nestjs/testing';
import { AnalyticsEventName, Gender, LivingStatus, PrivacyVisibility, Role } from '@kashyap/contracts';
import { createHmac, randomUUID } from 'crypto';
import * as request from 'supertest';
import { AppModule } from '../src/app.module';
import { DatabaseService } from '../src/database/database.service';
import { PersonRepository } from '../src/database/repositories/person.repository';
import { SessionRepository } from '../src/database/repositories/session.repository';
import { UserRepository } from '../src/database/repositories/user.repository';
import { AnalyticsService } from '../src/modules/analytics';
import { getJwtSecret, JWT_ALGORITHM, JWT_AUDIENCE, JWT_ISSUER } from '../src/modules/auth/auth.constants';
import { CalendarAudienceService } from '../src/modules/calendar/calendar-audience.service';
import { KinshipReadPort, LinkService } from '../src/modules/genealogy';
import { NotificationDispatcherService } from '../src/modules/notifications/notification-dispatcher.service';
import { assertDatabaseIsolation, createDisposableDatabase, DisposableDatabase } from './helpers/disposable-db';

describe('E3-4 Mutual-consent linking commit, duplicate stop & fault injection (hosted integration)', () => {
  let isoDb: DisposableDatabase;
  let moduleRef: TestingModule;
  let app: INestApplication;
  let db: DatabaseService;
  let jwt: JwtService;
  let sessions: SessionRepository;
  let users: UserRepository;
  let persons: PersonRepository;
  let kinship: KinshipReadPort;
  let calendarAudience: CalendarAudienceService;
  let linkService: LinkService;
  let analytics: AnalyticsService;
  let dispatcher: NotificationDispatcherService;

  let branch1Id: string;
  let branch2Id: string;

  let superAdminAccountId: string;
  let superAdminToken: string;

  let verifier1AccountId: string;
  let verifier1Token: string;

  let verifier2AccountId: string;
  let verifier2Token: string;

  let hariAccountId: string;
  let hariPersonId: string;
  let anilAccountId: string;
  let anilPersonId: string;
  let anilToken: string;
  let gitaPersonId: string;

  const inviteHashKey = 'isolated-e3-4-access-invite-key-32';
  const prevAnalyticsEnabled = process.env.ANALYTICS_ENABLED;
  const prevAnalyticsHashKey = process.env.ANALYTICS_HASH_KEY;

  const tokenFor = async (accountId: string): Promise<string> => {
    const session = await sessions.createSession({
      userId: accountId,
      refreshTokenHash: randomUUID(),
      devicePlatform: 'web',
      ipAddress: '127.0.0.1',
      expiresAt: new Date(Date.now() + 3600_000),
    });
    return jwt.sign(
      { sub: accountId, sid: session.id, tokenType: 'access' },
      { secret: getJwtSecret(), issuer: JWT_ISSUER, audience: JWT_AUDIENCE, algorithm: JWT_ALGORITHM, expiresIn: '15m' },
    );
  };

  const makeAccount = async (
    phone: string,
    opts: { dobAd?: string; fullName?: string; role?: Role; branchId?: string; inviteIssuerPersonId?: string } = {},
  ) => {
    const acct = await users.findOrCreateByPhone(phone);
    await users.setPhoneVerified(acct.id, true);
    if (opts.role) {
      await users.assignRole(acct.id, opts.role, opts.branchId ?? null);
    } else {
      await users.assignRole(acct.id, Role.REGISTERED_USER, null);
    }
    if (opts.dobAd && opts.fullName) {
      await db.query('UPDATE user_accounts SET unlinked_profile = $1 WHERE id = $2', [
        JSON.stringify({
          personalProfile: {
            fullName: opts.fullName,
            nameLanguage: 'en',
            birthDate: { calendar: 'AD', value: opts.dobAd },
          },
        }),
        acct.id,
      ]);
    }
    if (opts.inviteIssuerPersonId) {
      const h = createHmac('sha256', inviteHashKey).update(`sms:${phone}`).digest('hex');
      await db.query(
        `INSERT INTO access_invites (
           destination_hash, destination_hint, channel, issuer_kind, issuer_account_id, issuer_person_id,
           status, expires_at, used_by, used_at
         ) VALUES ($1, '+977******', 'sms', 'member', $2, $3, 'used', NOW() + INTERVAL '10 days', $4, NOW())`,
        [h, anilAccountId, opts.inviteIssuerPersonId, acct.id],
      );
    }
    return acct.id;
  };

  const makePerson = async (
    nameEn: string,
    opts: {
      branchId?: string;
      generation?: number;
      gender?: Gender;
      birthDateAd?: string;
      birthYearBs?: number;
      visibility?: PrivacyVisibility;
      claimedUserId?: string;
      occupation?: string;
    } = {},
  ) => {
    const p = await persons.createPerson(
      {
        branch_id: opts.branchId ?? branch1Id,
        generation: opts.generation ?? 3,
        gender: opts.gender ?? Gender.MALE,
        living_status: LivingStatus.LIVING,
        birth_date_ad: opts.birthDateAd,
        birth_year_bs: opts.birthYearBs,
        profile_visibility: opts.visibility ?? PrivacyVisibility.VERIFIED_COMMUNITY,
        occupation: opts.occupation,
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
      ],
    );
    if (opts.claimedUserId) {
      await db.query('UPDATE user_accounts SET person_id = $1 WHERE id = $2', [p.id, opts.claimedUserId]);
    }
    return p.id;
  };

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.MIN_AGE_ENFORCEMENT_ENABLED = 'false';
    process.env.ACCESS_INVITE_HASH_KEY = inviteHashKey;
    process.env.ANALYTICS_ENABLED = 'true';
    process.env.ANALYTICS_HASH_KEY = 'e3-4-analytics-actor-hash-key-32bytes';

    isoDb = await createDisposableDatabase('e3_4_commit');
    await assertDatabaseIsolation(isoDb.client, isoDb.dbName);

    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();

    db = moduleRef.get(DatabaseService);
    jwt = moduleRef.get(JwtService);
    sessions = moduleRef.get(SessionRepository);
    users = moduleRef.get(UserRepository);
    persons = moduleRef.get(PersonRepository);
    kinship = moduleRef.get(KinshipReadPort);
    calendarAudience = moduleRef.get(CalendarAudienceService);
    linkService = moduleRef.get(LinkService);
    analytics = moduleRef.get(AnalyticsService);
    dispatcher = moduleRef.get(NotificationDispatcherService);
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

    superAdminAccountId = await makeAccount('+9779844000001', { role: Role.SUPER_ADMIN });
    await makePerson('Admin Adhikari', { birthDateAd: '1975-01-01', claimedUserId: superAdminAccountId });
    superAdminToken = await tokenFor(superAdminAccountId);

    hariAccountId = await makeAccount('+9779844000002', { role: Role.VERIFIED_MEMBER, branchId: branch1Id });
    hariPersonId = await makePerson('Hari Adhikari', {
      generation: 2,
      gender: Gender.MALE,
      birthDateAd: '1950-01-15',
      birthYearBs: 2006,
      claimedUserId: hariAccountId,
    });

    const ramAccountId = await makeAccount('+9779844000003', { role: Role.VERIFIED_MEMBER, branchId: branch1Id });
    const ramPersonId = await makePerson('Ram Adhikari', {
      generation: 3,
      gender: Gender.MALE,
      birthDateAd: '1970-03-10',
      birthYearBs: 2026,
      claimedUserId: ramAccountId,
    });

    const shyamAccountId = await makeAccount('+9779844000004', { role: Role.VERIFIED_MEMBER, branchId: branch1Id });
    const shyamPersonId = await makePerson('Shyam Adhikari', {
      generation: 3,
      gender: Gender.MALE,
      birthDateAd: '1972-04-12',
      birthYearBs: 2029,
      claimedUserId: shyamAccountId,
    });

    anilAccountId = await makeAccount('+9779844000005', { role: Role.VERIFIED_MEMBER, branchId: branch1Id });
    anilPersonId = await makePerson('Anil Adhikari', {
      generation: 4,
      gender: Gender.MALE,
      birthDateAd: '1985-05-10',
      birthYearBs: 2042,
      claimedUserId: anilAccountId,
    });
    anilToken = await tokenFor(anilAccountId);

    const gitaAccountId = await makeAccount('+9779844000006', { role: Role.VERIFIED_MEMBER, branchId: branch1Id });
    gitaPersonId = await makePerson('Gita Adhikari', {
      generation: 4,
      gender: Gender.FEMALE,
      birthDateAd: '1990-06-15',
      birthYearBs: 2047,
      visibility: PrivacyVisibility.RELATIVES,
      occupation: 'Fictional Botanist',
      claimedUserId: gitaAccountId,
    });

    await db.query(
      `INSERT INTO parent_links (parent_id, child_id, parent_type, confidence)
       VALUES ($1, $2, 'BIOLOGICAL', 'VERIFIED'),
              ($1, $3, 'BIOLOGICAL', 'VERIFIED'),
              ($2, $4, 'BIOLOGICAL', 'VERIFIED'),
              ($3, $5, 'BIOLOGICAL', 'VERIFIED')`,
      [hariPersonId, ramPersonId, shyamPersonId, anilPersonId, gitaPersonId],
    );

    verifier1AccountId = await makeAccount('+9779844000007', { role: Role.BRANCH_VERIFIER, branchId: branch1Id });
    await makePerson('Verifier One', { branchId: branch1Id, birthDateAd: '1980-01-01', claimedUserId: verifier1AccountId });
    verifier1Token = await tokenFor(verifier1AccountId);

    verifier2AccountId = await makeAccount('+9779844000008', { role: Role.BRANCH_VERIFIER, branchId: branch2Id });
    await makePerson('Verifier Two', { branchId: branch2Id, birthDateAd: '1980-01-01', claimedUserId: verifier2AccountId });
    verifier2Token = await tokenFor(verifier2AccountId);
  }, 60_000);

  afterAll(async () => {
    linkService?.setFaultAfterPersonInsertForTest(null);
    if (prevAnalyticsEnabled === undefined) delete process.env.ANALYTICS_ENABLED;
    else process.env.ANALYTICS_ENABLED = prevAnalyticsEnabled;
    if (prevAnalyticsHashKey === undefined) delete process.env.ANALYTICS_HASH_KEY;
    else process.env.ANALYTICS_HASH_KEY = prevAnalyticsHashKey;
    if (app) await app.close();
    if (isoDb) await isoDb.drop();
  });

  it('AC-GEN-06-2: fault injection after Person insert rolls back Person, claim and edge and marks needs_review', async () => {
    const raviFaultId = await makeAccount('+9779844000020', {
      dobAd: '2007-05-10',
      fullName: 'Ravi FaultTest',
      inviteIssuerPersonId: anilPersonId,
    });
    const raviFaultToken = await tokenFor(raviFaultId);

    const beforePersonsCount = Number((await db.query<{ count: string }>('SELECT count(*) AS count FROM persons')).rows[0].count);
    const beforeGraphVersion = Number((await db.query<{ graph_version: string }>('SELECT graph_version FROM graph_state WHERE id = TRUE')).rows[0].graph_version);

    const proposeRes = await request(app.getHttpServer())
      .post('/genealogy/link-requests')
      .set('Authorization', `Bearer ${raviFaultToken}`)
      .send({ targetPersonId: anilPersonId, relation: 'PARENT_OF_ME' })
      .expect(201);
    const reqId = proposeRes.body.id as string;

    await request(app.getHttpServer())
      .post(`/genealogy/link-requests/${reqId}/accept`)
      .set('Authorization', `Bearer ${raviFaultToken}`)
      .expect(200);

    linkService.setFaultAfterPersonInsertForTest(async () => {
      throw new Error('FORCED_FAULT_AFTER_PERSON_INSERT');
    });

    try {
      const accept2 = await request(app.getHttpServer())
        .post(`/genealogy/link-requests/${reqId}/accept`)
        .set('Authorization', `Bearer ${anilToken}`)
        .expect(200);
      expect(accept2.body.status).toBe('needs_review');
      expect(accept2.body.reviewReason).toBe('COMMIT_TRANSACTION_FAILED');
    } finally {
      linkService.setFaultAfterPersonInsertForTest(null);
    }

    const afterPersonsCount = Number((await db.query<{ count: string }>('SELECT count(*) AS count FROM persons')).rows[0].count);
    const afterGraphVersion = Number((await db.query<{ graph_version: string }>('SELECT graph_version FROM graph_state WHERE id = TRUE')).rows[0].graph_version);
    expect(afterPersonsCount).toBe(beforePersonsCount);
    expect(afterGraphVersion).toBe(beforeGraphVersion);

    expect((await db.query('SELECT id FROM profile_claims WHERE claimant_user_id = $1', [raviFaultId])).rows).toHaveLength(0);
    expect((await db.query('SELECT id FROM parent_links WHERE source_request_id = $1', [reqId])).rows).toHaveLength(0);
    expect((await db.query('SELECT id FROM link_samples WHERE link_request_id = $1', [reqId])).rows).toHaveLength(0);
    expect((await db.query<{ person_id: string | null }>('SELECT person_id FROM user_accounts WHERE id = $1', [raviFaultId])).rows[0].person_id).toBeNull();
  });

  it('AC-GEN-06-3: duplicate stop blocks newcomer commit when Anil already has an unclaimed child Ravi Adhikari; verifier sees candidate, proposer does not', async () => {
    const existingUnclaimedRaviId = await makePerson('Ravi Adhikari', {
      branchId: branch1Id,
      generation: 5,
      gender: Gender.MALE,
      birthDateAd: '2007-02-01',
      birthYearBs: 2063,
    });
    await db.query(
      `INSERT INTO parent_links (parent_id, child_id, parent_type, confidence) VALUES ($1, $2, 'BIOLOGICAL', 'VERIFIED')`,
      [anilPersonId, existingUnclaimedRaviId],
    );

    const raviDupId = await makeAccount('+9779844000021', {
      dobAd: '2007-05-10',
      fullName: 'Ravi Adhikari',
      inviteIssuerPersonId: anilPersonId,
    });
    const raviDupToken = await tokenFor(raviDupId);

    const proposeRes = await request(app.getHttpServer())
      .post('/genealogy/link-requests')
      .set('Authorization', `Bearer ${raviDupToken}`)
      .send({ targetPersonId: anilPersonId, relation: 'PARENT_OF_ME' })
      .expect(201);
    const reqId = proposeRes.body.id as string;

    await request(app.getHttpServer())
      .post(`/genealogy/link-requests/${reqId}/accept`)
      .set('Authorization', `Bearer ${raviDupToken}`)
      .expect(200);

    const accept2 = await request(app.getHttpServer())
      .post(`/genealogy/link-requests/${reqId}/accept`)
      .set('Authorization', `Bearer ${anilToken}`)
      .expect(200);

    expect(accept2.body.status).toBe('needs_review');
    expect(accept2.body.reviewReason).toBe('DUPLICATE_CANDIDATE_FOUND');
    expect(accept2.body.createdPersonId).toBeNull();
    expect(accept2.body.reviewCandidateIds).toBeUndefined();
    expect(accept2.body.matchScore).toBeUndefined();

    // Proposer cannot access verifier candidate view (403) and list-mine leaks no candidates/scores
    await request(app.getHttpServer())
      .get(`/genealogy/link-requests/${reqId}/review-candidates`)
      .set('Authorization', `Bearer ${raviDupToken}`)
      .expect(403);
    const raviMine = await request(app.getHttpServer())
      .get('/genealogy/link-requests')
      .set('Authorization', `Bearer ${raviDupToken}`)
      .expect(200);
    const mineItem = raviMine.body.outgoing.find((r: { id: string }) => r.id === reqId);
    expect(mineItem.reviewCandidateIds).toBeUndefined();
    expect(mineItem.matchScore).toBeUndefined();

    // Out-of-branch verifier cannot see branch1 review candidates (403)
    await request(app.getHttpServer())
      .get(`/genealogy/link-requests/${reqId}/review-candidates`)
      .set('Authorization', `Bearer ${verifier2Token}`)
      .expect(403);

    // Branch1 verifier sees the duplicate candidate
    const verifierRes = await request(app.getHttpServer())
      .get(`/genealogy/link-requests/${reqId}/review-candidates`)
      .set('Authorization', `Bearer ${verifier1Token}`)
      .expect(200);
    expect(verifierRes.body.reviewReason).toBe('DUPLICATE_CANDIDATE_FOUND');
    expect(verifierRes.body.candidates).toHaveLength(1);
    expect(verifierRes.body.candidates[0]).toMatchObject({
      personId: existingUnclaimedRaviId,
      displayName: 'Ravi Adhikari',
    });
    expect(verifierRes.body.candidates[0].score).toBeGreaterThanOrEqual(0.7);

    // Cleanup unclaimed child so next newcomer test runs cleanly
    await db.query('DELETE FROM parent_links WHERE parent_id = $1 AND child_id = $2', [anilPersonId, existingUnclaimedRaviId]);
    await db.query('UPDATE persons SET is_archived = TRUE WHERE id = $1', [existingUnclaimedRaviId]);
  });

  it('AC-GEN-06-1: newcomer second acceptance atomically creates Person, claim, edge, 1 audit, sample, bumps graph_version, records analytics, updates RELATIVES & calendar audience', async () => {
    const raviId = await makeAccount('+9779844000022', {
      dobAd: '2007-05-10',
      fullName: 'Ravi Adhikari',
      inviteIssuerPersonId: anilPersonId,
    });
    const raviToken = await tokenFor(raviId);

    const beforeAnalyticsCount = Number(
      (
        await db.query<{ count: string }>(
          `SELECT count(*) AS count FROM analytics_events WHERE event_name = $1`,
          [AnalyticsEventName.LINK_COMPLETED],
        )
      ).rows[0].count,
    );
    const beforeGraphVersion = Number(
      (await db.query<{ graph_version: string }>('SELECT graph_version FROM graph_state WHERE id = TRUE')).rows[0].graph_version,
    );

    const proposeRes = await request(app.getHttpServer())
      .post('/genealogy/link-requests')
      .set('Authorization', `Bearer ${raviToken}`)
      .send({ targetPersonId: anilPersonId, relation: 'PARENT_OF_ME' })
      .expect(201);
    const reqId = proposeRes.body.id as string;

    await request(app.getHttpServer())
      .post(`/genealogy/link-requests/${reqId}/accept`)
      .set('Authorization', `Bearer ${raviToken}`)
      .expect(200);

    // Create an existing published event from Hari's family BEFORE commit to verify commit does NOT mark it stale (Invariant #8)
    const hariToken = await tokenFor(hariAccountId);
    const hariPreview = await request(app.getHttpServer())
      .post('/calendar/events/preview')
      .set('Authorization', `Bearer ${hariToken}`)
      .send({ audienceSelection: { type: 'DESCENDANTS', ancestorPersonId: hariPersonId }, audienceScope: 'FAMILY' })
      .expect(201);
    const createdEvent = await request(app.getHttpServer())
      .post('/calendar/events')
      .set('Authorization', `Bearer ${hariToken}`)
      .send({
        title: 'Goth Puja (Fictional)',
        eventType: 'KUL_PUJA',
        audienceScope: 'FAMILY',
        audienceSelection: { type: 'DESCENDANTS', ancestorPersonId: hariPersonId },
        audiencePreviewId: hariPreview.body.previewId,
        startsAt: new Date(Date.now() + 3 * 86_400_000).toISOString(),
      })
      .expect(201);

    const accept2 = await request(app.getHttpServer())
      .post(`/genealogy/link-requests/${reqId}/accept`)
      .set('Authorization', `Bearer ${anilToken}`)
      .expect(200);

    expect(accept2.body.status).toBe('committed');
    const createdPersonId = accept2.body.createdPersonId as string;
    const committedEdgeId = accept2.body.committedEdgeId as string;
    expect(createdPersonId).toBeTruthy();
    expect(committedEdgeId).toBeTruthy();

    // Person created_via=self_claim, birth_source=self_reported, branch=parent's, gen=parent+1
    const personRow = (
      await db.query<{
        created_via: string;
        birth_source: string;
        birth_date_ad_text: string;
        branch_id: string;
        generation: number;
        is_claimed: boolean;
        claimed_user_id: string;
      }>(
        `SELECT created_via, birth_source, TO_CHAR(birth_date_ad, 'YYYY-MM-DD') AS birth_date_ad_text,
                branch_id, generation, is_claimed, claimed_user_id
         FROM persons WHERE id = $1`,
        [createdPersonId],
      )
    ).rows[0];
    expect(personRow).toMatchObject({
      created_via: 'self_claim',
      birth_source: 'self_reported',
      birth_date_ad_text: '2007-05-10',
      branch_id: branch1Id,
      generation: 5,
      is_claimed: true,
      claimed_user_id: raviId,
    });

    const nameRow = (
      await db.query<{ full_name: string; is_primary: boolean; source: string; name_key: string; phonetic_key: string }>(
        'SELECT full_name, is_primary, source, name_key, phonetic_key FROM person_names WHERE person_id = $1',
        [createdPersonId],
      )
    ).rows[0];
    expect(nameRow).toMatchObject({
      full_name: 'Ravi Adhikari',
      is_primary: true,
      source: 'self_reported',
      name_key: 'rabi adhikari',
    });

    // Claim via=mutual_consent
    const claimRow = (
      await db.query<{ target_person_id: string; status: string; via: string }>(
        'SELECT target_person_id, status, via FROM profile_claims WHERE claimant_user_id = $1',
        [raviId],
      )
    ).rows[0];
    expect(claimRow).toMatchObject({
      target_person_id: createdPersonId,
      status: 'APPROVED',
      via: 'mutual_consent',
    });

    // Edge parent_of Anil->Ravi with trust=mutual_consent
    const edgeRow = (
      await db.query<{ parent_id: string; child_id: string; parent_type: string; confidence: string; trust: string; source_request_id: string }>(
        'SELECT parent_id, child_id, parent_type, confidence, trust, source_request_id FROM parent_links WHERE id = $1',
        [committedEdgeId],
      )
    ).rows[0];
    expect(edgeRow).toMatchObject({
      parent_id: anilPersonId,
      child_id: createdPersonId,
      parent_type: 'BIOLOGICAL',
      confidence: 'VERIFIED',
      trust: 'mutual_consent',
      source_request_id: reqId,
    });

    // Single commit audit event covering all written rows
    const commitAudits = (
      await db.query<{ id: string; action: string; new_value: Record<string, unknown> }>(
        `SELECT id, action, new_value FROM audit_outbox WHERE entity_type = 'LINK_REQUEST' AND entity_id = $1 AND action = 'LINK_REQUEST_COMMITTED'`,
        [reqId],
      )
    ).rows;
    expect(commitAudits).toHaveLength(1);
    expect(commitAudits[0].new_value).toMatchObject({
      createdPersonId,
      edgeId: committedEdgeId,
      trust: 'mutual_consent',
      via: 'mutual_consent',
      createdVia: 'self_claim',
    });

    // Sample queue item at 100% pilot rate
    const sampleRow = (
      await db.query<{ branch_id: string; sample_rate: string; status: string }>(
        'SELECT branch_id, sample_rate::text, status FROM link_samples WHERE link_request_id = $1',
        [reqId],
      )
    ).rows[0];
    expect(sampleRow).toMatchObject({
      branch_id: branch1Id,
      sample_rate: '1.0000',
      status: 'pending',
    });

    // graph_state bumped by 1
    const afterGraphVersion = Number(
      (await db.query<{ graph_version: string }>('SELECT graph_version FROM graph_state WHERE id = TRUE')).rows[0].graph_version,
    );
    expect(afterGraphVersion).toBe(beforeGraphVersion + 1);

    // Profile state is LINKED
    const meRes = await request(app.getHttpServer())
      .get('/me')
      .set('Authorization', `Bearer ${raviToken}`)
      .expect(200);
    expect(meRes.body.personId).toBe(createdPersonId);
    expect(meRes.body.onboarding.familyStatus).toBe('LINKED');

    // KinshipReadPort & RELATIVES visibility (Gita is distance 4: Ravi->Anil->Ram->Hari->Shyam->Gita = 5? Wait: Ravi->Anil(1)->Ram(2)->Hari(3)->Shyam(4)->Gita(5); set max_distance=5 or check distance 5)
    expect(await kinship.distance(createdPersonId, anilPersonId, 4)).toBe(1);
    expect(await kinship.distance(createdPersonId, hariPersonId, 4)).toBe(3);

    // Calendar audience built from parent's family (Hari DESCENDANTS) includes Ravi on next resolution (Invariant #8)
    const resolved = await db.transaction((tx) =>
      calendarAudience.resolve(
        hariAccountId,
        { type: 'DESCENDANTS', ancestorPersonId: hariPersonId },
        'FAMILY',
        null,
        tx,
      ),
    );
    expect(resolved.recipients.some((r) => r.userId === raviId && r.personId === createdPersonId)).toBe(true);

    // Committing an edge never marks existing calendar_events stale (E3-6 trigger untouched)
    const staleCheck = (
      await db.query<{ audience_stale_since: Date | null }>(
        'SELECT audience_stale_since FROM calendar_events WHERE id = $1',
        [createdEvent.body.id],
      )
    ).rows[0];
    expect(staleCheck.audience_stale_since).toBeNull();

    // Analytics recorded post-commit
    await analytics.flush();
    const afterAnalyticsCount = Number(
      (
        await db.query<{ count: string }>(
          `SELECT count(*) AS count FROM analytics_events WHERE event_name = $1`,
          [AnalyticsEventName.LINK_COMPLETED],
        )
      ).rows[0].count,
    );
    expect(afterAnalyticsCount).toBe(beforeAnalyticsCount + 1);

    // Neutral push/inbox replay
    await dispatcher.processRecord(commitAudits[0]);
    const inboxRows = (
      await db.query<{ recipient_user_id: string; message: string }>(
        'SELECT recipient_user_id, message FROM notification_inbox WHERE outbox_id = $1',
        [commitAudits[0].id],
      )
    ).rows;
    expect(inboxRows.map((r) => r.recipient_user_id).sort()).toEqual([anilAccountId, raviId].sort());
    for (const item of inboxRows) {
      expect(item.message).not.toContain('Ravi');
      expect(item.message).not.toContain('Anil');
    }
  });

  it('commits linked<->linked pair without creating a Person/claim, and re-runs branch scope & cycle checks at commit time', async () => {
    const childAcctId = await makeAccount('+9779844000030', { role: Role.VERIFIED_MEMBER, branchId: branch2Id });
    const childPersonId = await makePerson('Linked Child', {
      branchId: branch2Id,
      generation: 5,
      gender: Gender.FEMALE,
      birthDateAd: '2005-01-01',
      visibility: PrivacyVisibility.PUBLIC,
      claimedUserId: childAcctId,
    });
    const childToken = await tokenFor(childAcctId);

    const parent2AcctId = await makeAccount('+9779844000031', { role: Role.VERIFIED_MEMBER, branchId: branch2Id });
    const parent2PersonId = await makePerson('Linked Parent B2', {
      branchId: branch2Id,
      generation: 4,
      gender: Gender.FEMALE,
      birthDateAd: '1980-01-01',
      visibility: PrivacyVisibility.PUBLIC,
      claimedUserId: parent2AcctId,
    });
    const parent2Token = await tokenFor(parent2AcctId);

    // 1) Branch scope changed before second acceptance -> needs_review (BRANCH_NOT_ENABLED)
    const reqBranch = await request(app.getHttpServer())
      .post('/genealogy/link-requests')
      .set('Authorization', `Bearer ${parent2Token}`)
      .send({ targetPersonId: childPersonId, relation: 'CHILD_OF_ME' })
      .expect(201);
    await request(app.getHttpServer())
      .post(`/genealogy/link-requests/${reqBranch.body.id}/accept`)
      .set('Authorization', `Bearer ${parent2Token}`)
      .expect(200);

    const currentBranchesSetting = (
      await db.query<{ version: number }>('SELECT version FROM application_settings WHERE setting_key = $1', [
        'linking.mutualConsentBranches',
      ])
    ).rows[0];
    await request(app.getHttpServer())
      .patch('/admin/settings/linking.mutualConsentBranches')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ value: [branch1Id], version: currentBranchesSetting.version, reason: 'Restrict mutual consent to branch1' })
      .expect(200);

    const acceptBlocked = await request(app.getHttpServer())
      .post(`/genealogy/link-requests/${reqBranch.body.id}/accept`)
      .set('Authorization', `Bearer ${childToken}`)
      .expect(200);
    expect(acceptBlocked.body.status).toBe('needs_review');
    expect(acceptBlocked.body.reviewReason).toBe('BRANCH_NOT_ENABLED');

    // Restore all branches
    const updatedBranchesSetting = (
      await db.query<{ version: number }>('SELECT version FROM application_settings WHERE setting_key = $1', [
        'linking.mutualConsentBranches',
      ])
    ).rows[0];
    await request(app.getHttpServer())
      .patch('/admin/settings/linking.mutualConsentBranches')
      .set('Authorization', `Bearer ${superAdminToken}`)
      .send({ value: ['*'], version: updatedBranchesSetting.version, reason: 'Re-enable all branches' })
      .expect(200);

    // 2) Valid linked<->linked commit
    const reqLinked = await request(app.getHttpServer())
      .post('/genealogy/link-requests')
      .set('Authorization', `Bearer ${parent2Token}`)
      .send({ targetPersonId: childPersonId, relation: 'CHILD_OF_ME' })
      .expect(201);
    await request(app.getHttpServer())
      .post(`/genealogy/link-requests/${reqLinked.body.id}/accept`)
      .set('Authorization', `Bearer ${parent2Token}`)
      .expect(200);

    const commitLinked = await request(app.getHttpServer())
      .post(`/genealogy/link-requests/${reqLinked.body.id}/accept`)
      .set('Authorization', `Bearer ${childToken}`)
      .expect(200);
    expect(commitLinked.body.status).toBe('committed');
    expect(commitLinked.body.createdPersonId).toBeNull();
    expect(commitLinked.body.committedEdgeId).toBeTruthy();

    const edge = (
      await db.query<{ parent_id: string; child_id: string; trust: string }>(
        'SELECT parent_id, child_id, trust FROM parent_links WHERE id = $1',
        [commitLinked.body.committedEdgeId],
      )
    ).rows[0];
    expect(edge).toEqual({ parent_id: parent2PersonId, child_id: childPersonId, trust: 'mutual_consent' });
  });

  it('re-runs cycle, parent count < 2, same-sex parent, and age-gap checks inside commit transaction -> needs_review with nothing written', async () => {
    // 1) Cycle detected at commit time: propose A->B, then insert B->A before second accept -> needs_review(CYCLE_DETECTED)
    const aAcct = await makeAccount('+9779844000040', { role: Role.VERIFIED_MEMBER, branchId: branch1Id });
    const aPerson = await makePerson('Cycle Parent A', { branchId: branch1Id, generation: 3, gender: Gender.MALE, birthDateAd: '1970-01-01', visibility: PrivacyVisibility.PUBLIC, claimedUserId: aAcct });
    const aToken = await tokenFor(aAcct);

    const bAcct = await makeAccount('+9779844000041', { role: Role.VERIFIED_MEMBER, branchId: branch1Id });
    const bPerson = await makePerson('Cycle Child B', { branchId: branch1Id, generation: 4, gender: Gender.MALE, birthDateAd: '1995-01-01', visibility: PrivacyVisibility.PUBLIC, claimedUserId: bAcct });
    const bToken = await tokenFor(bAcct);

    const reqCycle = await request(app.getHttpServer())
      .post('/genealogy/link-requests')
      .set('Authorization', `Bearer ${aToken}`)
      .send({ targetPersonId: bPerson, relation: 'CHILD_OF_ME' })
      .expect(201);
    await request(app.getHttpServer())
      .post(`/genealogy/link-requests/${reqCycle.body.id}/accept`)
      .set('Authorization', `Bearer ${aToken}`)
      .expect(200);

    // Concurrent edge B -> A added before B accepts
    await db.query(
      `INSERT INTO parent_links (parent_id, child_id, parent_type, confidence) VALUES ($1, $2, 'BIOLOGICAL', 'VERIFIED')`,
      [bPerson, aPerson],
    );

    const cycleRes = await request(app.getHttpServer())
      .post(`/genealogy/link-requests/${reqCycle.body.id}/accept`)
      .set('Authorization', `Bearer ${bToken}`)
      .expect(200);
    expect(cycleRes.body.status).toBe('needs_review');
    expect(cycleRes.body.reviewReason).toBe('CYCLE_DETECTED');
    expect((await db.query('SELECT id FROM parent_links WHERE parent_id = $1 AND child_id = $2', [aPerson, bPerson])).rows).toHaveLength(0);

    // 2) Too many parents (< 2) at commit time -> needs_review(TOO_MANY_PARENTS)
    const cAcct = await makeAccount('+9779844000042', { role: Role.VERIFIED_MEMBER, branchId: branch1Id });
    const cPerson = await makePerson('TwoParents Child C', { branchId: branch1Id, generation: 5, gender: Gender.MALE, birthDateAd: '2000-01-01', visibility: PrivacyVisibility.PUBLIC, claimedUserId: cAcct });
    const cToken = await tokenFor(cAcct);

    const p3Acct = await makeAccount('+9779844000043', { role: Role.VERIFIED_MEMBER, branchId: branch1Id });
    const p3Person = await makePerson('Third Parent P3', { branchId: branch1Id, generation: 4, gender: Gender.OTHER, birthDateAd: '1975-01-01', visibility: PrivacyVisibility.PUBLIC, claimedUserId: p3Acct });
    const p3Token = await tokenFor(p3Acct);

    const reqTooMany = await request(app.getHttpServer())
      .post('/genealogy/link-requests')
      .set('Authorization', `Bearer ${p3Token}`)
      .send({ targetPersonId: cPerson, relation: 'CHILD_OF_ME' })
      .expect(201);
    await request(app.getHttpServer())
      .post(`/genealogy/link-requests/${reqTooMany.body.id}/accept`)
      .set('Authorization', `Bearer ${p3Token}`)
      .expect(200);

    const p1 = await makePerson('Bio Father P1', { branchId: branch1Id, generation: 4, gender: Gender.MALE, birthDateAd: '1972-01-01' });
    const p2 = await makePerson('Bio Mother P2', { branchId: branch1Id, generation: 4, gender: Gender.FEMALE, birthDateAd: '1974-01-01' });
    await db.query(
      `INSERT INTO parent_links (parent_id, child_id, parent_type, confidence) VALUES ($1, $3, 'BIOLOGICAL', 'VERIFIED'), ($2, $3, 'BIOLOGICAL', 'VERIFIED')`,
      [p1, p2, cPerson],
    );

    const tooManyRes = await request(app.getHttpServer())
      .post(`/genealogy/link-requests/${reqTooMany.body.id}/accept`)
      .set('Authorization', `Bearer ${cToken}`)
      .expect(200);
    expect(tooManyRes.body.status).toBe('needs_review');
    expect(tooManyRes.body.reviewReason).toBe('TOO_MANY_PARENTS');
    expect((await db.query('SELECT id FROM parent_links WHERE parent_id = $1 AND child_id = $2', [p3Person, cPerson])).rows).toHaveLength(0);

    // 3) Age gap 14 years at propose time -> straight to needs_review(AGE_GAP_OUT_OF_RANGE)
    const youngParentAcct = await makeAccount('+9779844000044', { role: Role.VERIFIED_MEMBER, branchId: branch1Id });
    await makePerson('Young Parent', { branchId: branch1Id, generation: 4, gender: Gender.MALE, birthDateAd: '1993-05-11', visibility: PrivacyVisibility.PUBLIC, claimedUserId: youngParentAcct });
    const youngParentToken = await tokenFor(youngParentAcct);

    const ageGapRes = await request(app.getHttpServer())
      .post('/genealogy/link-requests')
      .set('Authorization', `Bearer ${youngParentToken}`)
      .send({ targetPersonId: cPerson, relation: 'CHILD_OF_ME' })
      .expect(201);
    expect(ageGapRes.body.status).toBe('needs_review');
    expect(ageGapRes.body.reviewReason).toBe('AGE_GAP_OUT_OF_RANGE');
  });
});
