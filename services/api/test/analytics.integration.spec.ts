import { Test } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as request from 'supertest';
import { randomUUID } from 'crypto';
import { AnalyticsEventName, EventAudienceScope, EventType, Role } from '@kashyap/contracts';
import { AppModule } from '../src/app.module';
import { DatabaseService } from '../src/database/database.service';
import { UserRepository } from '../src/database/repositories/user.repository';
import { SessionRepository } from '../src/database/repositories/session.repository';
import { ClaimsService } from '../src/modules/claims/claims.service';
import { NotificationDispatcherService } from '../src/modules/notifications/notification-dispatcher.service';
import { getJwtSecret, JWT_ALGORITHM, JWT_AUDIENCE, JWT_ISSUER } from '../src/modules/auth/auth.constants';
import { AnalyticsService, computeAnalyticsActorKey } from '../src/modules/analytics';
import { createDisposableDatabase, DisposableDatabase, assertDatabaseIsolation } from './helpers/disposable-db';

describe('E5-5 Pilot Analytics (A-14, real PostgreSQL & HTTP)', () => {
  const HASH_KEY = 'z'.repeat(32);
  let iso: DisposableDatabase;
  let app: INestApplication;
  let db: DatabaseService;
  let users: UserRepository;
  let analytics: AnalyticsService;
  let claimsService: ClaimsService;
  let dispatcher: NotificationDispatcherService;
  let jwtService: JwtService;
  let sessionRepo: SessionRepository;
  let branchId: string;
  let admin: { id: string; token: string; personId: string };
  let verifier: { id: string; token: string; personId: string };
  let adult: { id: string; token: string; personId: string };
  let minor: { id: string; token: string };
  let invitee: { id: string; token: string; phone: string; unclaimedPersonId: string };
  let claimant: { id: string; token: string; targetPersonId: string };

  const prevEnv = {
    ANALYTICS_ENABLED: process.env.ANALYTICS_ENABLED,
    ANALYTICS_HASH_KEY: process.env.ANALYTICS_HASH_KEY,
    MIN_AGE_ENFORCEMENT_ENABLED: process.env.MIN_AGE_ENFORCEMENT_ENABLED,
    ALLOW_SIMULATED_NOTIFICATIONS: process.env.ALLOW_SIMULATED_NOTIFICATIONS,
  };

  const auth = (u: { token: string }) => ({ Authorization: `Bearer ${u.token}` });

  beforeAll(async () => {
    process.env.ANALYTICS_ENABLED = 'true';
    process.env.ANALYTICS_HASH_KEY = HASH_KEY;
    process.env.MIN_AGE_ENFORCEMENT_ENABLED = 'true';
    process.env.ALLOW_SIMULATED_NOTIFICATIONS = 'true';

    iso = await createDisposableDatabase('analytics');
    await assertDatabaseIsolation(iso.client, iso.dbName);
    process.env.DB_NAME = iso.dbName;

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    await app.init();

    db = moduleRef.get(DatabaseService);
    users = moduleRef.get(UserRepository);
    analytics = moduleRef.get(AnalyticsService);
    claimsService = moduleRef.get(ClaimsService);
    dispatcher = moduleRef.get(NotificationDispatcherService);
    jwtService = moduleRef.get(JwtService);
    sessionRepo = moduleRef.get(SessionRepository);
    await assertDatabaseIsolation(db, iso.dbName);

    branchId = (
      await db.query("INSERT INTO branches(code, name_nepali, name_english) VALUES ('ANA1', 'परीक्षण', 'Fictional Analytics') RETURNING id")
    ).rows[0].id;

    const signAccount = async (phone: string, roles: Role[], personId?: string) => {
      const u = await users.findOrCreateByPhone(phone);
      await users.setPhoneVerified(u.id, true);
      for (const r of roles) {
        await users.assignRole(u.id, r, r === Role.SUPER_ADMIN ? undefined : branchId);
      }
      if (personId) {
        await db.query('UPDATE user_accounts SET person_id = $2 WHERE id = $1', [u.id, personId]);
      }
      const session = await sessionRepo.createSession({
        userId: u.id,
        refreshTokenHash: randomUUID(),
        devicePlatform: 'WEB',
        ipAddress: '127.0.0.1',
        userAgent: 'analytics-fixture',
        expiresAt: new Date(Date.now() + 3600000),
      });
      const token = jwtService.sign(
        { sub: u.id, sid: session.id, phoneNumber: phone, tokenType: 'access' },
        { secret: getJwtSecret(), issuer: JWT_ISSUER, audience: JWT_AUDIENCE, algorithm: JWT_ALGORITHM },
      );
      return { id: u.id, token };
    };

    const adminPerson = (
      await db.query(
        `INSERT INTO persons(branch_id, generation, gender, living_status, birth_year_bs, birth_date_ad, is_claimed)
         VALUES($1, 1, 'MALE', 'LIVING', 2030, '1973-05-01', TRUE) RETURNING id`,
        [branchId],
      )
    ).rows[0].id;
    const adminAcct = await signAccount('+9779848000001', [Role.SUPER_ADMIN, Role.VERIFIED_MEMBER], adminPerson);
    await db.query('UPDATE persons SET claimed_user_id = $2 WHERE id = $1', [adminPerson, adminAcct.id]);
    await db.query(
      "INSERT INTO person_names(person_id, language, first_name, last_name, full_name, is_primary) VALUES($1, 'en', 'Fictional', 'Admin', 'Fictional Admin', TRUE)",
      [adminPerson],
    );
    admin = { ...adminAcct, personId: adminPerson };

    const adultPerson = (
      await db.query(
        `INSERT INTO persons(branch_id, generation, gender, living_status, birth_year_bs, birth_date_ad, is_claimed)
         VALUES($1, 2, 'FEMALE', 'LIVING', 2045, '1988-06-15', TRUE) RETURNING id`,
        [branchId],
      )
    ).rows[0].id;
    const adultAcct = await signAccount('+9779848000002', [Role.VERIFIED_MEMBER], adultPerson);
    await db.query('UPDATE persons SET claimed_user_id = $2 WHERE id = $1', [adultPerson, adultAcct.id]);
    await db.query(
      "INSERT INTO person_names(person_id, language, first_name, last_name, full_name, is_primary) VALUES($1, 'en', 'Fictional', 'Adult', 'Fictional Adult', TRUE)",
      [adultPerson],
    );
    await db.query(
      "INSERT INTO parent_links(parent_id, child_id, parent_type, confidence) VALUES($1, $2, 'BIOLOGICAL', 'VERIFIED')",
      [adminPerson, adultPerson],
    );
    adult = { ...adultAcct, personId: adultPerson };

    const verifierPerson = (
      await db.query(
        `INSERT INTO persons(branch_id, generation, gender, living_status, birth_year_bs, birth_date_ad, is_claimed)
         VALUES($1, 2, 'MALE', 'LIVING', 2046, '1989-03-12', TRUE) RETURNING id`,
        [branchId],
      )
    ).rows[0].id;
    const verifierAcct = await signAccount('+9779848000006', [Role.BRANCH_VERIFIER, Role.VERIFIED_MEMBER], verifierPerson);
    await db.query('UPDATE persons SET claimed_user_id = $2 WHERE id = $1', [verifierPerson, verifierAcct.id]);
    await db.query(
      "INSERT INTO person_names(person_id, language, first_name, last_name, full_name, is_primary) VALUES($1, 'en', 'Fictional', 'Verifier', 'Fictional Verifier', TRUE)",
      [verifierPerson],
    );
    verifier = { ...verifierAcct, personId: verifierPerson };

    // Minor account (17 years old today)
    const nowYear = new Date().getUTCFullYear() - 17;
    const minorDob = `${nowYear}-01-15`;
    const minorPerson = (
      await db.query(
        `INSERT INTO persons(branch_id, generation, gender, living_status, birth_year_bs, birth_date_ad, is_claimed, is_minor_protected)
         VALUES($1, 3, 'MALE', 'LIVING', 2066, $2, TRUE, TRUE) RETURNING id`,
        [branchId, minorDob],
      )
    ).rows[0].id;
    const minorAcct = await signAccount('+9779848000003', [Role.VERIFIED_MEMBER], minorPerson);
    await db.query('UPDATE persons SET claimed_user_id = $2 WHERE id = $1', [minorPerson, minorAcct.id]);
    minor = minorAcct;

    // Unlinked invitee + unclaimed person for invitation path
    const unclaimedForInvite = (
      await db.query(
        `INSERT INTO persons(branch_id, generation, gender, living_status, birth_year_bs, birth_date_ad, is_claimed)
         VALUES($1, 3, 'FEMALE', 'LIVING', 2050, '1993-04-10', FALSE) RETURNING id`,
        [branchId],
      )
    ).rows[0].id;
    await db.query(
      "INSERT INTO person_names(person_id, language, first_name, last_name, full_name, is_primary) VALUES($1, 'en', 'Fictional', 'Invitee', 'Fictional Invitee', TRUE)",
      [unclaimedForInvite],
    );
    const inviteePhone = '+9779848000004';
    const inviteeAcct = await signAccount(inviteePhone, [Role.REGISTERED_USER]);
    invitee = { ...inviteeAcct, phone: inviteePhone, unclaimedPersonId: unclaimedForInvite };

    // Unlinked claimant + target person for review path
    const targetPerson = (
      await db.query(
        `INSERT INTO persons(branch_id, generation, gender, living_status, birth_year_bs, birth_date_ad, is_claimed)
         VALUES($1, 3, 'MALE', 'LIVING', 2052, '1995-08-20', FALSE) RETURNING id`,
        [branchId],
      )
    ).rows[0].id;
    await db.query(
      "INSERT INTO person_names(person_id, language, first_name, last_name, full_name, is_primary) VALUES($1, 'en', 'Fictional', 'Claimant', 'Fictional Claimant', TRUE)",
      [targetPerson],
    );
    const claimantAcct = await signAccount('+9779848000005', [Role.REGISTERED_USER]);
    claimant = { ...claimantAcct, targetPersonId: targetPerson };
  }, 60000);

  afterAll(async () => {
    process.env.ANALYTICS_ENABLED = prevEnv.ANALYTICS_ENABLED;
    process.env.ANALYTICS_HASH_KEY = prevEnv.ANALYTICS_HASH_KEY;
    process.env.MIN_AGE_ENFORCEMENT_ENABLED = prevEnv.MIN_AGE_ENFORCEMENT_ENABLED;
    process.env.ALLOW_SIMULATED_NOTIFICATIONS = prevEnv.ALLOW_SIMULATED_NOTIFICATIONS;
    if (app) await app.close();
    if (iso) await iso.drop();
  });

  it('writes zero rows when ANALYTICS_ENABLED is false', async () => {
    const disabledConfig = {
      analytics: { enabled: false, hashKey: HASH_KEY, retentionDays: 395 },
    };
    const offService = new AnalyticsService(db, disabledConfig as never);
    offService.record(AnalyticsEventName.CALENDAR_OPENED, adult.id, { entry: 'tab' });
    await offService.flush();
    const count = (await db.query('SELECT count(*)::int AS c FROM analytics_events')).rows[0].c;
    expect(count).toBe(0);
  });

  it('records all 12 server-side pilot events without PII, excludes minors, enforces RBAC, and purges expired rows', async () => {
    // 1. otp_requested + otp_verified (SMS)
    await request(app.getHttpServer())
      .post('/auth/test-clear-cooldown')
      .send({ phoneNumber: '+9779848000002' })
      .expect(201);
    const otpReq = await request(app.getHttpServer())
      .post('/auth/otp/request')
      .send({ phoneNumber: '+9779848000002' })
      .expect(200);
    const testOtp = await request(app.getHttpServer())
      .get('/auth/test-otp')
      .query({ phoneNumber: '+9779848000002' })
      .expect(200);
    await request(app.getHttpServer())
      .post('/auth/otp/verify')
      .send({ otpSessionId: otpReq.body.otpSessionId, code: testOtp.body.otp })
      .expect(200);

    // 2. profile_saved
    await request(app.getHttpServer())
      .post('/profile/onboarding')
      .set(auth(invitee))
      .send({
        fullName: 'Fictional Invitee',
        nameLanguage: 'en',
        birthDate: { calendar: 'AD', value: '1993-04-10' },
        fatherName: 'Fictional Father',
      })
      .expect(201);

    // 3. link_path_started (invitation) + link_completed (invitation)
    const invRes = await request(app.getHttpServer())
      .post('/person-invitations')
      .set(auth(admin))
      .send({
        creationKey: randomUUID(),
        personId: invitee.unclaimedPersonId,
        recipient: { channel: 'PHONE', value: invitee.phone },
        reason: 'Fictional pilot link test',
      })
      .expect(201);
    await request(app.getHttpServer())
      .post('/person-invitations/redeem')
      .set(auth(invitee))
      .send({ token: invRes.body.token })
      .expect(201);

    // 4. link_path_started (review) + link_completed (review)
    const claimRes = await request(app.getHttpServer())
      .post('/claims')
      .set(auth(claimant))
      .send({
        targetPersonId: claimant.targetPersonId,
        relationshipDescription: 'Fictional branch member claim',
        statementOfTruth: true,
      })
      .expect(201);
    await claimsService.tier1Review(
      claimRes.body.id,
      {
        id: verifier.id,
        roles: [Role.BRANCH_VERIFIER],
        branchIds: [branchId],
        roleAssignments: [{ role: Role.BRANCH_VERIFIER, branchId }],
      } as never,
      { decision: 'VOUCHED', notes: 'Fictional vouch' },
    );
    await claimsService.tier2Review(
      claimRes.body.id,
      { id: admin.id, roles: [Role.SUPER_ADMIN], branchIds: [] } as never,
      { decision: 'APPROVED', notes: 'Fictional approve' },
    );

    // 5. link_path_started (find_my_family)
    await request(app.getHttpServer())
      .get('/genealogy/family-suggestions')
      .set(auth(adult))
      .query({ query: 'Fictional' })
      .expect(200);

    // 6. event_published + calendar_opened + rsvp_submitted + chat_from_event
    const futureIso = new Date(Date.now() + 72 * 3600 * 1000).toISOString();
    const createdEvent = await request(app.getHttpServer())
      .post('/calendar/events')
      .set(auth(admin))
      .send({
        title: 'Secret Ceremony Title Should Not Leak',
        eventType: EventType.BRATABANDHA,
        audienceScope: EventAudienceScope.FAMILY,
        location: 'Secret Kathmandu Address Should Not Leak',
        startsAt: futureIso,
        invitedUserIds: [adult.id],
      })
      .expect(201);
    const eventId = createdEvent.body.id;

    await request(app.getHttpServer()).get('/calendar/period?source=AD&view=MONTH&date=2026-12-01').set(auth(adult)).expect(200);
    await request(app.getHttpServer()).get(`/calendar/events/${eventId}`).set(auth(adult)).expect(200);

    // RSVP first + change
    await request(app.getHttpServer())
      .post(`/calendar/events/${eventId}/rsvp`)
      .set(auth(adult))
      .send({ response: 'GOING' })
      .expect(201);
    await request(app.getHttpServer())
      .post(`/calendar/events/${eventId}/rsvp`)
      .set(auth(adult))
      .send({ response: 'MAYBE' })
      .expect(201);

    // chat_from_event: message_organizer, group_created, card_shared
    const orgChat = await request(app.getHttpServer())
      .post(`/chat/event-organizers/${eventId}`)
      .set(auth(adult))
      .expect(201);
    await request(app.getHttpServer())
      .post(`/chat/conversations/${orgChat.body.id}/messages`)
      .set(auth(adult))
      .send({ content: 'Private chat message text must never appear in analytics', clientMessageId: randomUUID(), eventId })
      .expect(201);
    await request(app.getHttpServer())
      .post(`/chat/event-groups/${eventId}`)
      .set(auth(admin))
      .send({})
      .expect(201);

    // 7. push_received + push_opened
    const outbox = (
      await db.query(
        `INSERT INTO audit_outbox(action, entity_type, entity_id, actor_id, status, notification_status)
         VALUES('CLAIM_SUBMIT', 'PROFILE_CLAIM', $1, $2, 'PENDING', 'PENDING') RETURNING *`,
        [randomUUID(), adult.id],
      )
    ).rows[0];
    await dispatcher.processRecord(outbox);
    const dispatchRow = (
      await db.query(
        `SELECT id FROM notification_dispatches WHERE outbox_id = $1 AND recipient_user_id = $2 AND channel = 'PUSH'`,
        [outbox.id, adult.id],
      )
    ).rows[0];
    await request(app.getHttpServer())
      .post(`/notifications/${dispatchRow.id}/received`)
      .set(auth(adult))
      .send({})
      .expect(201);
    const inboxPage = await request(app.getHttpServer()).get('/notifications').set(auth(adult)).expect(200);
    await request(app.getHttpServer())
      .post(`/notifications/${inboxPage.body.items[0].id}/read`)
      .set(auth(adult))
      .expect(201);

    // 8. error_shown
    await request(app.getHttpServer())
      .get(`/calendar/events/${randomUUID()}`)
      .set(auth(adult))
      .expect(404);

    // 9. Minor exclusion: minor performs calendar_opened and receives 404 error
    await request(app.getHttpServer()).get('/calendar/period?source=AD&view=MONTH&date=2026-12-01').set(auth(minor)).expect(200);
    await request(app.getHttpServer()).get(`/calendar/events/${randomUUID()}`).set(auth(minor)).expect(404);

    await analytics.flush();

    const rows = (await db.query('SELECT event_name, actor_key, properties FROM analytics_events ORDER BY occurred_at')).rows;
    const names = new Set(rows.map((r: { event_name: string }) => r.event_name));
    expect(Object.values(AnalyticsEventName).filter((expected) => !names.has(expected))).toEqual([]);

    // Privacy assertions: no raw IDs, phones, emails, titles, locations, or message text anywhere
    const serialized = JSON.stringify(rows);
    for (const secret of [
      admin.id,
      adult.id,
      minor.id,
      invitee.id,
      claimant.id,
      '9848000001',
      '9848000002',
      'Secret Ceremony Title',
      'Secret Kathmandu Address',
      'Private chat message text',
    ]) {
      expect(serialized).not.toContain(secret);
    }

    // Minor account has 0 rows
    const minorKey = computeAnalyticsActorKey(minor.id, HASH_KEY);
    expect(rows.filter((r: { actor_key: string | null }) => r.actor_key === minorKey)).toHaveLength(0);

    // Adult actor key matches HMAC
    const adultKey = computeAnalyticsActorKey(adult.id, HASH_KEY);
    expect(rows.filter((r: { actor_key: string | null }) => r.actor_key === adultKey).length).toBeGreaterThan(0);

    // RBAC on aggregate endpoint: 401 unauth, 403 non-super-admin, 200 super-admin with no actor keys
    await request(app.getHttpServer()).get('/analytics/daily').expect(401);
    await request(app.getHttpServer()).get('/analytics/daily').set(auth(adult)).expect(403);
    const aggRes = await request(app.getHttpServer()).get('/analytics/daily').set(auth(admin)).expect(200);
    expect(aggRes.body.items.length).toBeGreaterThanOrEqual(12);
    expect(JSON.stringify(aggRes.body)).not.toContain(adultKey);
    expect(JSON.stringify(aggRes.body)).not.toContain('actorKey');
    expect(JSON.stringify(aggRes.body)).not.toContain('actor_key');

    // Retention purge test
    const expiredId = (
      await db.query(
        `INSERT INTO analytics_events(event_name, occurred_at, actor_key, properties)
         VALUES('calendar_opened', NOW() - INTERVAL '400 days', $1, '{"entry":"tab"}'::jsonb) RETURNING id`,
        [adultKey],
      )
    ).rows[0].id;
    const purged = await analytics.purgeExpired();
    expect(purged).toBe(1);
    const stillThere = (await db.query('SELECT id FROM analytics_events WHERE id = $1', [expiredId])).rows;
    expect(stillThere).toHaveLength(0);
    expect((await db.query('SELECT count(*)::int AS c FROM analytics_events')).rows[0].c).toBeGreaterThanOrEqual(12);
  });

  it('F-2: defaults analyticsOptOut=false, deletes rows and drops events on opt-out, records again when toggled back, and keeps anonymous events', async () => {
    const adultKey = computeAnalyticsActorKey(adult.id, HASH_KEY);
    const adminKey = computeAnalyticsActorKey(admin.id, HASH_KEY);

    // Default state in /profile/me and /profile/privacy
    const meBefore = await request(app.getHttpServer()).get('/profile/me').set(auth(adult)).expect(200);
    expect(meBefore.body.privacy.analyticsOptOut).toBe(false);
    const privacyBefore = await request(app.getHttpServer()).get('/profile/privacy').set(auth(adult)).expect(200);
    expect(privacyBefore.body.analyticsOptOut).toBe(false);

    // Ensure both adult and admin have rows, plus an anonymous (null actor) row
    analytics.record(AnalyticsEventName.CALENDAR_OPENED, adult.id, { entry: 'tab' });
    analytics.record(AnalyticsEventName.CALENDAR_OPENED, admin.id, { entry: 'tab' });
    analytics.record(AnalyticsEventName.OTP_REQUESTED, null, { channel: 'sms' });
    await analytics.flush();

    expect((await db.query('SELECT count(*)::int AS c FROM analytics_events WHERE actor_key = $1', [adultKey])).rows[0].c).toBeGreaterThan(0);
    const adminCountBefore = (await db.query('SELECT count(*)::int AS c FROM analytics_events WHERE actor_key = $1', [adminKey])).rows[0].c;
    const anonCountBefore = (await db.query('SELECT count(*)::int AS c FROM analytics_events WHERE actor_key IS NULL')).rows[0].c;
    expect(adminCountBefore).toBeGreaterThan(0);
    expect(anonCountBefore).toBeGreaterThan(0);

    // Member opts out via PUT /profile/privacy -> rows deleted immediately (doc 19 §3, doc 18 §4)
    const putOptOut = await request(app.getHttpServer())
      .put('/profile/privacy')
      .set(auth(adult))
      .send({ analyticsOptOut: true })
      .expect(200);
    expect(putOptOut.body.analyticsOptOut).toBe(true);

    const meAfterOut = await request(app.getHttpServer()).get('/profile/me').set(auth(adult)).expect(200);
    expect(meAfterOut.body.privacy.analyticsOptOut).toBe(true);
    expect((await db.query('SELECT count(*)::int AS c FROM analytics_events WHERE actor_key = $1', [adultKey])).rows[0].c).toBe(0);
    // Other users' rows and anonymous rows stay intact
    expect((await db.query('SELECT count(*)::int AS c FROM analytics_events WHERE actor_key = $1', [adminKey])).rows[0].c).toBe(adminCountBefore);
    expect((await db.query('SELECT count(*)::int AS c FROM analytics_events WHERE actor_key IS NULL')).rows[0].c).toBe(anonCountBefore);

    // Opted-out account records nothing; anonymous (null actor) events remain unaffected
    analytics.record(AnalyticsEventName.CALENDAR_OPENED, adult.id, { entry: 'home_header' });
    analytics.record(AnalyticsEventName.OTP_REQUESTED, null, { channel: 'email' });
    await analytics.flush();
    expect((await db.query('SELECT count(*)::int AS c FROM analytics_events WHERE actor_key = $1', [adultKey])).rows[0].c).toBe(0);
    expect((await db.query('SELECT count(*)::int AS c FROM analytics_events WHERE actor_key IS NULL')).rows[0].c).toBe(anonCountBefore + 1);

    // Toggling back via PATCH /profile/profile re-enables recording
    const patchOptIn = await request(app.getHttpServer())
      .patch('/profile/profile')
      .set(auth(adult))
      .send({ privacy: { analyticsOptOut: false } })
      .expect(200);
    expect(patchOptIn.body.privacy.analyticsOptOut).toBe(false);

    analytics.record(AnalyticsEventName.CALENDAR_OPENED, adult.id, { entry: 'deep_link' });
    await analytics.flush();
    expect((await db.query('SELECT count(*)::int AS c FROM analytics_events WHERE actor_key = $1', [adultKey])).rows[0].c).toBe(1);

    // Minor remains excluded even with analyticsOptOut=false
    const minorKey = computeAnalyticsActorKey(minor.id, HASH_KEY);
    analytics.record(AnalyticsEventName.CALENDAR_OPENED, minor.id, { entry: 'tab' });
    await analytics.flush();
    expect((await db.query('SELECT count(*)::int AS c FROM analytics_events WHERE actor_key = $1', [minorKey])).rows[0].c).toBe(0);
  });
});
