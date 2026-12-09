import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { EventAudienceScope, Role } from '@kashyap/contracts';
import { randomUUID } from 'crypto';
import * as request from 'supertest';
import { AppModule } from '../src/app.module';
import { DatabaseService } from '../src/database/database.service';
import { SessionRepository } from '../src/database/repositories/session.repository';
import { UserRepository } from '../src/database/repositories/user.repository';
import { getJwtSecret, JWT_ALGORITHM, JWT_AUDIENCE, JWT_ISSUER } from '../src/modules/auth/auth.constants';
import { CalendarDeliveryService } from '../src/modules/calendar/calendar-delivery.service';
import { NotificationDispatcherService } from '../src/modules/notifications/notification-dispatcher.service';
import { NotificationInboxService } from '../src/modules/notifications/notification-inbox.service';
import { assertDatabaseIsolation, createDisposableDatabase, DisposableDatabase } from './helpers/disposable-db';

interface FixtureUser {
  id: string;
  token: string;
  personId: string | null;
}

describe('E4-6 Late claimers inherit their Person snapshot slot (G-11, AC-G11-LATE-1)', () => {
  let iso: DisposableDatabase;
  let app: INestApplication;
  let db: DatabaseService;
  let users: UserRepository;
  let sessions: SessionRepository;
  let jwt: JwtService;
  let delivery: CalendarDeliveryService;
  let dispatcher: NotificationDispatcherService;
  let inbox: NotificationInboxService;

  let branchId: string;
  let otherBranchId: string;
  let hari: FixtureUser;
  let anil: FixtureUser;
  let kamalaPersonId: string;
  let bikashPersonId: string;
  let kamalaAccount: FixtureUser;
  let bikashAccount: FixtureUser;

  const auth = (user: FixtureUser) => ({ Authorization: `Bearer ${user.token}` });

  async function createAccount(
    phone: string,
    fullName: string | null,
    options: { withPerson?: boolean; branch?: string; pushEnabled?: boolean; role?: Role } = {},
  ): Promise<FixtureUser> {
    const u = await users.findOrCreateByPhone(phone);
    await users.setPhoneVerified(u.id, true);
    let personId: string | null = null;
    if (options.withPerson !== false) {
      personId = (
        await db.query<{ id: string }>(
          `INSERT INTO persons(gender, living_status, generation, branch_id, birth_year_bs, is_claimed, claimed_user_id)
           VALUES('MALE', 'LIVING', 2, $1, 2035, TRUE, $2) RETURNING id`,
          [options.branch ?? branchId, u.id],
        )
      ).rows[0].id;
      if (fullName) {
        await db.query(
          `INSERT INTO person_names(person_id, language, first_name, last_name, full_name, is_primary)
           VALUES($1, 'en', 'Fictional', 'Member', $2, TRUE)`,
          [personId, fullName],
        );
      }
      await db.query('UPDATE user_accounts SET person_id = $2 WHERE id = $1', [u.id, personId]);
      await users.assignRole(u.id, options.role ?? Role.VERIFIED_MEMBER, options.branch ?? branchId);
    }
    await db.query(
      `INSERT INTO notification_preferences(user_id, push_enabled, sms_enabled, email_enabled)
       VALUES($1, $2, FALSE, FALSE)
       ON CONFLICT(user_id) DO UPDATE SET push_enabled = $2`,
      [u.id, Boolean(options.pushEnabled)],
    );
    const session = await sessions.createSession({
      userId: u.id,
      refreshTokenHash: randomUUID(),
      devicePlatform: 'WEB',
      ipAddress: '127.0.0.1',
      userAgent: 'e4-6-late-claimer-fixture',
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const token = jwt.sign(
      { sub: u.id, sid: session.id, phoneNumber: phone, tokenType: 'access' },
      { secret: getJwtSecret(), issuer: JWT_ISSUER, audience: JWT_AUDIENCE, algorithm: JWT_ALGORITHM },
    );
    return { id: u.id, token, personId };
  }

  beforeAll(async () => {
    iso = await createDisposableDatabase('calendar_late_claimer');
    await assertDatabaseIsolation(iso.client, iso.dbName);
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();

    db = moduleRef.get(DatabaseService);
    users = moduleRef.get(UserRepository);
    sessions = moduleRef.get(SessionRepository);
    jwt = moduleRef.get(JwtService);
    delivery = moduleRef.get(CalendarDeliveryService);
    dispatcher = moduleRef.get(NotificationDispatcherService);
    inbox = moduleRef.get(NotificationInboxService);
    await assertDatabaseIsolation(db, iso.dbName);

    branchId = (
      await db.query<{ id: string }>(
        `INSERT INTO branches(code, name_nepali, name_english)
         VALUES('CAL_LATE', 'परीक्षण', 'Fictional Late Branch') RETURNING id`,
      )
    ).rows[0].id;
    otherBranchId = (
      await db.query<{ id: string }>(
        `INSERT INTO branches(code, name_nepali, name_english)
         VALUES('CAL_OUTSIDE', 'बाहिरी', 'Fictional Outside Branch') RETURNING id`,
      )
    ).rows[0].id;

    hari = await createAccount('+9779847800001', 'Fictional Hari');
    anil = await createAccount('+9779847800002', 'Fictional Anil');

    // Kamala is unclaimed at publish time, inside Hari's descendants snapshot
    kamalaPersonId = (
      await db.query<{ id: string }>(
        `INSERT INTO persons(gender, living_status, generation, branch_id, birth_year_bs, is_claimed)
         VALUES('FEMALE', 'LIVING', 3, $1, 2042, FALSE) RETURNING id`,
        [branchId],
      )
    ).rows[0].id;
    await db.query(
      `INSERT INTO person_names(person_id, language, first_name, last_name, full_name, is_primary)
       VALUES($1, 'en', 'Fictional', 'Kamala', 'Fictional Kamala', TRUE)`,
      [kamalaPersonId],
    );
    await db.query(
      `INSERT INTO parent_links(parent_id, child_id, confidence)
       VALUES($1, $2, 'VERIFIED'), ($1, $3, 'VERIFIED')`,
      [hari.personId, anil.personId, kamalaPersonId],
    );

    // Bikash is unclaimed in another branch, NOT in Hari's snapshot
    bikashPersonId = (
      await db.query<{ id: string }>(
        `INSERT INTO persons(gender, living_status, generation, branch_id, birth_year_bs, is_claimed)
         VALUES('MALE', 'LIVING', 3, $1, 2045, FALSE) RETURNING id`,
        [otherBranchId],
      )
    ).rows[0].id;
  }, 60_000);

  afterAll(async () => {
    if (app) await app.close();
    if (iso) await iso.drop();
  });

  it('AC-G11-LATE-1: puts unclaimed snapshot Persons into event_invitations, delivers catch-up inbox announcement with no push, and emits remaining reminders', async () => {
    const preview = (
      await request(app.getHttpServer())
        .post('/calendar/events/preview')
        .set(auth(hari))
        .send({
          audienceScope: EventAudienceScope.FAMILY,
          audienceSelection: { type: 'DESCENDANTS', ancestorPersonId: hari.personId },
        })
        .expect(201)
    ).body;

    expect(preview.recipients.map((r: { userId: string }) => r.userId)).toEqual([anil.id]);

    // Event is 2 hours from now with both [1440, 60] offsets:
    // 1440m (24h) is already elapsed; 60m (1h) is a remaining reminder.
    const startsAt = new Date(Date.now() + 120 * 60_000).toISOString();
    const created = (
      await request(app.getHttpServer())
        .post('/calendar/events')
        .set(auth(hari))
        .send({
          title: 'Fictional late-claimer ceremony',
          eventType: 'KUL_PUJA',
          audienceScope: EventAudienceScope.FAMILY,
          audienceSelection: { type: 'DESCENDANTS', ancestorPersonId: hari.personId },
          audiencePreviewId: preview.previewId,
          startsAt,
          reminderOffsets: [1440, 60],
        })
        .expect(201)
    ).body;

    // Kamala's unclaimed Person slot was captured in the snapshot at publish time
    const snapshotRows = (
      await db.query<{ invited_user_id: string | null; invited_person_id: string | null; rsvp_status: string }>(
        `SELECT invited_user_id, invited_person_id, rsvp_status
         FROM event_invitations
         WHERE event_id = $1 AND revoked_at IS NULL`,
        [created.id],
      )
    ).rows;
    expect(snapshotRows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ invited_user_id: anil.id, invited_person_id: anil.personId, rsvp_status: 'INVITED' }),
        expect.objectContaining({ invited_user_id: null, invited_person_id: kamalaPersonId, rsvp_status: 'INVITED' }),
      ]),
    );
    expect(snapshotRows.some((r) => r.invited_person_id === bikashPersonId)).toBe(false);

    // Publication announcement is processed BEFORE Kamala claims her Person
    const pubOutbox = (
      await db.query(
        `SELECT * FROM audit_outbox WHERE entity_id = $1 AND action = 'CALENDAR_EVENT_CREATED'`,
        [created.id],
      )
    ).rows[0];
    await dispatcher.processRecord(pubOutbox);

    // Later, Kamala and Bikash claim their respective Persons (with push_enabled = TRUE)
    kamalaAccount = await createAccount('+9779847800003', 'Fictional Kamala', {
      withPerson: false,
      pushEnabled: true,
    });
    await users.assignRole(kamalaAccount.id, Role.VERIFIED_MEMBER, branchId);
    await db.query('UPDATE user_accounts SET person_id = $2 WHERE id = $1', [kamalaAccount.id, kamalaPersonId]);
    await db.query('UPDATE persons SET is_claimed = TRUE, claimed_user_id = $2 WHERE id = $1', [
      kamalaPersonId,
      kamalaAccount.id,
    ]);
    kamalaAccount = { ...kamalaAccount, personId: kamalaPersonId };

    bikashAccount = await createAccount('+9779847800004', 'Fictional Bikash', {
      withPerson: false,
      pushEnabled: true,
    });
    await users.assignRole(bikashAccount.id, Role.VERIFIED_MEMBER, otherBranchId);
    await db.query('UPDATE user_accounts SET person_id = $2 WHERE id = $1', [bikashAccount.id, bikashPersonId]);
    await db.query('UPDATE persons SET is_claimed = TRUE, claimed_user_id = $2 WHERE id = $1', [
      bikashPersonId,
      bikashAccount.id,
    ]);
    bikashAccount = { ...bikashAccount, personId: bikashPersonId };

    // 1. Kamala sees the announcement in her inbox as a catch-up item, with NO push dispatched for it
    const kamalaInboxRes = await request(app.getHttpServer())
      .get('/notifications')
      .set(auth(kamalaAccount))
      .expect(200);
    const kamalaAnnouncements = kamalaInboxRes.body.items.filter(
      (n: { action: string; calendarEventId?: string }) =>
        n.action === 'CALENDAR_EVENT_CREATED' && n.calendarEventId === created.id,
    );
    expect(kamalaAnnouncements).toHaveLength(1);

    const announcementDispatches = (
      await db.query(
        `SELECT * FROM notification_dispatches WHERE outbox_id = $1 AND recipient_user_id = $2`,
        [pubOutbox.id, kamalaAccount.id],
      )
    ).rows;
    expect(announcementDispatches).toHaveLength(0);

    // Idempotent across repeated inbox reads
    const kamalaInboxAgain = (await inbox.list(kamalaAccount.id)).items.filter(
      (n) => n.action === 'CALENDAR_EVENT_CREATED' && n.calendarEventId === created.id,
    );
    expect(kamalaInboxAgain).toHaveLength(1);

    // 2. Kamala inherits event visibility & can RSVP to her slot
    await request(app.getHttpServer()).get(`/calendar/events/${created.id}`).set(auth(kamalaAccount)).expect(200);
    await request(app.getHttpServer())
      .post(`/calendar/events/${created.id}/rsvp`)
      .set(auth(kamalaAccount))
      .send({ response: 'GOING' })
      .expect(201);

    // 3. Kamala receives the remaining future reminder (60m), NOT the already-elapsed 1440m one
    const kamalaReminders = (
      await db.query<{ offset_minutes: number; status: string }>(
        `SELECT offset_minutes, status FROM calendar_event_reminders
         WHERE event_id = $1 AND recipient_user_id = $2 ORDER BY offset_minutes`,
        [created.id, kamalaAccount.id],
      )
    ).rows;
    expect(kamalaReminders).toEqual([{ offset_minutes: 60, status: 'PENDING' }]);

    await db.query(
      `UPDATE calendar_event_reminders SET due_at = NOW() - INTERVAL '1 minute'
       WHERE event_id = $1 AND recipient_user_id = $2 AND offset_minutes = 60`,
      [created.id, kamalaAccount.id],
    );
    const emitted = await delivery.emitDueReminders();
    expect(emitted).toBeGreaterThanOrEqual(1);

    const remNotices = (
      await db.query(
        `SELECT o.* FROM audit_outbox o
         JOIN calendar_notification_recipients nr ON nr.outbox_id = o.id
         WHERE o.entity_id = $1 AND o.action = 'CALENDAR_EVENT_REMINDER_DUE' AND nr.user_id = $2`,
        [created.id, kamalaAccount.id],
      )
    ).rows;
    expect(remNotices).toHaveLength(1);

    const prevSim = process.env.ALLOW_SIMULATED_NOTIFICATIONS;
    process.env.ALLOW_SIMULATED_NOTIFICATIONS = 'true';
    try {
      const dispatchResults = await dispatcher.processRecord(remNotices[0]);
      expect(dispatchResults.find((r) => r.recipientUserId === kamalaAccount.id && r.channel === 'PUSH')?.status).toBe(
        'SIMULATED',
      );
    } finally {
      if (prevSim === undefined) delete process.env.ALLOW_SIMULATED_NOTIFICATIONS;
      else process.env.ALLOW_SIMULATED_NOTIFICATIONS = prevSim;
    }

    const kamalaReminderInbox = (await inbox.list(kamalaAccount.id)).items.filter(
      (n) => n.action === 'CALENDAR_EVENT_REMINDER_DUE' && n.calendarEventId === created.id,
    );
    expect(kamalaReminderInbox).toHaveLength(1);

    // 4. Bikash (NOT in the snapshot) does NOT inherit visibility, inbox items, or reminders
    await request(app.getHttpServer()).get(`/calendar/events/${created.id}`).set(auth(bikashAccount)).expect(403);
    expect(
      (await inbox.list(bikashAccount.id)).items.some((n) => n.calendarEventId === created.id),
    ).toBe(false);
    expect(
      (
        await db.query('SELECT id FROM calendar_event_reminders WHERE event_id = $1 AND recipient_user_id = $2', [
          created.id,
          bikashAccount.id,
        ])
      ).rows,
    ).toHaveLength(0);
  });

  it('AC-G11-LATE-1: materializes event-day reminder for a late claimer even before they open calendar or RSVP', async () => {
    // Second unclaimed Person in Hari's branch
    const sitaPersonId = (
      await db.query<{ id: string }>(
        `INSERT INTO persons(gender, living_status, generation, branch_id, birth_year_bs, is_claimed)
         VALUES('FEMALE', 'LIVING', 3, $1, 2044, FALSE) RETURNING id`,
        [branchId],
      )
    ).rows[0].id;
    await db.query(
      `INSERT INTO parent_links(parent_id, child_id, confidence) VALUES($1, $2, 'VERIFIED')`,
      [hari.personId, sitaPersonId],
    );

    const startsAt = new Date(Date.now() + 86400_000 * 2).toISOString();
    const created = (
      await request(app.getHttpServer())
        .post('/calendar/events')
        .set(auth(hari))
        .send({
          title: 'Fictional future event-day ceremony',
          eventType: 'GENERAL_EVENT',
          audienceScope: EventAudienceScope.INVITED_ONLY,
          startsAt,
          reminderOffsets: [],
          invitedUserIds: [anil.id],
        })
        .expect(201)
    ).body;

    // Seed unclaimed Person slot in the snapshot
    await db.query(
      `INSERT INTO event_invitations(event_id, invited_person_id, rsvp_status) VALUES($1, $2, 'INVITED')`,
      [created.id, sitaPersonId],
    );

    const pubOutbox = (
      await db.query(`SELECT * FROM audit_outbox WHERE entity_id = $1 AND action = 'CALENDAR_EVENT_CREATED'`, [
        created.id,
      ])
    ).rows[0];
    await dispatcher.processRecord(pubOutbox);

    // Sita claims later (without calling GET /calendar/events or RSVP)
    const sitaAccount = await createAccount('+9779847800005', 'Fictional Sita', {
      withPerson: false,
      pushEnabled: true,
    });
    await users.assignRole(sitaAccount.id, Role.VERIFIED_MEMBER, branchId);
    await db.query('UPDATE user_accounts SET person_id = $2 WHERE id = $1', [sitaAccount.id, sitaPersonId]);
    await db.query('UPDATE persons SET is_claimed = TRUE, claimed_user_id = $2 WHERE id = $1', [
      sitaPersonId,
      sitaAccount.id,
    ]);

    // Move event to today's Nepal date (23:59:59 NPT) so the 08:00 NPT event-day reminder is due now
    await db.query(
      `UPDATE calendar_events
       SET starts_at = (((NOW() AT TIME ZONE 'Asia/Kathmandu')::date + TIME '23:59:59') AT TIME ZONE 'Asia/Kathmandu')
       WHERE id = $1`,
      [created.id],
    );

    await delivery.emitDueEventDayReminders();

    const sitaDayNotice = (
      await db.query(
        `SELECT o.* FROM audit_outbox o
         JOIN calendar_notification_recipients nr ON nr.outbox_id = o.id
         WHERE o.entity_id = $1 AND o.action = 'CALENDAR_EVENT_DAY_REMINDER' AND nr.user_id = $2`,
        [created.id, sitaAccount.id],
      )
    ).rows;
    expect(sitaDayNotice).toHaveLength(1);

    await dispatcher.processRecord(sitaDayNotice[0]);

    const sitaInbox = (await inbox.list(sitaAccount.id)).items.filter((n) => n.calendarEventId === created.id);
    expect(sitaInbox.map((n) => n.action).sort()).toEqual(['CALENDAR_EVENT_CREATED', 'CALENDAR_EVENT_DAY_REMINDER']);
    expect(
      (await db.query('SELECT id FROM notification_dispatches WHERE outbox_id = $1 AND recipient_user_id = $2', [
        pubOutbox.id,
        sitaAccount.id,
      ])).rows,
    ).toHaveLength(0);
  });
});
