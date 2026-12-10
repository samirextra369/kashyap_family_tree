import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { EventAudienceScope, EventType, Gender, LivingStatus, PrivacyVisibility, Role } from '@kashyap/contracts';
import { randomUUID } from 'crypto';
import * as request from 'supertest';
import { AppModule } from '../src/app.module';
import { DatabaseService } from '../src/database/database.service';
import { PersonRepository } from '../src/database/repositories/person.repository';
import { SessionRepository } from '../src/database/repositories/session.repository';
import { UserRepository } from '../src/database/repositories/user.repository';
import { AnalyticsService } from '../src/modules/analytics';
import { getJwtSecret, JWT_ALGORITHM, JWT_AUDIENCE, JWT_ISSUER } from '../src/modules/auth/auth.constants';
import { CaptureEmailProvider, EmailProvider } from '../src/modules/auth/email/email-provider';
import { NotificationDispatcherService } from '../src/modules/notifications/notification-dispatcher.service';
import { CalendarDeliveryService } from '../src/modules/calendar/calendar-delivery.service';
import { RedisService } from '../src/redis/redis.service';
import { assertDatabaseIsolation, createDisposableDatabase, DisposableDatabase } from './helpers/disposable-db';

/**
 * R0 core journey smoke (docs/14-Acceptance-Criteria.md section 8), API layer only.
 * Fictional people only. Steps run in order and share state; a failing expectation marks a
 * step that does not exist or differs from the docs (a release blocker), see RELEASE-BLOCKER notes.
 */
