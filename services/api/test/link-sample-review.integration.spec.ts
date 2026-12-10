import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test, TestingModule } from '@nestjs/testing';
import { EventAudienceScope, Gender, LivingStatus, PrivacyVisibility, Role } from '@kashyap/contracts';
import { createHmac, randomUUID } from 'crypto';
import * as request from 'supertest';
import { AppModule } from '../src/app.module';
import { DatabaseService } from '../src/database/database.service';
import { PersonRepository } from '../src/database/repositories/person.repository';
import { SessionRepository } from '../src/database/repositories/session.repository';
import { UserRepository } from '../src/database/repositories/user.repository';
import { getJwtSecret, JWT_ALGORITHM, JWT_AUDIENCE, JWT_ISSUER } from '../src/modules/auth/auth.constants';
import { CalendarAudienceReresolveService } from '../src/modules/calendar/calendar-audience-reresolve.service';
import {
  KinshipReadPort,
  LINK_SAMPLE_RNG,
  LinkSampleEscalationPollerService,
  LinkService,
} from '../src/modules/genealogy';
import { NotificationDispatcherService } from '../src/modules/notifications/notification-dispatcher.service';
import { assertDatabaseIsolation, createDisposableDatabase, DisposableDatabase } from './helpers/disposable-db';

describe('E3-5 + AC-REV-1 Link sample review, deadline escalation, GA sampling & revert (hosted integration)', () => {
  let isoDb: DisposableDatabase;
  let moduleRef: TestingModule;
  let app: INestApplication;
  let db: DatabaseService;
  let jwt: JwtService;
  let sessions: SessionRepository;
  let users: UserRepository;
  let persons: PersonRepository;
  let kinship: KinshipReadPort;
  let linkService: LinkService;
  let escalationPoller: LinkSampleEscalationPollerService;
  let reresolve: CalendarAudienceReresolveService;
  let dispatcher: NotificationDispatcherService;

  let currentRandomRoll = 0.99;

  let branch1Id: string;
  let branch2Id: string;

  let superAdminId: string;
  let superAdminToken: string;

  let verifier1Id: string;
  let verifier1Token: string;

  let verifier2Id: string;
  let verifier2Token: string;

  let hariId: string;
  let hariPersonId: string;
  let hariToken: string;

  let anilId: string;
  let anilPersonId: string;
  let anilToken: string;

  let anilSpouseId: string;
  let anilSpousePersonId: string;
  let anilSpouseToken: string;

  const inviteHashKey = 'isolated-e3-5-access-invite-key-32';
  let phoneSeq = 100;

  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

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
    opts: {
      dobAd?: string;
      fullName?: string;
      fatherName?: string;
      role?: Role;
      branchId?: string;
      inviteIssuerPersonId?: string;
      createdAt?: Date;
    } = {},
  ) => {
    const phone = `+9779848${String(++phoneSeq).padStart(6, '0')}`;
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
            ...(opts.fatherName ? { fatherName: opts.fatherName } : {}),
          },
        }),
        acct.id,
      ]);
    }
    if (opts.createdAt) {
      await db.query('UPDATE user_accounts SET created_at = $1 WHERE id = $2', [opts.createdAt.toISOString(), acct.id]);
    }
    if (opts.inviteIssuerPersonId) {
      const h = createHmac('sha256', inviteHashKey).update(`sms:${phone}`).digest('hex');
      await db.query(
        `INSERT INTO access_invites (
           destination_hash, destination_hint, channel, issuer_kind, issuer_account_id, issuer_person_id,
           status, expires_at, used_by, used_at
         ) VALUES ($1, '+977******', 'sms', 'member', $2, $3, 'used', NOW() + INTERVAL '10 days', $4, NOW())`,
        [h, anilId, opts.inviteIssuerPersonId, acct.id],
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

  const updateSetting = async (key: string, value: unknown) => {
    const listRes = await request(app.getHttpServer()).get('/admin/settings').set(auth(superAdminToken)).expect(200);
    const current = (listRes.body as Array<{ key: string; version: number }>).find((s) => s.key === key);
    if (!current) throw new Error(`Missing setting ${key}`);
    await request(app.getHttpServer())
      .patch(`/admin/settings/${key}`)
      .set(auth(superAdminToken))
      .send({ value, version: current.version, reason: 'Fictional E3-5 integration test configuration' })
      .expect(200);
  };

  const commitMutualLink = async (
    proposerToken: string,
    acceptorToken: string,
    targetPersonId: string,
    relation: 'PARENT_OF_ME' | 'CHILD_OF_ME' = 'PARENT_OF_ME',
  ): Promise<{ requestId: string; sampleId: string | null }> => {
    const proposeRes = await request(app.getHttpServer())
      .post('/genealogy/link-requests')
      .set(auth(proposerToken))
      .send({ targetPersonId, relation })
      .expect(201);
    const requestId = proposeRes.body.id as string;

    await request(app.getHttpServer())
      .post(`/genealogy/link-requests/${requestId}/accept`)
      .set(auth(proposerToken))
      .expect(200);

    const commitRes = await request(app.getHttpServer())
      .post(`/genealogy/link-requests/${requestId}/accept`)
      .set(auth(acceptorToken))
      .expect(200);
    expect(commitRes.body.status).toBe('committed');

    const sampleRow = (
      await db.query<{ id: string }>('SELECT id FROM link_samples WHERE link_request_id = $1', [requestId])
    ).rows[0];
    return { requestId, sampleId: sampleRow?.id ?? null };
  };

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.ACCESS_INVITE_HASH_KEY = inviteHashKey;
    isoDb = await createDisposableDatabase('e3_5_link_review');
    await assertDatabaseIsolation(isoDb.client, isoDb.dbName);

    moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(LINK_SAMPLE_RNG)
      .useValue(() => currentRandomRoll)
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();

    db = moduleRef.get(DatabaseService);
    await assertDatabaseIsolation(db, isoDb.dbName);
    jwt = moduleRef.get(JwtService);
    sessions = moduleRef.get(SessionRepository);
    users = moduleRef.get(UserRepository);
    persons = moduleRef.get(PersonRepository);
    kinship = moduleRef.get(KinshipReadPort);
    linkService = moduleRef.get(LinkService);
    escalationPoller = moduleRef.get(LinkSampleEscalationPollerService);
    reresolve = moduleRef.get(CalendarAudienceReresolveService);
    dispatcher = moduleRef.get(NotificationDispatcherService);

    branch1Id = (
      await db.query<{ id: string }>(
        "INSERT INTO branches (name_nepali, name_english, code) VALUES ('शाखा क', 'Fictional Branch Alpha', 'E35A') RETURNING id",
      )
    ).rows[0].id;
    branch2Id = (
      await db.query<{ id: string }>(
        "INSERT INTO branches (name_nepali, name_english, code) VALUES ('शाखा ख', 'Fictional Branch Beta', 'E35B') RETURNING id",
      )
    ).rows[0].id;

    superAdminId = await makeAccount({ role: Role.SUPER_ADMIN, dobAd: '1970-01-01', fullName: 'Fictional Super Admin' });
    superAdminToken = await tokenFor(superAdminId);

    verifier1Id = await makeAccount({
      role: Role.BRANCH_VERIFIER,
      branchId: branch1Id,
      dobAd: '1972-02-02',
      fullName: 'Fictional Verifier One',
    });
    verifier1Token = await tokenFor(verifier1Id);

    verifier2Id = await makeAccount({
      role: Role.BRANCH_VERIFIER,
      branchId: branch2Id,
      dobAd: '1973-03-03',
      fullName: 'Fictional Verifier Two',
    });
    verifier2Token = await tokenFor(verifier2Id);

    hariId = await makeAccount({ role: Role.VERIFIED_MEMBER, branchId: branch1Id, dobAd: '1960-01-01', fullName: 'Hari Adhikari' });
    hariPersonId = await makePerson('Hari Adhikari', {
      branchId: branch1Id,
      generation: 1,
      gender: Gender.MALE,
      birthDateAd: '1960-01-01',
      birthYearBs: 2016,
      claimedUserId: hariId,
    });
    hariToken = await tokenFor(hariId);

    anilId = await makeAccount({ role: Role.VERIFIED_MEMBER, branchId: branch1Id, dobAd: '1985-05-10', fullName: 'Anil Adhikari' });
    anilPersonId = await makePerson('Anil Adhikari', {
      branchId: branch1Id,
      generation: 2,
      gender: Gender.MALE,
      birthDateAd: '1985-05-10',
      birthYearBs: 2042,
      claimedUserId: anilId,
    });
    anilToken = await tokenFor(anilId);

    anilSpouseId = await makeAccount({
      role: Role.BRANCH_VERIFIER,
      branchId: branch1Id,
      dobAd: '1987-06-15',
      fullName: 'Sita Adhikari',
    });
    await users.assignRole(anilSpouseId, Role.VERIFIED_MEMBER, branch1Id);
    anilSpousePersonId = await makePerson('Sita Adhikari', {
      branchId: branch1Id,
      generation: 2,
      gender: Gender.FEMALE,
      birthDateAd: '1987-06-15',
      birthYearBs: 2044,
      claimedUserId: anilSpouseId,
    });
    anilSpouseToken = await tokenFor(anilSpouseId);

    await db.query("INSERT INTO parent_links (parent_id, child_id, confidence) VALUES ($1, $2, 'VERIFIED')", [
      hariPersonId,
      anilPersonId,
    ]);
    await db.query(
      "INSERT INTO spouse_links (person_id, spouse_id, status, confidence) VALUES ($1, $2, 'CURRENT', 'VERIFIED'), ($2, $1, 'CURRENT', 'VERIFIED')",
      [anilPersonId, anilSpousePersonId],
    );
  }, 60000);

  afterAll(async () => {
    if (app) await app.close();
    if (isoDb) await isoDb.drop();
  });

  it('Review queue API: branch-scoped oldest-first list, detail with self_reported markers & duplicate candidates, and 07 §2 independence rule', async () => {
    // Seed a near-threshold unclaimed sibling (score in [0.55, 0.70) -> commits, visible in review detail!)
    const nearSiblingId = await makePerson('Raju Adhikari', {
      branchId: branch1Id,
      generation: 3,
      gender: Gender.MALE,
      birthYearBs: 2064,
    });
    await db.query("INSERT INTO parent_links (parent_id, child_id, confidence) VALUES ($1, $2, 'VERIFIED')", [
      anilPersonId,
      nearSiblingId,
    ]);

    try {

    const ravi1Id = await makeAccount({
      dobAd: '2007-05-10',
      fullName: 'Ravi Adhikari',
      fatherName: 'Anil Adhikari',
      inviteIssuerPersonId: anilPersonId,
    });
    const ravi1Token = await tokenFor(ravi1Id);
    const { sampleId: sample1Id } = await commitMutualLink(ravi1Token, anilToken, anilPersonId, 'PARENT_OF_ME');
    expect(sample1Id).toBeTruthy();

    // Create a second sample in branch2 to verify branch scoping
    const b2ParentId = await makeAccount({
      role: Role.VERIFIED_MEMBER,
      branchId: branch2Id,
      dobAd: '1980-04-10',
      fullName: 'Bikram Koirala',
    });
    const b2ParentPersonId = await makePerson('Bikram Koirala', {
      branchId: branch2Id,
      generation: 2,
      gender: Gender.MALE,
      birthDateAd: '1980-04-10',
      claimedUserId: b2ParentId,
    });
    const b2ParentToken = await tokenFor(b2ParentId);
    const b2ChildId = await makeAccount({
      dobAd: '2006-08-20',
      fullName: 'Kiran Koirala',
      fatherName: 'Bikram Koirala',
      inviteIssuerPersonId: b2ParentPersonId,
    });
    const b2ChildToken = await tokenFor(b2ChildId);
    const { sampleId: sample2Id } = await commitMutualLink(b2ChildToken, b2ParentToken, b2ParentPersonId, 'PARENT_OF_ME');
    expect(sample2Id).toBeTruthy();

    // Unauthenticated & regular member rejected
    await request(app.getHttpServer()).get('/admin/link-samples').expect(401);
    await request(app.getHttpServer()).get('/admin/link-samples').set(auth(ravi1Token)).expect(403);
    await request(app.getHttpServer()).get(`/admin/link-samples/${sample1Id}`).set(auth(ravi1Token)).expect(403);

    // Branch1 verifier sees ONLY branch1 sample, not branch2 sample
    const v1List = await request(app.getHttpServer()).get('/admin/link-samples').set(auth(verifier1Token)).expect(200);
    expect(v1List.body.items.map((i: { id: string }) => i.id)).toEqual([sample1Id]);
    expect(v1List.body.items[0].reviewDeadlineAt).toBeTruthy();

    // Branch2 verifier gets 403 on branch1 sample detail & decision
    await request(app.getHttpServer()).get(`/admin/link-samples/${sample1Id}`).set(auth(verifier2Token)).expect(403);
    await request(app.getHttpServer())
      .post(`/admin/link-samples/${sample1Id}/decision`)
      .set(auth(verifier2Token))
      .send({ decision: 'keep' })
      .expect(403);

    // Super Admin sees both, oldest first
    const saList = await request(app.getHttpServer()).get('/admin/link-samples').set(auth(superAdminToken)).expect(200);
    const saIds = saList.body.items.map((i: { id: string }) => i.id);
    expect(saIds.indexOf(sample1Id)).toBeLessThan(saIds.indexOf(sample2Id));

    // 07 §2 Independence rule: Anil's spouse (Branch Verifier in branch1, distance 1 from Anil) is blocked (403 neutral code)
    const indepDetail = await request(app.getHttpServer())
      .get(`/admin/link-samples/${sample1Id}`)
      .set(auth(anilSpouseToken))
      .expect(403);
    expect(indepDetail.body.code).toBe('REVIEWER_INDEPENDENCE_VIOLATION');
    const indepDecide = await request(app.getHttpServer())
      .post(`/admin/link-samples/${sample1Id}/decision`)
      .set(auth(anilSpouseToken))
      .send({ decision: 'keep' })
      .expect(403);
    expect(indepDecide.body.code).toBe('REVIEWER_INDEPENDENCE_VIOLATION');

    // Also grant Anil BRANCH_VERIFIER to verify party himself is blocked (403 neutral code)
    await users.assignRole(anilId, Role.BRANCH_VERIFIER, branch1Id);
    const partyDecide = await request(app.getHttpServer())
      .post(`/admin/link-samples/${sample1Id}/decision`)
      .set(auth(anilToken))
      .send({ decision: 'keep' })
      .expect(403);
    expect(partyDecide.body.code).toBe('REVIEWER_INDEPENDENCE_VIOLATION');
    await users.revokeRole(anilId, Role.BRANCH_VERIFIER, branch1Id);

    // Independent verifier1 sees committed facts, self_reported markers, no phone/PII leaks
    const detailRes = await request(app.getHttpServer())
      .get(`/admin/link-samples/${sample1Id}`)
      .set(auth(verifier1Token))
      .expect(200);
    expect(detailRes.body.selfReportedMarkers).toMatchObject({
      isNewcomerCommit: true,
      personCreatedVia: 'self_claim',
      birthSource: 'self_reported',
      nameSource: 'self_reported',
      claimVia: 'mutual_consent',
      edgeTrust: 'mutual_consent',
    });
    expect(detailRes.body.child).toMatchObject({
      displayName: 'Ravi Adhikari',
      birthSource: 'self_reported',
      nameSource: 'self_reported',
      createdVia: 'self_claim',
    });
    expect(detailRes.body.duplicateCandidates.some((c: { personId: string }) => c.personId === nearSiblingId)).toBe(true);
    expect(JSON.stringify(detailRes.body)).not.toContain('+977');
    expect(detailRes.body.parentAccountId).toBeUndefined();
    expect(detailRes.body.childAccountId).toBeUndefined();

    // Members never see scores in link-requests
    const mineRes = await request(app.getHttpServer()).get('/genealogy/link-requests').set(auth(ravi1Token)).expect(200);
    expect(JSON.stringify(mineRes.body)).not.toContain('matchScore');

    // Verifier1 approves (keep) sample1, verifier2 approves sample2
    const keepRes = await request(app.getHttpServer())
      .post(`/admin/link-samples/${sample1Id}/decision`)
      .set(auth(verifier1Token))
      .send({ decision: 'approve', reason: 'Verified valid parent-child link' })
      .expect(200);
    expect(keepRes.body.sample.status).toBe('kept');
    expect(keepRes.body.edgeArchived).toBe(false);

    // Double decision fails with 409
    await request(app.getHttpServer())
      .post(`/admin/link-samples/${sample1Id}/decision`)
      .set(auth(verifier1Token))
      .send({ decision: 'revert', reason: 'Too late' })
      .expect(409);

    await request(app.getHttpServer())
      .post(`/admin/link-samples/${sample2Id}/decision`)
      .set(auth(verifier2Token))
      .send({ decision: 'keep', reason: 'Confirmed' })
      .expect(200);
    } finally {
      // Cleanup nearSiblingId
      await db.query('DELETE FROM parent_links WHERE parent_id = $1 AND child_id = $2', [anilPersonId, nearSiblingId]);
      await db.query('UPDATE persons SET is_archived = TRUE WHERE id = $1', [nearSiblingId]);
    }
  });

  it('AC-GEN-06-9: 7-day pilot deadline escalates overdue samples to Super Admin exactly once without auto-approving or auto-reverting edge', async () => {
    const raviEscId = await makeAccount({
      dobAd: '2007-09-12',
      fullName: 'Ravi Escalate',
      fatherName: 'Anil Adhikari',
      inviteIssuerPersonId: anilPersonId,
    });
    const raviEscToken = await tokenFor(raviEscId);
    const { requestId, sampleId } = await commitMutualLink(raviEscToken, anilToken, anilPersonId, 'PARENT_OF_ME');
    expect(sampleId).toBeTruthy();

    const sampleRow = (
      await db.query<{ created_at: Date; review_deadline_at: Date }>(
        'SELECT created_at, review_deadline_at FROM link_samples WHERE id = $1',
        [sampleId],
      )
    ).rows[0];
    const diffDays = (sampleRow.review_deadline_at.getTime() - sampleRow.created_at.getTime()) / 86_400_000;
    expect(diffDays).toBeCloseTo(7, 2);

    // Before 7 days: no escalation
    expect(await escalationPoller.escalateOverdueSamples(new Date(sampleRow.review_deadline_at.getTime() - 60_000))).toBe(0);

    // At 7 days: escalates exactly once
    expect(await escalationPoller.escalateOverdueSamples(sampleRow.review_deadline_at)).toBe(1);
    expect(await escalationPoller.escalateOverdueSamples(new Date(sampleRow.review_deadline_at.getTime() + 60_000))).toBe(0);

    // Audit event written once; edge stays VERIFIED and link_request stays committed
    const escAudits = (
      await db.query(
        "SELECT id FROM audit_outbox WHERE entity_type = 'LINK_SAMPLE' AND entity_id = $1 AND action = 'LINK_SAMPLE_ESCALATED'",
        [sampleId],
      )
    ).rows;
    expect(escAudits).toHaveLength(1);

    const lrRow = (
      await db.query<{ status: string; committed_edge_id: string }>(
        'SELECT status, committed_edge_id FROM link_requests WHERE id = $1',
        [requestId],
      )
    ).rows[0];
    expect(lrRow.status).toBe('committed');
    const edgeRow = (
      await db.query<{ confidence: string }>('SELECT confidence FROM parent_links WHERE id = $1', [lrRow.committed_edge_id])
    ).rows[0];
    expect(edgeRow.confidence).toBe('VERIFIED');

    // Branch verifier cannot see escalated list or count or decide escalated sample; Super Admin can
    await request(app.getHttpServer()).get('/admin/link-samples?status=escalated').set(auth(verifier1Token)).expect(403);
    await request(app.getHttpServer()).get('/admin/link-samples/escalated/count').set(auth(verifier1Token)).expect(403);
    await request(app.getHttpServer())
      .post(`/admin/link-samples/${sampleId}/decision`)
      .set(auth(verifier1Token))
      .send({ decision: 'keep' })
      .expect(403);

    const escListRes = await request(app.getHttpServer())
      .get('/admin/link-samples?status=escalated')
      .set(auth(superAdminToken))
      .expect(200);
    expect(escListRes.body.items.some((i: { id: string }) => i.id === sampleId)).toBe(true);

    const countRes = await request(app.getHttpServer())
      .get('/admin/link-samples/escalated/count')
      .set(auth(superAdminToken))
      .expect(200);
    expect(countRes.body.escalatedCount).toBeGreaterThanOrEqual(1);
    expect(countRes.body.count).toBe(countRes.body.escalatedCount);

    // Super Admin resolves escalated sample as kept
    await request(app.getHttpServer())
      .post(`/admin/link-samples/${sampleId}/decision`)
      .set(auth(superAdminToken))
      .send({ decision: 'keep', reason: 'Super Admin post-escalation confirmation' })
      .expect(200);
  });

  it('AC-REV-1: newcomer revert in one tx archives edge (fires E3-6 cascade + re-resolve), revokes claim, archives Person (link_reverted), unlinks account & removes VERIFIED_MEMBER while keeping profile and notifying both sides', async () => {
    const raviRevId = await makeAccount({
      dobAd: '2007-04-15',
      fullName: 'Ravi Revert',
      fatherName: 'Anil Adhikari',
      inviteIssuerPersonId: anilPersonId,
    });
    const raviRevToken = await tokenFor(raviRevId);
    const { requestId, sampleId } = await commitMutualLink(raviRevToken, anilToken, anilPersonId, 'PARENT_OF_ME');
    expect(sampleId).toBeTruthy();

    const committedReq = (
      await db.query<{ created_person_id: string }>('SELECT created_person_id FROM link_requests WHERE id = $1', [requestId])
    ).rows[0];
    const createdPersonId = committedReq.created_person_id;
    expect(createdPersonId).toBeTruthy();

    // Hari publishes a DESCENDANTS event (should include Ravi)
    const previewRes = await request(app.getHttpServer())
      .post('/calendar/events/preview')
      .set(auth(hariToken))
      .send({
        audienceScope: EventAudienceScope.FAMILY,
        audienceSelection: { type: 'DESCENDANTS', ancestorPersonId: hariPersonId },
      })
      .expect(201);
    const eventRes = await request(app.getHttpServer())
      .post('/calendar/events')
      .set(auth(hariToken))
      .send({
        title: 'Fictional Family Gathering',
        eventType: 'GENERAL_EVENT',
        startsAt: new Date(Date.now() + 86_400_000 * 3).toISOString(),
        audienceScope: EventAudienceScope.FAMILY,
        audienceSelection: { type: 'DESCENDANTS', ancestorPersonId: hariPersonId },
        audiencePreviewId: previewRes.body.previewId,
      })
      .expect(201);
    const eventId = eventRes.body.id as string;

    // Ravi can currently see the event
    await request(app.getHttpServer()).get(`/calendar/events/${eventId}`).set(auth(raviRevToken)).expect(200);

    const vBefore = BigInt(
      (await db.query<{ graph_version: string }>('SELECT graph_version FROM graph_state WHERE id = TRUE')).rows[0].graph_version,
    );

    // Independent verifier reverts the sample
    const revertRes = await request(app.getHttpServer())
      .post(`/admin/link-samples/${sampleId}/decision`)
      .set(auth(verifier1Token))
      .send({ decision: 'revert', reason: 'Fictional AC-REV-1 revert test' })
      .expect(200);
    expect(revertRes.body).toMatchObject({
      linkRequestStatus: 'reverted',
      edgeArchived: true,
      personArchived: true,
      claimRevoked: true,
      verifiedRoleRemoved: true,
    });

    // Edge deleted, graph_version bumped, event marked stale in the same tx
    expect(
      (await db.query('SELECT id FROM parent_links WHERE parent_id = $1 AND child_id = $2', [anilPersonId, createdPersonId]))
        .rows,
    ).toHaveLength(0);
    const vAfter = BigInt(
      (await db.query<{ graph_version: string }>('SELECT graph_version FROM graph_state WHERE id = TRUE')).rows[0].graph_version,
    );
    expect(vAfter).toBeGreaterThan(vBefore);
    const staleRow = (
      await db.query<{ audience_stale_since: Date | null }>('SELECT audience_stale_since FROM calendar_events WHERE id = $1', [
        eventId,
      ])
    ).rows[0];
    expect(staleRow.audience_stale_since).not.toBeNull();

    // Run E3-6 re-resolution job -> Ravi loses access (404)
    await reresolve.processPendingReresolutions();
    await request(app.getHttpServer()).get(`/calendar/events/${eventId}`).set(auth(raviRevToken)).expect(404);

    // Claim revoked, Person archived with reason link_reverted, account unlinked, profile kept, VERIFIED_MEMBER removed
    const claimRow = (
      await db.query<{ status: string }>('SELECT status FROM profile_claims WHERE target_person_id = $1', [createdPersonId])
    ).rows[0];
    expect(claimRow.status).toBe('REVOKED');

    const personRow = (
      await db.query<{ is_archived: boolean; archive_reason: string; is_claimed: boolean; claimed_user_id: string | null }>(
        'SELECT is_archived, archive_reason, is_claimed, claimed_user_id FROM persons WHERE id = $1',
        [createdPersonId],
      )
    ).rows[0];
    expect(personRow).toEqual({
      is_archived: true,
      archive_reason: 'link_reverted',
      is_claimed: false,
      claimed_user_id: null,
    });

    const meRes = await request(app.getHttpServer()).get('/me').set(auth(raviRevToken)).expect(200);
    expect(meRes.body.personId).toBeUndefined();
    expect(meRes.body.onboarding.familyStatus).toBe('UNLINKED');
    expect(meRes.body.personalProfile.fullName).toBe('Ravi Revert');
    expect(meRes.body.roles).not.toContain(Role.VERIFIED_MEMBER);

    // KinshipReadPort sees null distance
    expect(await kinship.distance(anilPersonId, createdPersonId, 4)).toBeNull();

    // Exactly 1 audit event and neutral inbox items for both parties
    const revertAudits = (
      await db.query<{ id: string }>(
        "SELECT id FROM audit_outbox WHERE entity_type = 'LINK_REQUEST' AND entity_id = $1 AND action = 'LINK_REQUEST_REVERTED'",
        [requestId],
      )
    ).rows;
    expect(revertAudits).toHaveLength(1);

    const inboxRows = (
      await db.query<{ recipient_user_id: string; message: string; destination: string }>(
        'SELECT recipient_user_id, message, destination FROM notification_inbox WHERE outbox_id = $1',
        [revertAudits[0].id],
      )
    ).rows;
    expect(inboxRows.map((r) => r.recipient_user_id).sort()).toEqual([anilId, raviRevId].sort());
    for (const row of inboxRows) {
      expect(row.destination).toBe('/link-requests');
      expect(row.message).not.toContain('Ravi');
      expect(row.message).not.toContain('Anil');
    }

    // Dispatcher handles LINK_REQUEST_REVERTED cleanly
    const fullAudit = (await db.query('SELECT * FROM audit_outbox WHERE id = $1', [revertAudits[0].id])).rows[0];
    await dispatcher.processRecord(fullAudit);
  });

  it('Newcomer revert preserves VERIFIED_MEMBER when account holds it from another source, and linked<->linked revert archives only the edge', async () => {
    // 1. Newcomer with pre-existing VERIFIED_MEMBER in branch2
    const multiRoleChildId = await makeAccount({
      role: Role.VERIFIED_MEMBER,
      branchId: branch2Id,
      dobAd: '2007-03-11',
      fullName: 'Ravi MultiRole',
      fatherName: 'Anil Adhikari',
      inviteIssuerPersonId: anilPersonId,
    });
    const multiRoleChildToken = await tokenFor(multiRoleChildId);
    const { sampleId: multiSampleId } = await commitMutualLink(
      multiRoleChildToken,
      anilToken,
      anilPersonId,
      'PARENT_OF_ME',
    );
    const revMulti = await request(app.getHttpServer())
      .post(`/admin/link-samples/${multiSampleId}/decision`)
      .set(auth(verifier1Token))
      .send({ decision: 'revert', reason: 'Check role preservation' })
      .expect(200);
    expect(revMulti.body.personArchived).toBe(true);
    const remainingRoles = (
      await db.query<{ role: string; branch_id: string | null }>(
        'SELECT role, branch_id FROM user_roles WHERE user_id = $1',
        [multiRoleChildId],
      )
    ).rows;
    expect(remainingRoles).toContainEqual({ role: Role.VERIFIED_MEMBER, branch_id: branch2Id });

    // 2. Linked<->linked revert archives only the edge
    const linkedChildId = await makeAccount({
      role: Role.VERIFIED_MEMBER,
      branchId: branch1Id,
      dobAd: '2006-02-14',
      fullName: 'Suman Linked',
      fatherName: 'Anil Adhikari',
    });
    const linkedChildPersonId = await makePerson('Suman Linked', {
      branchId: branch1Id,
      generation: 3,
      gender: Gender.MALE,
      birthDateAd: '2006-02-14',
      claimedUserId: linkedChildId,
    });
    const linkedChildToken = await tokenFor(linkedChildId);
    const { requestId: linkedReqId, sampleId: linkedSampleId } = await commitMutualLink(
      linkedChildToken,
      anilToken,
      anilPersonId,
      'PARENT_OF_ME',
    );
    const linkedRev = await request(app.getHttpServer())
      .post(`/admin/link-samples/${linkedSampleId}/decision`)
      .set(auth(verifier1Token))
      .send({ decision: 'revert', reason: 'Linked pair revert check' })
      .expect(200);
    expect(linkedRev.body).toMatchObject({
      linkRequestStatus: 'reverted',
      edgeArchived: true,
      personArchived: false,
      claimRevoked: false,
      verifiedRoleRemoved: false,
    });
    const linkedPersonAfter = (
      await db.query<{ is_archived: boolean; claimed_user_id: string | null }>(
        'SELECT is_archived, claimed_user_id FROM persons WHERE id = $1',
        [linkedChildPersonId],
      )
    ).rows[0];
    expect(linkedPersonAfter).toEqual({ is_archived: false, claimed_user_id: linkedChildId });
    expect(
      (await db.query<{ status: string }>('SELECT status FROM link_requests WHERE id = $1', [linkedReqId])).rows[0].status,
    ).toBe('reverted');
  });

  it('AC-GEN-06-8: GA config triggers (20% random, score within 0.1 of threshold, cross-branch parent, parent < 30d, child < 30d) + 14-day GA deadline', async () => {
    const oldDate = new Date(Date.now() - 45 * 86_400_000);
    await updateSetting('linking.sampleReviewDeadlineDays', 14);
    await updateSetting('linking.gaSamplingEnabled', true);

    try {
      const oldParentId = await makeAccount({
        role: Role.VERIFIED_MEMBER,
        branchId: branch1Id,
        dobAd: '1980-01-10',
        fullName: 'Gopal Adhikari',
        createdAt: oldDate,
      });
      const oldParentPersonId = await makePerson('Gopal Adhikari', {
        branchId: branch1Id,
        generation: 2,
        gender: Gender.MALE,
        birthDateAd: '1980-01-10',
        claimedUserId: oldParentId,
      });
      const oldParentToken = await tokenFor(oldParentId);

      // Helper for GA linked<->linked commit with controllable score/branch/account ages
      const runGaCase = async (opts: {
        roll: number;
        childCreatedAt: Date;
        childBranchId: string;
        childName: string;
        fatherNameHint?: string;
        matchScoreOverride?: number;
      }) => {
        currentRandomRoll = opts.roll;
        const cId = await makeAccount({
          role: Role.VERIFIED_MEMBER,
          branchId: opts.childBranchId,
          dobAd: '2004-03-10',
          fullName: opts.childName,
          fatherName: opts.fatherNameHint,
          createdAt: opts.childCreatedAt,
        });
        const cPersonId = await makePerson(opts.childName, {
          branchId: opts.childBranchId,
          generation: 3,
          gender: Gender.MALE,
          birthDateAd: '2004-03-10',
          claimedUserId: cId,
        });
        const cToken = await tokenFor(cId);
        const prop = await request(app.getHttpServer())
          .post('/genealogy/link-requests')
          .set(auth(cToken))
          .send({ targetPersonId: oldParentPersonId, relation: 'PARENT_OF_ME' })
          .expect(201);
        const reqId = prop.body.id as string;
        if (opts.matchScoreOverride !== undefined) {
          await db.query('UPDATE link_requests SET match_score = $1 WHERE id = $2', [opts.matchScoreOverride, reqId]);
        }
        await request(app.getHttpServer()).post(`/genealogy/link-requests/${reqId}/accept`).set(auth(cToken)).expect(200);
        await request(app.getHttpServer())
          .post(`/genealogy/link-requests/${reqId}/accept`)
          .set(auth(oldParentToken))
          .expect(200);
        const sample = (
          await db.query<{ id: string; sample_rate: string; sample_reason: string; created_at: Date; review_deadline_at: Date }>(
            'SELECT id, sample_rate::text, sample_reason, created_at, review_deadline_at FROM link_samples WHERE link_request_id = $1',
            [reqId],
          )
        ).rows[0];
        // Clean up edge so subsequent cases can link cleanly
        await db.query('DELETE FROM parent_links WHERE parent_id = $1 AND child_id = $2', [oldParentPersonId, cPersonId]);
        return sample ?? null;
      };

      // Negative miss: old parent, old child, same branch, score far from 0.8 (0.55), roll 0.99 -> NOT sampled
      expect(
        await runGaCase({
          roll: 0.99,
          childCreatedAt: oldDate,
          childBranchId: branch1Id,
          childName: 'Nabin Adhikari',
          matchScoreOverride: 0.55,
        }),
      ).toBeNull();

      // Trigger 1: 20% random hit (roll 0.10) + verify 14-day GA deadline
      const t1 = await runGaCase({
        roll: 0.1,
        childCreatedAt: oldDate,
        childBranchId: branch1Id,
        childName: 'Nabin Two',
        matchScoreOverride: 0.55,
      });
      expect(t1).toMatchObject({ sample_rate: '0.2000', sample_reason: 'ga_random_20_percent' });
      expect((t1!.review_deadline_at.getTime() - t1!.created_at.getTime()) / 86_400_000).toBeCloseTo(14, 2);

      // Trigger 2: score within 0.1 of threshold (0.72 vs 0.80)
      const t2 = await runGaCase({
        roll: 0.99,
        childCreatedAt: oldDate,
        childBranchId: branch1Id,
        childName: 'Nabin Three',
        matchScoreOverride: 0.72,
      });
      expect(t2).toMatchObject({ sample_rate: '1.0000', sample_reason: 'ga_score_near_threshold' });

      // Trigger 3: cross-branch parent
      const t3 = await runGaCase({
        roll: 0.99,
        childCreatedAt: oldDate,
        childBranchId: branch2Id,
        childName: 'Nabin Four',
        matchScoreOverride: 0.55,
      });
      expect(t3).toMatchObject({ sample_rate: '1.0000', sample_reason: 'ga_cross_branch_parent' });

      // Trigger 5: child account < 30 days old
      const t5 = await runGaCase({
        roll: 0.99,
        childCreatedAt: new Date(Date.now() - 5 * 86_400_000),
        childBranchId: branch1Id,
        childName: 'Nabin Five',
        matchScoreOverride: 0.55,
      });
      expect(t5).toMatchObject({ sample_rate: '1.0000', sample_reason: 'ga_new_account_child' });

      // Trigger 4: parent account < 30 days old
      const newParentId = await makeAccount({
        role: Role.VERIFIED_MEMBER,
        branchId: branch1Id,
        dobAd: '1981-01-10',
        fullName: 'NewParent Adhikari',
        createdAt: new Date(Date.now() - 5 * 86_400_000),
      });
      const newParentPersonId = await makePerson('NewParent Adhikari', {
        branchId: branch1Id,
        generation: 2,
        gender: Gender.MALE,
        birthDateAd: '1981-01-10',
        claimedUserId: newParentId,
      });
      const newParentToken = await tokenFor(newParentId);
      const oldChildId = await makeAccount({
        role: Role.VERIFIED_MEMBER,
        branchId: branch1Id,
        dobAd: '2004-04-10',
        fullName: 'OldChild Adhikari',
        createdAt: oldDate,
      });
      await makePerson('OldChild Adhikari', {
        branchId: branch1Id,
        generation: 3,
        gender: Gender.MALE,
        birthDateAd: '2004-04-10',
        claimedUserId: oldChildId,
      });
      const oldChildToken = await tokenFor(oldChildId);
      currentRandomRoll = 0.99;
      const pRes = await request(app.getHttpServer())
        .post('/genealogy/link-requests')
        .set(auth(oldChildToken))
        .send({ targetPersonId: newParentPersonId, relation: 'PARENT_OF_ME' })
        .expect(201);
      await db.query('UPDATE link_requests SET match_score = 0.55 WHERE id = $1', [pRes.body.id]);
      await request(app.getHttpServer()).post(`/genealogy/link-requests/${pRes.body.id}/accept`).set(auth(oldChildToken)).expect(200);
      await request(app.getHttpServer()).post(`/genealogy/link-requests/${pRes.body.id}/accept`).set(auth(newParentToken)).expect(200);
      const t4 = (
        await db.query<{ sample_rate: string; sample_reason: string }>(
          'SELECT sample_rate::text, sample_reason FROM link_samples WHERE link_request_id = $1',
          [pRes.body.id],
        )
      ).rows[0];
      expect(t4).toEqual({ sample_rate: '1.0000', sample_reason: 'ga_new_account_parent' });
      expect(linkService).toBeDefined();
    } finally {
      await updateSetting('linking.gaSamplingEnabled', false);
      await updateSetting('linking.sampleReviewDeadlineDays', 7);
    }
  });
});
