import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as request from 'supertest';
import { createHash, randomBytes, randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { AppModule } from '../src/app.module';
import { DatabaseService } from '../src/database/database.service';
import { AuditOutboxRepository } from '../src/database/repositories/audit-outbox.repository';
import { UserRepository } from '../src/database/repositories/user.repository';
import { SessionRepository } from '../src/database/repositories/session.repository';
import { CalendarDeliveryService } from '../src/modules/calendar/calendar-delivery.service';
import { NotificationDispatcherService } from '../src/modules/notifications/notification-dispatcher.service';
import { NotificationInboxService } from '../src/modules/notifications/notification-inbox.service';
import { PushBatchService } from '../src/modules/notifications/push-batch.service';
import { PUSH_NOTIFICATION_PROVIDER } from '../src/modules/notifications/push-provider.interface';
import { sealPushToken } from '../src/modules/notifications/push-token.crypto';
import { loadAppConfig } from '../src/platform/config/app-config';
import { Role } from '@kashyap/contracts';
import { getJwtSecret, JWT_ALGORITHM, JWT_AUDIENCE, JWT_ISSUER } from '../src/modules/auth/auth.constants';
import { FakePushProvider } from './helpers/fake-push-provider';
import { createDisposableDatabase, DisposableDatabase, assertDatabaseIsolation } from './helpers/disposable-db';

describe('E4-7 / EVT-04 reminder edge cases (PostgreSQL/HTTP)', () => {
  let iso: DisposableDatabase;
  let app: INestApplication;
  let db: DatabaseService;
  let audit: AuditOutboxRepository;
  let delivery: CalendarDeliveryService;
  let dispatcher: NotificationDispatcherService;
  let inbox: NotificationInboxService;
  let host: { id: string; token: string; personId: string };
  let nepalGuest: { id: string; token: string; personId: string };
  let londonGuest: { id: string; token: string; personId: string };
  const fakePush = new FakePushProvider();
  const savedEnv = {
    active: process.env.PUSH_TOKEN_ACTIVE_KEY_ID,
    keys: process.env.PUSH_TOKEN_KEYS_JSON,
    provider: process.env.PUSH_PROVIDER,
    edges: process.env.CALENDAR_REMINDER_EDGES_ENABLED,
  };

  const auth = (user: { token: string }) => ({ Authorization: `Bearer ${user.token}` });

  async function outboxFor(eventId: string, action: string) {
    return (
      await db.query(
        'SELECT * FROM audit_outbox WHERE entity_id = $1 AND action = $2 ORDER BY created_at ASC, id ASC',
        [eventId, action],
      )
    ).rows;
  }

  async function pushDispatchStatuses(eventId: string, userId: string, action?: string) {
    return (
      await db.query<{
        event_type: string;
        delivery_status: string;
        next_retry_at: Date | null;
        quiet_deferred: boolean;
        retry_count: number;
        reason: string | null;
      }>(
        `SELECT d.event_type, d.delivery_status, d.next_retry_at, d.quiet_deferred, d.retry_count,
                d.provider_response->>'reason' AS reason
         FROM notification_dispatches d
         JOIN calendar_notification_recipients nr ON nr.outbox_id = d.outbox_id AND nr.user_id = d.recipient_user_id
         WHERE nr.event_id = $1 AND d.recipient_user_id = $2 AND d.channel = 'PUSH'
           AND ($3::text IS NULL OR d.event_type = $3)
         ORDER BY d.created_at ASC, d.id ASC`,
        [eventId, userId, action ?? null],
      )
    ).rows;
  }

  async function publishFixtureEvent(opts: {
    title: string;
    startsAt: string;
    publishAt: Date;
    invitees: string[];
    provenance?: Record<string, unknown>;
    deliverySvc?: CalendarDeliveryService;
  }) {
    const svc = opts.deliverySvc ?? delivery;
    return db.transaction(async (client) => {
      const e = (
        await client.query(
          `INSERT INTO calendar_events(host_user_id, title, event_type, audience_scope, is_public, provenance, starts_at, reminder_offsets)
           VALUES($1, $2, 'GENERAL_EVENT', 'INVITED_ONLY', FALSE, $3, $4, '{}')
           RETURNING *`,
          [host.id, opts.title, JSON.stringify(opts.provenance ?? { source: 'ORGANIZER_SUPPLIED_AD' }), opts.startsAt],
        )
      ).rows[0];
      for (const uid of opts.invitees) {
        await client.query("INSERT INTO event_invitations(event_id, invited_user_id, rsvp_status) VALUES($1, $2, 'INVITED')", [
          e.id,
          uid,
        ]);
      }
      const noticeId = await svc.recordNotice(e, 'CALENDAR_EVENT_CREATED', host.id, client);
      await svc.reschedule(e, client, noticeId, opts.publishAt);
      return e;
    });
  }

  async function processEventOutbox(eventId: string, action: string, disp: NotificationDispatcherService = dispatcher) {
    for (const notice of await outboxFor(eventId, action)) {
      await disp.processRecord(notice);
    }
  }

  function makeD12Services(clockFn: () => Date, enabled = true) {
    const cfg = loadAppConfig({ ...process.env, CALENDAR_REMINDER_EDGES_ENABLED: enabled ? 'true' : 'false' });
    const svcDelivery = new CalendarDeliveryService(db, audit, cfg, clockFn);
    const pushBatch = new PushBatchService(db, fakePush, cfg);
    const svcDispatcher = new NotificationDispatcherService(
      db,
      undefined,
      inbox,
      undefined,
      undefined,
      undefined,
      undefined,
      pushBatch,
      cfg,
      clockFn,
    );
    return { svcDelivery, svcDispatcher };
  }

  beforeAll(async () => {
    process.env.PUSH_TOKEN_ACTIVE_KEY_ID = 'e47';
    process.env.PUSH_TOKEN_KEYS_JSON = JSON.stringify({ e47: randomBytes(32).toString('base64') });
    process.env.PUSH_PROVIDER = 'fcm';
    delete process.env.CALENDAR_REMINDER_EDGES_ENABLED;

    iso = await createDisposableDatabase('calendar_reminder_edges');
    await assertDatabaseIsolation(iso.client, iso.dbName);

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PUSH_NOTIFICATION_PROVIDER)
      .useValue(fakePush)
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();

    db = moduleRef.get(DatabaseService);
    audit = moduleRef.get(AuditOutboxRepository);
    delivery = moduleRef.get(CalendarDeliveryService);
    dispatcher = moduleRef.get(NotificationDispatcherService);
    inbox = moduleRef.get(NotificationInboxService);
    await assertDatabaseIsolation(db, iso.dbName);

    const branchId = (
      await db.query(
        "INSERT INTO branches(code, name_nepali, name_english) VALUES('E47_CAL', 'काल्पनिक', 'Fictional E4-7') RETURNING id",
      )
    ).rows[0].id;

    async function makeUser(phone: string, pushEnabled: boolean) {
      const u = await moduleRef.get(UserRepository).findOrCreateByPhone(phone);
      const personId = (
        await db.query(
          "INSERT INTO persons(gender, living_status, generation, branch_id, birth_year_bs, is_claimed, claimed_user_id) VALUES('MALE', 'LIVING', 3, $1, 2040, TRUE, $2) RETURNING id",
          [branchId, u.id],
        )
      ).rows[0].id;
      await db.query(
        "INSERT INTO person_names(person_id, language, first_name, last_name, full_name, is_primary) VALUES($1, 'en', 'Fictional', 'Member', 'Fictional Member', TRUE)",
        [personId],
      );
      await db.query('UPDATE user_accounts SET person_id = $2 WHERE id = $1', [u.id, personId]);
      await moduleRef.get(UserRepository).assignRole(u.id, Role.VERIFIED_MEMBER, branchId);
      await db.query(
        'INSERT INTO notification_preferences(user_id, push_enabled, sms_enabled, email_enabled) VALUES($1, $2, FALSE, FALSE)',
        [u.id, pushEnabled],
      );
      const session = await moduleRef.get(SessionRepository).createSession({
        userId: u.id,
        refreshTokenHash: randomUUID(),
        devicePlatform: 'ANDROID',
        ipAddress: '127.0.0.1',
        userAgent: 'e4-7-fixture',
        expiresAt: new Date(Date.now() + 86_400_000),
      });
      if (pushEnabled) {
        const regId = randomUUID();
        const generation = randomUUID();
        const rawToken = `fictional-e47-token-${randomBytes(16).toString('hex')}`;
        const envelope = sealPushToken(
          rawToken,
          JSON.stringify([regId, u.id, session.session_family_id, 'ANDROID', generation]),
        );
        await db.query(
          `INSERT INTO push_token_registrations(id, user_id, session_family_id, platform, token_hash, token_envelope, generation, expires_at)
           VALUES($1, $2, $3, 'ANDROID', $4, $5, $6, NOW() + INTERVAL '30 days')`,
          [regId, u.id, session.session_family_id, createHash('sha256').update(rawToken).digest('hex'), envelope, generation],
        );
      }
      const token = moduleRef.get(JwtService).sign(
        { sub: u.id, sid: session.id, phoneNumber: phone, tokenType: 'access' },
        { secret: getJwtSecret(), issuer: JWT_ISSUER, audience: JWT_AUDIENCE, algorithm: JWT_ALGORITHM },
      );
      return { id: u.id, token, personId };
    }

    host = await makeUser('+9779847400001', false);
    nepalGuest = await makeUser('+9779847400002', true);
    londonGuest = await makeUser('+9779847400003', true);
  }, 60000);

  beforeEach(async () => {
    fakePush.reset();
    await db.query(
      "UPDATE notification_dispatches SET delivery_status = 'CANCELLED', worker_id = NULL, lease_expires_at = NULL WHERE delivery_status IN ('PENDING', 'PROCESSING')",
    );
    await db.query("UPDATE calendar_event_day_reminders SET status = 'CANCELLED' WHERE status = 'PENDING'");
    await db.query(
      `UPDATE notification_preferences
       SET push_enabled = TRUE, quiet_hours_use_device_tz = FALSE, quiet_hours_timezone = NULL
       WHERE user_id = ANY($1::uuid[])`,
      [[nepalGuest.id, londonGuest.id]],
    );
  });

  afterAll(async () => {
    if (app) await app.close();
    if (iso) await iso.drop();
    for (const [k, v] of [
      ['PUSH_TOKEN_ACTIVE_KEY_ID', savedEnv.active],
      ['PUSH_TOKEN_KEYS_JSON', savedEnv.keys],
      ['PUSH_PROVIDER', savedEnv.provider],
      ['CALENDAR_REMINDER_EDGES_ENABLED', savedEnv.edges],
    ] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('AC-EVT-04-1: event on D+1 published at 14:00 sends announcement now and reminder once at 08:00 NPT (not 07:59)', async () => {
    const publishAt = new Date('2027-06-10T08:15:00.000Z'); // 14:00 NPT
    const startsAt = '2027-06-11T08:15:00.000Z'; // D+1 14:00 NPT
    const at0759 = new Date('2027-06-11T02:14:00.000Z');
    const at0800 = new Date('2027-06-11T02:15:00.000Z');

    const created = await publishFixtureEvent({
      title: 'Fictional D+1 Ceremony',
      startsAt,
      publishAt,
      invitees: [nepalGuest.id],
    });
    await processEventOutbox(created.id, 'CALENDAR_EVENT_CREATED');
    await dispatcher.runPushBatchLane(publishAt);
    expect(fakePush.calls.reduce((n, c) => n + c.size, 0)).toBe(1);

    // 07:59 NPT -> nothing emitted or pushed
    expect(await delivery.emitDueEventDayReminders(at0759)).toBe(0);
    await dispatcher.runPushBatchLane(at0759);
    expect(fakePush.calls.reduce((n, c) => n + c.size, 0)).toBe(1);

    // 08:00 NPT -> emitted once (host + guest), guest pushed once; replay sends nothing
    expect(await delivery.emitDueEventDayReminders(at0800)).toBe(2);
    await processEventOutbox(created.id, 'CALENDAR_EVENT_DAY_REMINDER');
    await dispatcher.runPushBatchLane(at0800);
    expect(fakePush.calls.reduce((n, c) => n + c.size, 0)).toBe(2);

    expect(await delivery.emitDueEventDayReminders(at0800)).toBe(0);
    await dispatcher.runPushBatchLane(at0800);
    expect(fakePush.calls.reduce((n, c) => n + c.size, 0)).toBe(2);
  });

  it('AC-EVT-04-2: publication at 22:30 NPT for D+3 creates inbox immediately and defers push to 07:00 D+1', async () => {
    const publishAt = new Date('2027-06-10T16:45:00.000Z'); // 22:30 NPT
    const startsAt = '2027-06-13T08:15:00.000Z'; // D+3 14:00 NPT
    const at0659 = new Date('2027-06-11T01:14:00.000Z'); // D+1 06:59 NPT
    const at0700 = new Date('2027-06-11T01:15:00.000Z'); // D+1 07:00 NPT
    const atD30800 = new Date('2027-06-13T02:15:00.000Z'); // D+3 08:00 NPT

    const created = await publishFixtureEvent({
      title: 'Fictional D+3 Quiet Publish',
      startsAt,
      publishAt,
      invitees: [nepalGuest.id],
    });
    await processEventOutbox(created.id, 'CALENDAR_EVENT_CREATED');
    expect((await inbox.list(nepalGuest.id)).items.some((i) => i.calendarEventId === created.id && i.action === 'CALENDAR_EVENT_CREATED')).toBe(true);

    await dispatcher.runPushBatchLane(publishAt);
    expect(fakePush.calls).toHaveLength(0);
    expect(await pushDispatchStatuses(created.id, nepalGuest.id, 'CALENDAR_EVENT_CREATED')).toEqual([
      expect.objectContaining({
        delivery_status: 'PENDING',
        retry_count: 0,
        quiet_deferred: true,
        next_retry_at: at0700,
      }),
    ]);

    await dispatcher.runPushBatchLane(at0659);
    expect(fakePush.calls).toHaveLength(0);

    await dispatcher.runPushBatchLane(at0700);
    expect(fakePush.calls.reduce((n, c) => n + c.size, 0)).toBe(1);

    // D+3 08:00 NPT reminder still sends separately (host + guest emitted, guest pushed)
    expect(await delivery.emitDueEventDayReminders(atD30800)).toBe(2);
    await processEventOutbox(created.id, 'CALENDAR_EVENT_DAY_REMINDER');
    await dispatcher.runPushBatchLane(atD30800);
    expect(fakePush.calls.reduce((n, c) => n + c.size, 0)).toBe(2);
  });

  it('AC-EVT-04-3: publishing at 07:30 NPT for an event today sends one coalesced push and retains both inbox items', async () => {
    const publishAt = new Date('2027-06-10T01:45:00.000Z'); // 07:30 NPT
    const startsAt = '2027-06-10T08:15:00.000Z'; // 14:00 NPT today
    const eightAmNpt = new Date('2027-06-10T02:15:00.000Z');

    const created = await publishFixtureEvent({
      title: 'Fictional Same-Day 0730 Event',
      startsAt,
      publishAt,
      invitees: [nepalGuest.id],
    });

    await processEventOutbox(created.id, 'CALENDAR_EVENT_CREATED');
    await processEventOutbox(created.id, 'CALENDAR_EVENT_DAY_REMINDER');
    await dispatcher.runPushBatchLane(publishAt);

    expect(fakePush.calls.reduce((n, c) => n + c.size, 0)).toBe(1);
    expect(await pushDispatchStatuses(created.id, nepalGuest.id)).toEqual([
      expect.objectContaining({ event_type: 'CALENDAR_EVENT_CREATED', delivery_status: 'SENT' }),
      expect.objectContaining({
        event_type: 'CALENDAR_EVENT_DAY_REMINDER',
        delivery_status: 'SKIPPED',
        reason: 'Coalesced with publication push',
      }),
    ]);

    const guestInbox = (await inbox.list(nepalGuest.id)).items.filter((i) => i.calendarEventId === created.id);
    expect(guestInbox.map((i) => i.action).sort()).toEqual(['CALENDAR_EVENT_CREATED', 'CALENDAR_EVENT_DAY_REMINDER']);

    expect(await delivery.emitDueEventDayReminders(eightAmNpt)).toBe(0);
    await dispatcher.runPushBatchLane(eightAmNpt);
    expect(fakePush.calls.reduce((n, c) => n + c.size, 0)).toBe(1);
  });

  it('AC-EVT-04-4: recipient who answered Not going (DECLINED) receives no event-day reminder', async () => {
    const publishAt = new Date('2027-06-10T08:15:00.000Z');
    const startsAt = '2027-06-11T08:15:00.000Z';
    const at0800 = new Date('2027-06-11T02:15:00.000Z');

    const created = await publishFixtureEvent({
      title: 'Fictional Declined Event',
      startsAt,
      publishAt,
      invitees: [nepalGuest.id],
    });
    await request(app.getHttpServer())
      .post(`/calendar/events/${created.id}/rsvp`)
      .set(auth(nepalGuest))
      .send({ response: 'DECLINED' })
      .expect(201);

    // Host still gets their reminder, declined guest does not
    expect(await delivery.emitDueEventDayReminders(at0800)).toBe(1);
    expect(
      (
        await db.query(
          `SELECT 1 FROM audit_outbox o
           JOIN calendar_notification_recipients nr ON nr.outbox_id = o.id
           WHERE o.entity_id = $1 AND o.action = 'CALENDAR_EVENT_DAY_REMINDER' AND nr.user_id = $2`,
          [created.id, nepalGuest.id],
        )
      ).rows,
    ).toHaveLength(0);
  });

  it('never emits or schedules a reminder for a timed event whose start time has already passed', async () => {
    const publishAt = new Date('2027-06-10T08:15:00.000Z');
    const startsAt = '2027-06-11T01:45:00.000Z'; // 07:30 NPT
    const eightAmNpt = new Date('2027-06-11T02:15:00.000Z'); // 08:00 NPT (after 07:30)

    const created = await publishFixtureEvent({
      title: 'Fictional Early Event D-05',
      startsAt,
      publishAt,
      invitees: [nepalGuest.id],
    });

    expect(await delivery.emitDueEventDayReminders(eightAmNpt)).toBe(0);
    expect(await outboxFor(created.id, 'CALENDAR_EVENT_DAY_REMINDER')).toHaveLength(0);
    const rows = (
      await db.query('SELECT status FROM calendar_event_day_reminders WHERE event_id = $1', [created.id])
    ).rows;
    expect(rows.every((r: { status: string }) => r.status === 'SKIPPED')).toBe(true);
  });

  it('D-12 default OFF: does not activate early-event, late-publish coalescing, or device-tz quiet hours when switch is off', async () => {
    await request(app.getHttpServer())
      .patch('/notifications/preferences')
      .set(auth(londonGuest))
      .send({ quietHoursUseDeviceTz: true, quietHoursTimezone: 'Europe/London' })
      .expect(200);

    // Late publish at 22:30 NPT on D for D+1 14:00 NPT -> D-05 sends BOTH 07:00 announcement and 08:00 reminder
    const publishAt = new Date('2027-06-10T16:45:00.000Z'); // 22:30 NPT (17:45 BST in London)
    const startsAt = '2027-06-11T08:15:00.000Z';
    const at0700 = new Date('2027-06-11T01:15:00.000Z');
    const at0800 = new Date('2027-06-11T02:15:00.000Z');

    const created = await publishFixtureEvent({
      title: 'Fictional D-05 Late Publish',
      startsAt,
      publishAt,
      invitees: [londonGuest.id],
    });
    await processEventOutbox(created.id, 'CALENDAR_EVENT_CREATED');
    await dispatcher.runPushBatchLane(publishAt);
    // Switch OFF -> London guest is ALSO deferred by NPT quiet hours
    expect(fakePush.calls).toHaveLength(0);

    await dispatcher.runPushBatchLane(at0700);
    expect(fakePush.calls.reduce((n, c) => n + c.size, 0)).toBe(1);

    expect(await delivery.emitDueEventDayReminders(at0800)).toBe(2);
    await processEventOutbox(created.id, 'CALENDAR_EVENT_DAY_REMINDER');
    await dispatcher.runPushBatchLane(at0800);
    // Switch OFF -> no late-publish coalescing, so reminder ALSO sends at 08:00 NPT
    expect(fakePush.calls.reduce((n, c) => n + c.size, 0)).toBe(2);
  });

  it('D-12(a) ON: early timed event before 09:00 NPT schedules EVENING_BEFORE at 20:00 NPT and skips past triggers', async () => {
    let clock = new Date('2027-06-10T08:15:00.000Z'); // 14:00 NPT
    const { svcDelivery, svcDispatcher } = makeD12Services(() => clock, true);

    const early = await publishFixtureEvent({
      title: 'Fictional Early Puja',
      startsAt: '2027-06-11T01:45:00.000Z', // 07:30 NPT (< 09:00)
      publishAt: clock,
      invitees: [nepalGuest.id],
      deliverySvc: svcDelivery,
    });
    const allDayBs = await publishFixtureEvent({
      title: 'Fictional BS All-Day',
      startsAt: '2027-06-10T18:15:00.000Z', // 00:00 NPT on 2027-06-11
      publishAt: clock,
      invitees: [nepalGuest.id],
      provenance: { source: 'SOLAR_BS', dateBs: '2084-02-28', conversionStatus: 'CONVERTED' },
      deliverySvc: svcDelivery,
    });

    const earlyJob = (
      await db.query('SELECT reminder_kind, due_at FROM calendar_event_day_reminders WHERE event_id = $1', [early.id])
    ).rows[0];
    expect(earlyJob.reminder_kind).toBe('EVENING_BEFORE');
    expect(new Date(earlyJob.due_at).toISOString()).toBe('2027-06-10T14:15:00.000Z'); // 20:00 NPT on D

    const bsJob = (
      await db.query('SELECT reminder_kind, due_at FROM calendar_event_day_reminders WHERE event_id = $1', [allDayBs.id])
    ).rows[0];
    expect(bsJob.reminder_kind).toBe('EVENT_DAY');
    expect(new Date(bsJob.due_at).toISOString()).toBe('2027-06-11T02:15:00.000Z'); // 08:00 NPT on D+1

    // 19:59 NPT -> nothing emitted; 20:00 NPT -> EVENING_BEFORE emitted & pushed once (not ELAPSED!)
    clock = new Date('2027-06-10T14:14:00.000Z');
    expect(await svcDelivery.emitDueEventDayReminders(clock)).toBe(0);

    clock = new Date('2027-06-10T14:15:00.000Z');
    expect(await svcDelivery.emitDueEventDayReminders(clock)).toBe(2);
    await processEventOutbox(early.id, 'CALENDAR_EVENT_DAY_REMINDER', svcDispatcher);
    await svcDispatcher.runPushBatchLane(clock);
    expect(await pushDispatchStatuses(early.id, nepalGuest.id, 'CALENDAR_EVENT_DAY_REMINDER')).toEqual([
      expect.objectContaining({ delivery_status: 'SENT' }),
    ]);
    const guestInbox = (await inbox.list(nepalGuest.id)).items.find(
      (i) => i.calendarEventId === early.id && i.action === 'CALENDAR_EVENT_DAY_REMINDER',
    );
    expect(guestInbox?.message).toContain('Tomorrow morning: family ceremony');

    // Publishing after 20:00 NPT for tomorrow 07:30 NPT does not schedule a passed EVENING_BEFORE trigger
    const lateClock = new Date('2027-06-10T14:45:00.000Z'); // 20:30 NPT
    const tooLate = await publishFixtureEvent({
      title: 'Fictional Too-Late Early Puja',
      startsAt: '2027-06-11T01:45:00.000Z',
      publishAt: lateClock,
      invitees: [nepalGuest.id],
      deliverySvc: svcDelivery,
    });
    expect(
      (await db.query('SELECT id FROM calendar_event_day_reminders WHERE event_id = $1', [tooLate.id])).rows,
    ).toHaveLength(0);
  });

  it('D-12(b)+(c) ON: coalesces deferred late-publish announcement on both FCM and non-FCM paths, respects device TZ, and preserves E3-6 stale fence', async () => {
    await request(app.getHttpServer())
      .patch('/notifications/preferences')
      .set(auth(londonGuest))
      .send({ quietHoursUseDeviceTz: true, quietHoursTimezone: 'Europe/London' })
      .expect(200);
    await request(app.getHttpServer())
      .patch('/notifications/preferences')
      .set(auth(londonGuest))
      .send({ quietHoursTimezone: 'Mars/Base' })
      .expect(400);

    // 2027-01-10 22:30 NPT = 16:45Z (16:45 GMT in London -> daytime in London, quiet in NPT!)
    // Event on 2027-01-11 19:00 NPT = 13:15Z (13:15 GMT in London)
    let clock = new Date('2027-01-10T16:45:00.000Z');
    const startsAt = '2027-01-11T13:15:00.000Z';
    const { svcDelivery, svcDispatcher } = makeD12Services(() => clock, true);

    const created = await publishFixtureEvent({
      title: 'Fictional Late Publish + Abroad',
      startsAt,
      publishAt: clock,
      invitees: [nepalGuest.id, londonGuest.id],
      deliverySvc: svcDelivery,
    });
    await processEventOutbox(created.id, 'CALENDAR_EVENT_CREATED', svcDispatcher);
    await svcDispatcher.runPushBatchLane(clock);

    // London guest receives announcement immediately at 16:45 GMT; Nepal guest is deferred to 07:00 NPT (01:15Z)
    expect(await pushDispatchStatuses(created.id, londonGuest.id, 'CALENDAR_EVENT_CREATED')).toEqual([
      expect.objectContaining({ delivery_status: 'SENT', quiet_deferred: false }),
    ]);
    expect(await pushDispatchStatuses(created.id, nepalGuest.id, 'CALENDAR_EVENT_CREATED')).toEqual([
      expect.objectContaining({
        delivery_status: 'PENDING',
        quiet_deferred: true,
        next_retry_at: new Date('2027-01-11T01:15:00.000Z'),
      }),
    ]);

    // 07:00 NPT (01:15Z): Nepal guest's deferred announcement sends
    clock = new Date('2027-01-11T01:15:00.000Z');
    await svcDispatcher.runPushBatchLane(clock);
    expect(await pushDispatchStatuses(created.id, nepalGuest.id, 'CALENDAR_EVENT_CREATED')).toEqual([
      expect.objectContaining({ delivery_status: 'SENT', quiet_deferred: true }),
    ]);

    // 08:00 NPT (02:15Z = 02:15 GMT in London):
    // - Nepal guest's reminder push is COALESCED with their 07:00 deferred announcement push (both inbox records remain!)
    // - London guest got their announcement yesterday (not deferred), so their reminder defers to 07:00 London (07:00Z = 12:45 NPT)
    clock = new Date('2027-01-11T02:15:00.000Z');
    expect(await svcDelivery.emitDueEventDayReminders(clock)).toBe(3);
    await processEventOutbox(created.id, 'CALENDAR_EVENT_DAY_REMINDER', svcDispatcher);
    await svcDispatcher.runPushBatchLane(clock);

    expect(await pushDispatchStatuses(created.id, nepalGuest.id, 'CALENDAR_EVENT_DAY_REMINDER')).toEqual([
      expect.objectContaining({ delivery_status: 'SKIPPED', reason: 'Coalesced with publication push' }),
    ]);
    expect(
      (await inbox.list(nepalGuest.id)).items
        .filter((i) => i.calendarEventId === created.id)
        .map((i) => i.action)
        .sort(),
    ).toEqual(['CALENDAR_EVENT_CREATED', 'CALENDAR_EVENT_DAY_REMINDER']);

    expect(await pushDispatchStatuses(created.id, londonGuest.id, 'CALENDAR_EVENT_DAY_REMINDER')).toEqual([
      expect.objectContaining({
        delivery_status: 'PENDING',
        quiet_deferred: true,
        next_retry_at: new Date('2027-01-11T07:00:00.000Z'),
      }),
    ]);

    // 07:00 London (07:00Z): London guest gets reminder push (still before 13:15Z event start!)
    clock = new Date('2027-01-11T07:00:00.000Z');
    await svcDispatcher.runPushBatchLane(clock);
    expect(await pushDispatchStatuses(created.id, londonGuest.id, 'CALENDAR_EVENT_DAY_REMINDER')).toEqual([
      expect.objectContaining({ delivery_status: 'SENT' }),
    ]);

    // If a timed event started at 10:00 NPT (04:15Z) before London 07:00Z wake-up, it is SKIPPED (ELAPSED), never sent late!
    clock = new Date('2027-01-12T02:15:00.000Z'); // 08:00 NPT / 02:15 London
    const missedInLondon = await publishFixtureEvent({
      title: 'Fictional 10:00 NPT Event',
      startsAt: '2027-01-12T04:15:00.000Z', // 10:00 NPT
      publishAt: new Date('2027-01-11T08:15:00.000Z'),
      invitees: [londonGuest.id],
      deliverySvc: svcDelivery,
    });
    expect(await svcDelivery.emitDueEventDayReminders(clock)).toBe(2);
    await processEventOutbox(missedInLondon.id, 'CALENDAR_EVENT_DAY_REMINDER', svcDispatcher);
    await svcDispatcher.runPushBatchLane(clock); // defers to 07:00Z
    clock = new Date('2027-01-12T07:00:00.000Z'); // after 04:15Z!
    await svcDispatcher.runPushBatchLane(clock);
    expect(await pushDispatchStatuses(missedInLondon.id, londonGuest.id, 'CALENDAR_EVENT_DAY_REMINDER')).toEqual([
      expect.objectContaining({ delivery_status: 'SKIPPED', reason: 'Event day has elapsed' }),
    ]);

    // Non-FCM path: coalescing + E3-6 stale fence precedence
    process.env.PUSH_PROVIDER = 'gateway';
    process.env.ALLOW_SIMULATED_NOTIFICATIONS = 'true';
    try {
      let gwClock = new Date('2027-01-13T16:45:00.000Z'); // 22:30 NPT
      const { svcDelivery: gwDelivery, svcDispatcher: gwDispatcher } = makeD12Services(() => gwClock, true);
      const gwEvent = await publishFixtureEvent({
        title: 'Fictional Non-FCM Late Publish + Stale',
        startsAt: '2027-01-14T13:15:00.000Z',
        publishAt: gwClock,
        invitees: [nepalGuest.id],
        deliverySvc: gwDelivery,
      });
      await processEventOutbox(gwEvent.id, 'CALENDAR_EVENT_CREATED', gwDispatcher);
      gwClock = new Date('2027-01-14T01:15:00.000Z'); // 07:00 NPT
      await gwDispatcher.recoverStrandedJobs(gwClock);

      // E3-6 stale fence: even if reminder could coalesce or hit quiet hours, audience_stale_since MUST defer 60s without skipping
      gwClock = new Date('2027-01-14T02:15:00.000Z'); // 08:00 NPT
      expect(await gwDelivery.emitDueEventDayReminders(gwClock)).toBe(2);
      await db.query('UPDATE calendar_events SET audience_stale_since = NOW() WHERE id = $1', [gwEvent.id]);
      await processEventOutbox(gwEvent.id, 'CALENDAR_EVENT_DAY_REMINDER', gwDispatcher);
      expect(await pushDispatchStatuses(gwEvent.id, nepalGuest.id, 'CALENDAR_EVENT_DAY_REMINDER')).toEqual([
        expect.objectContaining({ delivery_status: 'PENDING', quiet_deferred: false, retry_count: 0 }),
      ]);

      // Clear stale fence -> non-FCM path now coalesces with the deferred 07:00 announcement push
      await db.query('UPDATE calendar_events SET audience_stale_since = NULL WHERE id = $1', [gwEvent.id]);
      await db.query(
        "UPDATE notification_dispatches SET next_retry_at = $2 WHERE recipient_user_id = $1 AND delivery_status = 'PENDING'",
        [nepalGuest.id, gwClock.toISOString()],
      );
      await gwDispatcher.recoverStrandedJobs(gwClock);
      expect(await pushDispatchStatuses(gwEvent.id, nepalGuest.id, 'CALENDAR_EVENT_DAY_REMINDER')).toEqual([
        expect.objectContaining({ delivery_status: 'SKIPPED', reason: 'Coalesced with publication push' }),
      ]);
    } finally {
      process.env.PUSH_PROVIDER = 'fcm';
      delete process.env.ALLOW_SIMULATED_NOTIFICATIONS;
    }
  });

  it('migration 091 down script rolls back cleanly without errors', async () => {
    const downSql = fs.readFileSync(
      path.resolve(__dirname, '../../../database/migrations/091_calendar_reminder_edges.down.sql'),
      'utf8',
    );
    await expect(
      db.transaction(async (client) => {
        await client.query(downSql);
        throw new Error('ROLLBACK_DOWN_CHECK');
      }),
    ).rejects.toThrow('ROLLBACK_DOWN_CHECK');
  });
});