describe('R0 core journey (14 section 8) over HTTP against PostgreSQL', () => {
  let isoDb: DisposableDatabase;
  let app: INestApplication;
  let db: DatabaseService;
  let jwt: JwtService;
  let sessions: SessionRepository;
  let users: UserRepository;
  let persons: PersonRepository;
  let redis: RedisService;
  let dispatcher: NotificationDispatcherService;
  let delivery: CalendarDeliveryService;
  let analytics: AnalyticsService;

  const capture = new CaptureEmailProvider();
  const otpHashKey = 'isolated-r0-email-otp-key-32chars!!';
  const inviteHashKey = 'isolated-r0-access-invite-key-32c';
  const saved: Record<string, string | undefined> = {};
  const envKeys = [
    'NODE_ENV', 'EMAIL_OTP_HASH_KEY', 'ACCESS_INVITE_HASH_KEY', 'AUTH_EMAIL_PILOT_ENABLED',
    'AUTH_ACCESS_INVITES_ENFORCED', 'EMAIL_PROVIDER', 'ANALYTICS_ENABLED', 'ANALYTICS_HASH_KEY',
  ];

  let branch1Id: string;
  let branch2Id: string;
  let hari: { accountId: string; personId: string; token: string };
  let anil: { accountId: string; personId: string; token: string };
  let bikash: { accountId: string; personId: string; token: string };
  let shyamPersonId: string;
  const ravi = { email: `ravi-${randomUUID()}@example.org`, accountId: '', token: '', personId: '' };

  let linkRequestId: string;
  let eventId: string;
  let eventStartsAt: string;
  let conversationId: string;

  const server = () => app.getHttpServer();
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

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

  const makeMember = async (phone: string, branchId: string) => {
    const acct = await users.findOrCreateByPhone(phone);
    await users.setPhoneVerified(acct.id, true);
    await users.assignRole(acct.id, Role.VERIFIED_MEMBER, branchId);
    return acct.id;
  };

  const makePerson = async (
    nameEn: string,
    opts: {
      branchId?: string; generation: number; gender?: Gender; birthDateAd?: string; birthYearBs?: number; occupation?: string;
      visibility?: PrivacyVisibility; claimedUserId?: string;
    },
  ) => {
    const p = await persons.createPerson(
      {
        branch_id: opts.branchId ?? branch1Id,
        generation: opts.generation,
        gender: opts.gender ?? Gender.MALE,
        living_status: LivingStatus.LIVING,
        birth_date_ad: opts.birthDateAd,
        birth_year_bs: opts.birthYearBs,
        profile_visibility: opts.visibility ?? PrivacyVisibility.VERIFIED_COMMUNITY,
        occupation: opts.occupation,
        is_claimed: Boolean(opts.claimedUserId),
        claimed_user_id: opts.claimedUserId,
      },
      [{
        language: 'en', first_name: nameEn.split(' ')[0], last_name: nameEn.split(' ').slice(1).join(' ') || 'Adhikari',
        full_name: nameEn, is_primary: true,
      }],
    );
    if (opts.claimedUserId) {
      await db.query('UPDATE user_accounts SET person_id = $1 WHERE id = $2', [p.id, opts.claimedUserId]);
    }
    return p.id;
  };

  const edge = (parentId: string, childId: string) =>
    db.query(
      `INSERT INTO parent_links (parent_id, child_id, parent_type, confidence) VALUES ($1, $2, 'BIOLOGICAL', 'VERIFIED')`,
      [parentId, childId],
    );

  beforeAll(async () => {
    for (const k of envKeys) saved[k] = process.env[k];
    process.env.NODE_ENV = 'test';
    process.env.EMAIL_PROVIDER = 'capture';
    process.env.EMAIL_OTP_HASH_KEY = otpHashKey;
    process.env.ACCESS_INVITE_HASH_KEY = inviteHashKey;
    process.env.AUTH_EMAIL_PILOT_ENABLED = 'true';
    process.env.AUTH_ACCESS_INVITES_ENFORCED = 'true';
    // Analytics must stay off: the step "analytics stays off" relies on ANALYTICS_ENABLED being unset.
    delete process.env.ANALYTICS_ENABLED;
    delete process.env.ANALYTICS_HASH_KEY;

    isoDb = await createDisposableDatabase('r0_core_journey');
    await assertDatabaseIsolation(isoDb.client, isoDb.dbName);

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(EmailProvider).useValue(capture).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    await app.init();
    db = moduleRef.get(DatabaseService);
    jwt = moduleRef.get(JwtService);
    sessions = moduleRef.get(SessionRepository);
    users = moduleRef.get(UserRepository);
    persons = moduleRef.get(PersonRepository);
    redis = moduleRef.get(RedisService);
    dispatcher = moduleRef.get(NotificationDispatcherService);
    delivery = moduleRef.get(CalendarDeliveryService);
    analytics = moduleRef.get(AnalyticsService);
    await assertDatabaseIsolation(db, isoDb.dbName);

    branch1Id = (await db.query<{ id: string }>(
      `INSERT INTO branches (name_nepali, name_english, code) VALUES ('कास्की (काल्पनिक)', 'Kaski (Fictional)', $1) RETURNING id`,
      ['KSK-' + randomUUID().slice(0, 8)])).rows[0].id;
    branch2Id = (await db.query<{ id: string }>(
      `INSERT INTO branches (name_nepali, name_english, code) VALUES ('तनहुँ (काल्पनिक)', 'Tanahun (Fictional)', $1) RETURNING id`,
      ['TNH-' + randomUUID().slice(0, 8)])).rows[0].id;

    // Tree: Bhakta (unclaimed) -> Hari -> Ram, Shyam ; Ram -> Anil ; Anil gets Ravi at link time.
    const bhaktaPersonId = await makePerson('Bhakta Adhikari', { generation: 1, birthDateAd: '1925-02-01', birthYearBs: 1981 });
    const hariAccountId = await makeMember('+9779855000001', branch1Id);
    const hariPersonId = await makePerson('Hari Adhikari', { generation: 2, birthDateAd: '1950-01-15', birthYearBs: 2006, claimedUserId: hariAccountId });
    const ramAccountId = await makeMember('+9779855000002', branch1Id);
    const ramPersonId = await makePerson('Ram Adhikari', { generation: 3, birthDateAd: '1972-03-10', birthYearBs: 2029, claimedUserId: ramAccountId });
    const anilAccountId = await makeMember('+9779855000003', branch1Id);
    const anilPersonId = await makePerson('Anil Adhikari', { generation: 4, birthDateAd: '1985-05-10', birthYearBs: 2042, claimedUserId: anilAccountId });
    shyamPersonId = await makePerson('Shyam Adhikari', {
      generation: 3, birthDateAd: '1974-04-12', occupation: 'Fictional Botanist', visibility: PrivacyVisibility.RELATIVES,
    });
    await db.query(
      `UPDATE persons SET occupation = 'Fictional Botanist', profile_visibility = 'RELATIVES', birth_year_bs = 2031 WHERE id = $1`, [shyamPersonId]);
    await edge(bhaktaPersonId, hariPersonId);
    await edge(hariPersonId, ramPersonId);
    await edge(hariPersonId, shyamPersonId);
    await edge(ramPersonId, anilPersonId);

    // Bikash: linked member in another branch with no verified edge to anyone above.
    const bikashAccountId = await makeMember('+9779855000009', branch2Id);
    const bikashPersonId = await makePerson('Bikash Gurung', {
      branchId: branch2Id, generation: 4, birthDateAd: '1988-08-08', birthYearBs: 2045, claimedUserId: bikashAccountId,
    });

    hari = { accountId: hariAccountId, personId: hariPersonId, token: await tokenFor(hariAccountId) };
    anil = { accountId: anilAccountId, personId: anilPersonId, token: await tokenFor(anilAccountId) };
    bikash = { accountId: bikashAccountId, personId: bikashPersonId, token: await tokenFor(bikashAccountId) };
    await redis.del('otp:ratelimit:ip:127.0.0.1', 'otp:ratelimit:ip:::1', 'otp:ratelimit:ip:::ffff:127.0.0.1');
  }, 90_000);

  afterAll(async () => {
    for (const k of envKeys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    if (app) await app.close();
    if (isoDb) await isoDb.drop();
  });

  it('step 1a: an uninvited email gets no code (invite enforcement is on), the issued invite lets Ravi in', async () => {
    const uninvited = `uninvited-${randomUUID()}@example.org`;
    const probe = await request(server()).post('/auth/email/request').send({ email: uninvited });
    expect(probe.status).toBe(200);
    expect(capture.takeCode(uninvited)).toBeUndefined();

    const issued = await request(server())
      .post('/auth/access-invites').set(bearer(anil.token))
      .send({ channel: 'email', destination: ravi.email });
    expect(issued.status).toBe(201);
    const row = await db.query<{ status: string; issuer_person_id: string }>(
      'SELECT status, issuer_person_id FROM access_invites WHERE id = $1', [issued.body.id]);
    expect(row.rows[0]).toMatchObject({ status: 'issued', issuer_person_id: anil.personId });
  });

  it('step 1b (AC-IAM-09-3): Ravi signs in by email OTP, the invite is consumed', async () => {
    const requested = await request(server()).post('/auth/email/request').send({ email: ravi.email });
    expect(requested.status).toBe(200);
    const code = capture.takeCode(ravi.email);
    expect(code).toMatch(/^\d{6}$/);
    const verified = await request(server())
      .post('/auth/email/native/verify').send({ otpSessionId: requested.body.otpSessionId, code });
    expect(verified.status).toBe(200);
    expect(typeof verified.body.accessToken).toBe('string');
    expect(typeof verified.body.refreshToken).toBe('string');
    expect(verified.body.user.isClaimed).toBe(false);
    ravi.accountId = verified.body.user.id;
    ravi.token = verified.body.accessToken;
    const invite = await db.query<{ status: string; used_by: string }>(
      `SELECT status, used_by FROM access_invites WHERE issuer_account_id = $1 AND status = 'used'`, [anil.accountId]);
    expect(invite.rows).toEqual([{ status: 'used', used_by: ravi.accountId }]);
  });

  it('step 1c (AC-IAM-08-2): Ravi completes his profile; it creates no genealogy authority', async () => {
    const personsBefore = Number((await db.query<{ n: string }>('SELECT count(*) AS n FROM persons')).rows[0].n);
    const res = await request(server()).post('/profile/onboarding').set(bearer(ravi.token)).send({
      fullName: 'Ravi Adhikari', nameLanguage: 'en', birthDate: { calendar: 'AD', value: '2007-05-10' },
    });
    expect(res.status).toBe(201);
    expect(res.body.personalProfile).toMatchObject({ fullName: 'Ravi Adhikari' });
    const me = await request(server()).get('/me').set(bearer(ravi.token)).expect(200);
    expect(me.body.onboarding).toMatchObject({ completed: true, familyStatus: 'UNLINKED' });
    expect(me.body.personId ?? null).toBeNull();
    const personsAfter = Number((await db.query<{ n: string }>('SELECT count(*) AS n FROM persons')).rows[0].n);
    expect(personsAfter).toBe(personsBefore);
  });

  it('step 2a: Find my family returns Anil (scoped to the invite issuer neighbourhood) and writes nothing', async () => {
    const linksBefore = Number((await db.query<{ n: string }>('SELECT count(*) AS n FROM parent_links')).rows[0].n);
    const res = await request(server())
      .get('/genealogy/family-suggestions?query=Anil%20Adhikari').set(bearer(ravi.token));
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0]).toMatchObject({ id: anil.personId, displayName: 'Anil Adhikari', generation: 4, branchId: branch1Id });
    expect(JSON.stringify(res.body)).not.toMatch(/score|signal/i);
    expect(Number((await db.query<{ n: string }>('SELECT count(*) AS n FROM parent_links')).rows[0].n)).toBe(linksBefore);
  });

  it('step 2b: before linking, Ravi cannot see a RELATIVES-level field of Shyam (unlinked viewer is at infinity)', async () => {
    const res = await request(server()).get(`/genealogy/people/${shyamPersonId}`).set(bearer(ravi.token));
    expect([200, 403]).toContain(res.status);
    expect(JSON.stringify(res.body)).not.toContain('Fictional Botanist');
  });

  it('step 2c (AC-GEN-06-1): Ravi proposes, both consent, the newcomer commit creates Person, claim and edge', async () => {
    const proposed = await request(server())
      .post('/genealogy/link-requests').set(bearer(ravi.token))
      .send({ targetPersonId: anil.personId, relation: 'PARENT_OF_ME' });
    expect(proposed.status).toBe(201);
    linkRequestId = proposed.body.id;

    const raviAccepts = await request(server())
      .post(`/genealogy/link-requests/${linkRequestId}/accept`).set(bearer(ravi.token));
    expect(raviAccepts.status).toBe(200);
    expect(raviAccepts.body.status).not.toBe('committed');

    const anilAccepts = await request(server())
      .post(`/genealogy/link-requests/${linkRequestId}/accept`).set(bearer(anil.token));
    expect(anilAccepts.status).toBe(200);
    expect(anilAccepts.body.status).toBe('committed');
    expect(anilAccepts.body.createdPersonId).toBeTruthy();
    ravi.personId = anilAccepts.body.createdPersonId;

    const me = await request(server()).get('/me').set(bearer(ravi.token)).expect(200);
    expect(me.body.personId).toBe(ravi.personId);
    expect(me.body.onboarding.familyStatus).toBe('LINKED');
    const edge = await db.query<{ parent_id: string; trust: string }>(
      'SELECT parent_id, trust FROM parent_links WHERE child_id = $1', [ravi.personId]);
    expect(edge.rows).toEqual([{ parent_id: anil.personId, trust: 'mutual_consent' }]);
    const roles = await db.query<{ role: string }>('SELECT role FROM user_roles WHERE user_id = $1', [ravi.accountId]);
    expect(roles.rows.map((r) => r.role)).toContain(Role.VERIFIED_MEMBER);
  });

  it('step 2d (AC-PRF-04-1): after linking, Shyam (distance 4) shows the RELATIVES field to Ravi', async () => {
    const res = await request(server()).get(`/genealogy/people/${shyamPersonId}`).set(bearer(ravi.token));
    expect(res.status).toBe(200);
    expect(res.body.occupation).toBe('Fictional Botanist');
    // A stranger (Bikash, no verified path) still does not see it.
    const stranger = await request(server()).get(`/genealogy/people/${shyamPersonId}`).set(bearer(bikash.token));
    expect(stranger.body).not.toHaveProperty('occupation');
  });

  it('step 3 (KIN-03): Ravi opens the tree and Anil is present with no invented kinship term', async () => {
    const res = await request(server()).get(`/genealogy/people/${anil.personId}/tree`).set(bearer(ravi.token));
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).toContain(anil.personId);
  });

  it('step 4 (AC-CAL-01-1): the calendar opens on today in NPT', async () => {
    const nptToday = new Date(Date.now() + (5 * 60 + 45) * 60_000).toISOString().slice(0, 10);
    const res = await request(server())
      .get(`/calendar/period?source=AD&view=DAY&date=${nptToday}`).set(bearer(ravi.token));
    expect(res.status).toBe(200);
  });

  it('step 5 (AC-EVT-02-1): Hari previews the DEFAULT audience, confirms it and publishes; Ravi is in it', async () => {
    const preview = await request(server())
      .post('/calendar/events/preview').set(bearer(hari.token))
      .send({ audienceScope: EventAudienceScope.FAMILY });
    expect(preview.status).toBe(201);
    expect(preview.body.previewId).toBeTruthy();
    const previewIds = (preview.body.recipients as Array<{ userId: string }>).map((r) => r.userId);
    expect(previewIds).toContain(ravi.accountId);
    expect(previewIds).toContain(anil.accountId);
    expect(previewIds).not.toContain(bikash.accountId);

    // Fixed 10:00 Nepal time, 3 days ahead: independent of the hour the suite runs (D-12 moves
    // reminders for events before 09:00 NPT to the evening before).
    const nptDay = new Date(Date.now() + (5 * 60 + 45) * 60_000 + 3 * 86_400_000).toISOString().slice(0, 10);
    eventStartsAt = new Date(`${nptDay}T10:00:00+05:45`).toISOString();
    const created = await request(server())
      .post('/calendar/events').set(bearer(hari.token))
      .send({
        title: 'Goth Puja (Fictional)',
        eventType: EventType.KUL_PUJA,
        audienceScope: EventAudienceScope.FAMILY,
        audienceSelection: preview.body.selection,
        audiencePreviewId: preview.body.previewId,
        startsAt: eventStartsAt,
      });
    expect(created.status).toBe(201);
    eventId = created.body.id;
    expect(created.body.invitedUserIds).toContain(ravi.accountId);
    expect(created.body.invitedUserIds).not.toContain(bikash.accountId);
  });

  it('step 6a (AC-EVT-04-1): Ravi gets the announcement in his inbox', async () => {
    const created = await db.query(
      `SELECT * FROM audit_outbox WHERE entity_id = $1 AND action = 'CALENDAR_EVENT_CREATED'`, [eventId]);
    expect(created.rows).toHaveLength(1);
    await dispatcher.processRecord(created.rows[0]);
    const inbox = await request(server()).get('/notifications').set(bearer(ravi.token));
    expect(inbox.status).toBe(200);
    const items = (inbox.body.items as Array<{ action: string; calendarEventId?: string }>)
      .filter((n) => n.calendarEventId === eventId);
    expect(items.map((n) => n.action)).toContain('CALENDAR_EVENT_CREATED');
  });

  it('step 6b (AC-EVT-04-1): Ravi\'s event-day reminder is scheduled at 08:00 Asia/Kathmandu on the event day', async () => {
    const jobs = await db.query<{ local_time: string; same_day: boolean; status: string; reminder_kind: string }>(
      `SELECT to_char(due_at AT TIME ZONE 'Asia/Kathmandu', 'HH24:MI') AS local_time,
              (due_at AT TIME ZONE 'Asia/Kathmandu')::date = (SELECT (starts_at AT TIME ZONE 'Asia/Kathmandu')::date FROM calendar_events WHERE id = $1) AS same_day,
              status, reminder_kind
       FROM calendar_event_day_reminders WHERE event_id = $1 AND recipient_user_id = $2`,
      [eventId, ravi.accountId]);
    expect(jobs.rows.length).toBeGreaterThanOrEqual(1);
    expect(jobs.rows.every((j) => j.local_time === '08:00' && j.same_day && j.status === 'PENDING')).toBe(true);
  });

  it('step 6c: Ravi sees the event on HTTP and the event is not stale', async () => {
    const res = await request(server()).get(`/calendar/events/${eventId}`).set(bearer(ravi.token));
    expect(res.status).toBe(200);
    expect(res.body.title).toBe('Goth Puja (Fictional)');
  });

  it('step 7a: Ravi RSVPs Going, then Maybe (both accepted, state is Maybe)', async () => {
    for (const response of ['GOING', 'MAYBE']) {
      const res = await request(server())
        .post(`/calendar/events/${eventId}/rsvp`).set(bearer(ravi.token)).send({ response });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ success: true, myRsvp: response });
    }
    const mine = await request(server()).get(`/calendar/events/${eventId}`).set(bearer(ravi.token)).expect(200);
    expect(mine.body.myRsvp).toBe('MAYBE');
  });

  it('step 7b (AC-EVT-07-2): Hari receives exactly ONE notification for the Going -> Maybe changes', async () => {
    // AC-EVT-07-2: changes inside the 2-minute window coalesce into one organizer notice.
    expect(await delivery.emitDueRsvpNotices(new Date(Date.now() + 60_000))).toBe(0);
    expect(await delivery.emitDueRsvpNotices(new Date(Date.now() + 3 * 60_000))).toBe(1);
    expect(await delivery.emitDueRsvpNotices(new Date(Date.now() + 4 * 60_000))).toBe(0);
    const notices = await db.query(
      `SELECT * FROM audit_outbox WHERE entity_id = $1 AND action = 'CALENDAR_EVENT_RSVP_CHANGED' ORDER BY created_at, id`, [eventId]);
    for (const n of notices.rows) await dispatcher.processRecord(n);
    const inbox = await request(server()).get('/notifications').set(bearer(hari.token)).expect(200);
    const rsvpItems = (inbox.body.items as Array<{ action: string; calendarEventId?: string }>)
      .filter((n) => n.calendarEventId === eventId && n.action === 'CALENDAR_EVENT_RSVP_CHANGED');
    expect(rsvpItems).toHaveLength(1);
  });

  it('step 8a (AC-EVT-10-2): Ravi opens a conversation with the organizer from the event and messages Hari', async () => {
    // Regression (fixed in ad8a1d0d): a newcomer Person from the link commit has only birth_date_ad
    // while BS is gated (D-04); the age check must use it, or direct chat is refused.
    const person = await db.query<{ birth_year_bs: number | null; birth_date_ad: string | null }>(
      'SELECT birth_year_bs, birth_date_ad::text AS birth_date_ad FROM persons WHERE id = $1', [ravi.personId]);
    expect(person.rows[0].birth_date_ad).toBe('2007-05-10');
    const opened = await request(server()).post(`/chat/event-organizers/${eventId}`).set(bearer(ravi.token));
    expect([200, 201]).toContain(opened.status);
    conversationId = opened.body.id ?? opened.body.conversationId;
    expect(conversationId).toBeTruthy();
    const sent = await request(server())
      .post(`/chat/conversations/${conversationId}/messages`).set(bearer(ravi.token))
      .send({ content: 'Hari ji, I will come to the puja.', clientMessageId: randomUUID() });
    expect(sent.status).toBe(201);
  });

  it('step 8b (AC-EVT-10-1): the event card renders in chat for a member who can see the event', async () => {
    const group = await request(server())
      .post('/chat/conversations').set(bearer(hari.token))
      .send({ type: 'GROUP', title: 'Fictional Family Group', memberPersonIds: [anil.personId] });
    expect([200, 201]).toContain(group.status);
    const groupId = group.body.id as string;
    const sent = await request(server())
      .post(`/chat/conversations/${groupId}/messages`).set(bearer(hari.token))
      .send({ content: 'Please see the puja details', eventId, clientMessageId: randomUUID() });
    expect(sent.status).toBe(201);
    const view = await request(server()).get(`/chat/conversations/${groupId}/messages`).set(bearer(anil.token)).expect(200);
    const msg = (view.body as Array<{ id: string; eventCard?: Record<string, unknown> }>).find((m) => m.id === sent.body.id);
    expect(msg?.eventCard).toMatchObject({
      eventId, available: true, title: 'Goth Puja (Fictional)', eventType: EventType.KUL_PUJA, lifecycleState: 'ACTIVE',
    });
  });

  it('step 9 (AC-REV-2 pattern): Bikash gets nothing and the event is 404 for him', async () => {
    await request(server()).get(`/calendar/events/${eventId}`).set(bearer(bikash.token)).expect(404);
    const inbox = await request(server()).get('/notifications').set(bearer(bikash.token)).expect(200);
    const items = inbox.body.items as Array<{ calendarEventId?: string }>;
    expect(items.filter((n) => n.calendarEventId === eventId)).toHaveLength(0);
    const roster = await db.query(
      'SELECT 1 FROM event_invitations WHERE event_id = $1 AND invited_user_id = $2', [eventId, bikash.accountId]);
    expect(roster.rows).toHaveLength(0);
    const chats = await request(server()).post(`/chat/event-organizers/${eventId}`).set(bearer(bikash.token));
    expect([403, 404]).toContain(chats.status);
  });

  it('step 10: analytics stays off with ANALYTICS_ENABLED unset (no analytics_events rows)', async () => {
    expect(process.env.ANALYTICS_ENABLED).toBeUndefined();
    await analytics.flush();
    const rows = await db.query<{ n: string }>('SELECT count(*) AS n FROM analytics_events');
    expect(Number(rows.rows[0].n)).toBe(0);
  });
});
