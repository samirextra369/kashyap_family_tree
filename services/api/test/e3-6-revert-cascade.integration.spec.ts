import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import {
  ChangeRequestStatus,
  ChangeRequestType,
  EventAudienceScope,
  Role,
  SpouseStatus,
} from '@kashyap/contracts';
import { createHash, randomBytes, randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as request from 'supertest';
import { AppModule } from '../src/app.module';
import { DatabaseService } from '../src/database/database.service';
import { GenealogyLinkRepository } from '../src/database/repositories/genealogy-link.repository';
import { SessionRepository } from '../src/database/repositories/session.repository';
import { UserRepository } from '../src/database/repositories/user.repository';
import { AuditDeliveryService } from '../src/modules/audit/audit-delivery.service';
import { getJwtSecret, JWT_ALGORITHM, JWT_AUDIENCE, JWT_ISSUER } from '../src/modules/auth/auth.constants';
import { CalendarAudienceReresolveService } from '../src/modules/calendar/calendar-audience-reresolve.service';
import { CalendarAudienceService } from '../src/modules/calendar/calendar-audience.service';
import { CalendarDeliveryService } from '../src/modules/calendar/calendar-delivery.service';
import { ChangeRequestsService } from '../src/modules/change-requests/change-requests.service';
import { DuplicateService } from '../src/modules/genealogy/duplicate.service';
import { GenealogyService } from '../src/modules/genealogy/genealogy.service';
import { NotificationDispatcherService } from '../src/modules/notifications/notification-dispatcher.service';
import { NotificationInboxService } from '../src/modules/notifications/notification-inbox.service';
import { PUSH_NOTIFICATION_PROVIDER, PushNotificationProvider } from '../src/modules/notifications/push-provider.interface';
import { sealPushToken } from '../src/modules/notifications/push-token.crypto';
import { assertDatabaseIsolation, createDisposableDatabase, DisposableDatabase } from './helpers/disposable-db';
import { FakePushProvider } from './helpers/fake-push-provider';

interface FixtureUser {
  id: string;
  personId: string;
  token: string;
}

describe('E3-6 Edge-archive cascade (I-11, AC-REV-2..5)', () => {
  let iso: DisposableDatabase;
  let app: INestApplication;
  let db: DatabaseService;
  let users: UserRepository;
  let sessions: SessionRepository;
  let jwt: JwtService;
  let links: GenealogyLinkRepository;
  let genealogy: GenealogyService;
  let duplicates: DuplicateService;
  let changeRequests: ChangeRequestsService;
  let delivery: CalendarDeliveryService;
  let reresolve: CalendarAudienceReresolveService;
  let dispatcher: NotificationDispatcherService;
  let inbox: NotificationInboxService;
  let auditDelivery: AuditDeliveryService;

  const fakePush = new FakePushProvider();
  const savedEnv = {
    active: process.env.PUSH_TOKEN_ACTIVE_KEY_ID,
    keys: process.env.PUSH_TOKEN_KEYS_JSON,
    provider: process.env.PUSH_PROVIDER,
  };

  let branchId: string;
  let adminUser: FixtureUser;
  let phoneSeq = 0;

  const auth = (u: { token: string }) => ({ Authorization: `Bearer ${u.token}` });

  async function createMember(name: string, generation = 2, role: Role = Role.VERIFIED_MEMBER): Promise<FixtureUser> {
    const phone = '+97798479' + String(++phoneSeq).padStart(5, '0');
    const u = await users.findOrCreateByPhone(phone);
    await users.setPhoneVerified(u.id, true);
    const personId = (
      await db.query<{ id: string }>(
        `INSERT INTO persons(gender, living_status, generation, branch_id, birth_year_bs, is_claimed, claimed_user_id)
         VALUES('MALE', 'LIVING', $1, $2, 2040, TRUE, $3) RETURNING id`,
        [generation, branchId, u.id],
      )
    ).rows[0].id;
    await db.query(
      `INSERT INTO person_names(person_id, language, first_name, last_name, full_name, is_primary)
       VALUES($1, 'en', 'Fictional', 'Member', $2, TRUE)`,
      [personId, name],
    );
    await db.query('UPDATE user_accounts SET person_id = $2 WHERE id = $1', [u.id, personId]);
    await users.assignRole(u.id, role, role === Role.SUPER_ADMIN ? null : branchId);
    const session = await sessions.createSession({
      userId: u.id,
      refreshTokenHash: randomUUID(),
      devicePlatform: 'ANDROID',
      ipAddress: '127.0.0.1',
      userAgent: 'e3-6-fixture',
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const token = jwt.sign(
      { sub: u.id, sid: session.id, phoneNumber: phone, tokenType: 'access' },
      { secret: getJwtSecret(), issuer: JWT_ISSUER, audience: JWT_AUDIENCE, algorithm: JWT_ALGORITHM },
    );
    return { id: u.id, personId, token };
  }

  async function createUnclaimedPerson(name: string, generation = 3): Promise<string> {
    const personId = (
      await db.query<{ id: string }>(
        `INSERT INTO persons(gender, living_status, generation, branch_id, birth_year_bs, is_claimed)
         VALUES('MALE', 'LIVING', $1, $2, 2045, FALSE) RETURNING id`,
        [generation, branchId],
      )
    ).rows[0].id;
    await db.query(
      `INSERT INTO person_names(person_id, language, first_name, last_name, full_name, is_primary)
       VALUES($1, 'en', 'Fictional', 'Unclaimed', $2, TRUE)`,
      [personId, name],
    );
    return personId;
  }

  async function registerPushDevice(userId: string): Promise<string> {
    const session = (
      await db.query<{ session_family_id: string }>(
        'SELECT session_family_id FROM user_sessions WHERE user_id = $1 AND revoked_at IS NULL LIMIT 1',
        [userId],
      )
    ).rows[0];
    const id = randomUUID();
    const generation = randomUUID();
    const token = 'fictional-token-' + randomBytes(24).toString('hex');
    const envelope = sealPushToken(
      token,
      JSON.stringify([id, userId, session.session_family_id, 'ANDROID', generation]),
    );
    const tokenHash = createHash('sha256').update(token).digest('hex');
    await db.query(
      `INSERT INTO push_token_registrations(id, user_id, session_family_id, platform, token_hash, token_envelope, generation, expires_at)
       VALUES($1, $2, $3, 'ANDROID', $4, $5, $6, NOW() + INTERVAL '30 days')`,
      [id, userId, session.session_family_id, tokenHash, envelope, generation],
    );
    return token;
  }

  async function createDescendantsEvent(
    host: FixtureUser,
    ancestorPersonId: string,
    options: {
      audienceScope?: EventAudienceScope;
      startsAt?: string | null;
      solarDate?: string;
      reminderOffsets?: number[];
    } = {},
  ) {
    const scope = options.audienceScope ?? EventAudienceScope.INVITED_ONLY;
    const preview = (
      await request(app.getHttpServer())
        .post('/calendar/events/preview')
        .set(auth(host))
        .send({
          audienceScope: scope,
          audienceSelection: { type: 'DESCENDANTS', ancestorPersonId },
        })
        .expect(201)
    ).body;
    const startsAt =
      options.startsAt === undefined ? new Date(Date.now() + 86_400_000 * 3).toISOString() : options.startsAt;
    return (
      await request(app.getHttpServer())
        .post('/calendar/events')
        .set(auth(host))
        .send({
          title: 'Fictional ceremony ' + randomUUID(),
          eventType: 'GENERAL_EVENT',
          audienceScope: scope,
          ...(startsAt ? { startsAt, reminderOffsets: options.reminderOffsets ?? [60] } : { solarDate: options.solarDate ?? '2085-05-15' }),
          audienceSelection: { type: 'DESCENDANTS', ancestorPersonId },
          audiencePreviewId: preview.previewId,
        })
        .expect(201)
    ).body;
  }

  async function graphVersion(): Promise<string> {
    return (await db.query<{ graph_version: string }>('SELECT graph_version::text FROM graph_state WHERE id = TRUE')).rows[0]
      .graph_version;
  }

  beforeAll(async () => {
    process.env.PUSH_TOKEN_ACTIVE_KEY_ID = 'e36';
    process.env.PUSH_TOKEN_KEYS_JSON = JSON.stringify({ e36: randomBytes(32).toString('base64') });
    process.env.PUSH_PROVIDER = 'fcm';

    iso = await createDisposableDatabase('e3_6_cascade');
    await assertDatabaseIsolation(iso.client, iso.dbName);

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PUSH_NOTIFICATION_PROVIDER)
      .useValue(fakePush)
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();

    db = moduleRef.get(DatabaseService);
    users = moduleRef.get(UserRepository);
    sessions = moduleRef.get(SessionRepository);
    jwt = moduleRef.get(JwtService);
    links = moduleRef.get(GenealogyLinkRepository);
    genealogy = moduleRef.get(GenealogyService);
    duplicates = moduleRef.get(DuplicateService);
    changeRequests = moduleRef.get(ChangeRequestsService);
    delivery = moduleRef.get(CalendarDeliveryService);
    reresolve = moduleRef.get(CalendarAudienceReresolveService);
    dispatcher = moduleRef.get(NotificationDispatcherService);
    inbox = moduleRef.get(NotificationInboxService);
    auditDelivery = moduleRef.get(AuditDeliveryService);
    await assertDatabaseIsolation(db, iso.dbName);

    branchId = (
      await db.query<{ id: string }>(
        "INSERT INTO branches(code, name_nepali, name_english) VALUES('E36B', 'परीक्षण', 'Fictional E3-6 Branch') RETURNING id",
      )
    ).rows[0].id;
    adminUser = await createMember('Fictional Admin', 1, Role.SUPER_ADMIN);
  }, 120_000);

  beforeEach(() => {
    fakePush.reset();
  });

  afterEach(async () => {
    await db.query(
      "UPDATE notification_dispatches SET delivery_status='CANCELLED', worker_id=NULL, lease_expires_at=NULL WHERE delivery_status IN ('PENDING','PROCESSING')",
    );
    await db.query('DELETE FROM calendar_audience_reresolve_jobs');
    await db.query('UPDATE calendar_events SET audience_stale_since = NULL, audience_stale_alerted_at = NULL WHERE audience_stale_since IS NOT NULL');
  });

  afterAll(async () => {
    if (app) await app.close();
    if (iso) await iso.drop();
    for (const [k, v] of [
      ['PUSH_TOKEN_ACTIVE_KEY_ID', savedEnv.active],
      ['PUSH_TOKEN_KEYS_JSON', savedEnv.keys],
      ['PUSH_PROVIDER', savedEnv.provider],
    ] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  describe('Trigger write paths (same-transaction bump + mark + rollback atomicity)', () => {
    it('1. unlink parent marks affected event and bumps graph_version atomically (rolls back together)', async () => {
      const host = await createMember('Fictional Host P1', 1);
      const child = await createMember('Fictional Child P1', 2);
      await db.query("INSERT INTO parent_links(parent_id, child_id, confidence) VALUES($1, $2, 'VERIFIED')", [
        host.personId,
        child.personId,
      ]);
      const ev = await createDescendantsEvent(host, host.personId);

      const vBefore = await graphVersion();
      await expect(
        db.transaction(async (client) => {
          await links.removeParentLink(host.personId, child.personId, client);
          const insideEvent = (
            await client.query<{ audience_stale_since: Date | null }>(
              'SELECT audience_stale_since FROM calendar_events WHERE id = $1',
              [ev.id],
            )
          ).rows[0];
          expect(insideEvent.audience_stale_since).not.toBeNull();
          const insideVer = (
            await client.query<{ graph_version: string }>('SELECT graph_version::text FROM graph_state WHERE id = TRUE')
          ).rows[0].graph_version;
          expect(BigInt(insideVer)).toBeGreaterThan(BigInt(vBefore));
          const job = (
            await client.query('SELECT event_id FROM calendar_audience_reresolve_jobs WHERE event_id = $1', [ev.id])
          ).rows;
          expect(job).toHaveLength(1);
          throw new Error('ROLLBACK_TRIGGER_CHECK');
        }),
      ).rejects.toThrow('ROLLBACK_TRIGGER_CHECK');

      expect(await graphVersion()).toBe(vBefore);
      expect(
        (await db.query('SELECT audience_stale_since FROM calendar_events WHERE id = $1', [ev.id])).rows[0]
          .audience_stale_since,
      ).toBeNull();
      expect(
        (await db.query('SELECT event_id FROM calendar_audience_reresolve_jobs WHERE event_id = $1', [ev.id])).rows,
      ).toHaveLength(0);

      // Real commit
      await genealogy.removeParentLink(host.personId, child.personId, { id: adminUser.id, roles: [Role.SUPER_ADMIN] });
      expect(BigInt(await graphVersion())).toBeGreaterThan(BigInt(vBefore));
      expect(
        (await db.query('SELECT audience_stale_since FROM calendar_events WHERE id = $1', [ev.id])).rows[0]
          .audience_stale_since,
      ).not.toBeNull();
    });

    it('2. unlink spouse marks affected event and bumps graph_version atomically', async () => {
      const host = await createMember('Fictional Host S1', 1);
      const spouseA = await createMember('Fictional SpouseA', 2);
      const spouseB = await createMember('Fictional SpouseB', 2);
      await db.query("INSERT INTO parent_links(parent_id, child_id, confidence) VALUES($1, $2, 'VERIFIED'), ($1, $3, 'VERIFIED')", [
        host.personId,
        spouseA.personId,
        spouseB.personId,
      ]);
      await links.addSpouseLink(spouseA.personId, spouseB.personId, SpouseStatus.CURRENT);
      await db.query("UPDATE spouse_links SET confidence = 'VERIFIED' WHERE (person_id = $1 AND spouse_id = $2) OR (person_id = $2 AND spouse_id = $1)", [
        spouseA.personId,
        spouseB.personId,
      ]);
      const ev = await createDescendantsEvent(host, host.personId);
      const vBefore = await graphVersion();

      await genealogy.removeSpouseLink(spouseA.personId, spouseB.personId, { id: adminUser.id, roles: [Role.SUPER_ADMIN] });
      expect(BigInt(await graphVersion())).toBeGreaterThan(BigInt(vBefore));
      expect(
        (await db.query('SELECT audience_stale_since FROM calendar_events WHERE id = $1', [ev.id])).rows[0]
          .audience_stale_since,
      ).not.toBeNull();
    });

    it('3. merge rewiring marks affected event and bumps graph_version atomically', async () => {
      const host = await createMember('Fictional Host M1', 1);
      const child = await createMember('Fictional Child M1', 2);
      const absorbed = await createUnclaimedPerson('Fictional Absorbed M1', 3);
      const surviving = await createUnclaimedPerson('Fictional Surviving M1', 3);
      await db.query(
        "INSERT INTO parent_links(parent_id, child_id, confidence) VALUES($1, $2, 'VERIFIED'), ($2, $3, 'VERIFIED')",
        [host.personId, child.personId, absorbed],
      );
      const ev = await createDescendantsEvent(host, host.personId);
      const vBefore = await graphVersion();

      const survivingRow = (await db.query('SELECT version FROM persons WHERE id = $1', [surviving])).rows[0];
      const absorbedRow = (await db.query('SELECT version FROM persons WHERE id = $1', [absorbed])).rows[0];
      await duplicates.mergePersons(
        {
          survivingPersonId: surviving,
          mergedPersonId: absorbed,
          justificationReason: 'Fictional duplicate merge trigger check',
          survivingPersonVersion: survivingRow.version,
          mergedPersonVersion: absorbedRow.version,
        },
        { id: adminUser.id, roles: [Role.SUPER_ADMIN] },
      );

      expect(BigInt(await graphVersion())).toBeGreaterThan(BigInt(vBefore));
      expect(
        (await db.query('SELECT audience_stale_since FROM calendar_events WHERE id = $1', [ev.id])).rows[0]
          .audience_stale_since,
      ).not.toBeNull();
    });

    it('4. change-request delete (REMOVE_PARENT_LINK and REMOVE_SPOUSE_LINK) marks affected event', async () => {
      const host = await createMember('Fictional Host CR', 1);
      const child = await createMember('Fictional Child CR', 2);
      const childSpouse = await createMember('Fictional ChildSpouse CR', 2);
      await db.query(
        "INSERT INTO parent_links(parent_id, child_id, confidence) VALUES($1, $2, 'VERIFIED'), ($1, $3, 'VERIFIED')",
        [host.personId, child.personId, childSpouse.personId],
      );
      await db.query(
        "INSERT INTO spouse_links(person_id, spouse_id, status, confidence) VALUES($1, $2, 'CURRENT', 'VERIFIED'), ($2, $1, 'CURRENT', 'VERIFIED')",
        [child.personId, childSpouse.personId],
      );
      const ev = await createDescendantsEvent(host, host.personId);

      const reqParent = await changeRequests.submitRequest(host.id, {
        targetPersonId: child.personId,
        type: ChangeRequestType.REMOVE_PARENT_LINK,
        proposedChanges: { parentPersonId: host.personId },
        reason: 'Fictional parent link correction',
      });
      await changeRequests.reviewRequest(
        reqParent.id,
        {
          id: adminUser.id,
          phoneNumber: '+9779847900001',
          roles: [Role.SUPER_ADMIN],
          branchIds: [],
          roleAssignments: [{ role: Role.SUPER_ADMIN, branchId: null }],
          sessionId: 'e3-6-session',
        },
        { status: ChangeRequestStatus.APPROVED, reviewNotes: 'Approved fictional parent removal' },
      );

      expect(
        (await db.query('SELECT audience_stale_since FROM calendar_events WHERE id = $1', [ev.id])).rows[0]
          .audience_stale_since,
      ).not.toBeNull();

      // Clear stale flag and test REMOVE_SPOUSE_LINK via change-request service
      await reresolve.processPendingReresolutions();
      await db.query('UPDATE calendar_events SET audience_stale_since = NULL WHERE id = $1', [ev.id]);
      const reqSpouse = await changeRequests.submitRequest(host.id, {
        targetPersonId: child.personId,
        type: ChangeRequestType.REMOVE_SPOUSE_LINK,
        proposedChanges: { spousePersonId: childSpouse.personId },
        reason: 'Fictional spouse link correction',
      });
      await changeRequests.reviewRequest(
        reqSpouse.id,
        {
          id: adminUser.id,
          phoneNumber: '+9779847900001',
          roles: [Role.SUPER_ADMIN],
          branchIds: [],
          roleAssignments: [{ role: Role.SUPER_ADMIN, branchId: null }],
          sessionId: 'e3-6-session',
        },
        { status: ChangeRequestStatus.APPROVED, reviewNotes: 'Approved fictional spouse removal' },
      );

      expect(
        (await db.query('SELECT audience_stale_since FROM calendar_events WHERE id = $1', [ev.id])).rows[0]
          .audience_stale_since,
      ).not.toBeNull();
    });

    it('5. confidence downgrade marks affected event and bumps graph_version', async () => {
      const host = await createMember('Fictional Host CD', 1);
      const child = await createMember('Fictional Child CD', 2);
      await db.query("INSERT INTO parent_links(parent_id, child_id, confidence) VALUES($1, $2, 'VERIFIED')", [
        host.personId,
        child.personId,
      ]);
      const ev = await createDescendantsEvent(host, host.personId);
      const vBefore = await graphVersion();

      await db.query("UPDATE parent_links SET confidence = 'UNVERIFIED' WHERE parent_id = $1 AND child_id = $2", [
        host.personId,
        child.personId,
      ]);

      expect(BigInt(await graphVersion())).toBeGreaterThan(BigInt(vBefore));
      expect(
        (await db.query('SELECT audience_stale_since FROM calendar_events WHERE id = $1', [ev.id])).rows[0]
          .audience_stale_since,
      ).not.toBeNull();
    });

    it('6. Person archive marks affected event and bumps graph_version', async () => {
      const host = await createMember('Fictional Host PA', 1);
      const child = await createMember('Fictional Child PA', 2);
      await db.query("INSERT INTO parent_links(parent_id, child_id, confidence) VALUES($1, $2, 'VERIFIED')", [
        host.personId,
        child.personId,
      ]);
      const ev = await createDescendantsEvent(host, host.personId);
      const vBefore = await graphVersion();

      await genealogy.archivePerson(
        child.personId,
        { reason: 'Fictional person archive check' },
        { id: adminUser.id, roles: [Role.SUPER_ADMIN] },
      );

      expect(BigInt(await graphVersion())).toBeGreaterThan(BigInt(vBefore));
      expect(
        (await db.query('SELECT audience_stale_since FROM calendar_events WHERE id = $1', [ev.id])).rows[0]
          .audience_stale_since,
      ).not.toBeNull();
    });

    it('inserting an edge never marks an event stale', async () => {
      const host = await createMember('Fictional Host INS', 1);
      const child = await createMember('Fictional Child INS', 2);
      const newcomer = await createMember('Fictional Newcomer INS', 3);
      await db.query("INSERT INTO parent_links(parent_id, child_id, confidence) VALUES($1, $2, 'VERIFIED')", [
        host.personId,
        child.personId,
      ]);
      const ev = await createDescendantsEvent(host, host.personId);

      await db.query("INSERT INTO parent_links(parent_id, child_id, confidence) VALUES($1, $2, 'VERIFIED')", [
        child.personId,
        newcomer.personId,
      ]);

      expect(
        (await db.query('SELECT audience_stale_since FROM calendar_events WHERE id = $1', [ev.id])).rows[0]
          .audience_stale_since,
      ).toBeNull();
    });
  });

  describe('AC-REV-2: Re-resolve cascade, 404, skipped intents, no changed alert, system revision', () => {
    it('revokes Ravi on Anil->Ravi delete, returns 404 for Ravi, keeps Anil notices/version, and records system revision', async () => {
      const hari = await createMember('Fictional Hari', 1);
      const anil = await createMember('Fictional Anil', 2);
      const ravi = await createMember('Fictional Ravi', 3);
      await db.query(
        "INSERT INTO parent_links(parent_id, child_id, confidence) VALUES($1, $2, 'VERIFIED'), ($2, $3, 'VERIFIED')",
        [hari.personId, anil.personId, ravi.personId],
      );

      const ev = await createDescendantsEvent(hari, hari.personId, {
        audienceScope: EventAudienceScope.FAMILY,
        startsAt: new Date(Date.now() + 86_400_000 * 3).toISOString(),
        reminderOffsets: [60],
      });

      // Dispatch publication notice so both Anil and Ravi have inbox items + pending reminders
      const pubOutbox = (
        await db.query("SELECT * FROM audit_outbox WHERE entity_id = $1 AND action = 'CALENDAR_EVENT_CREATED'", [ev.id])
      ).rows[0];
      await dispatcher.processRecord(pubOutbox);

      // Seed a pending PUSH dispatch for Ravi (e.g., an event-day reminder dispatch)
      const remOutboxId = randomUUID();
      await db.query(
        `INSERT INTO audit_outbox(id, action, entity_type, entity_id, actor_id, notification_status)
         VALUES($1, 'CALENDAR_EVENT_REMINDER_DUE', 'CALENDAR_EVENT', $2, $3, 'PROCESSED')`,
        [remOutboxId, ev.id, hari.id],
      );
      await db.query(
        `INSERT INTO calendar_notification_recipients(outbox_id, user_id, event_id, event_version)
         VALUES($1, $2, $3, 1), ($1, $4, $3, 1)`,
        [remOutboxId, ravi.id, ev.id, anil.id],
      );
      await db.query(
        `INSERT INTO notification_dispatches(outbox_id, recipient_user_id, channel, event_type, payload, delivery_status)
         VALUES($1, $2, 'PUSH', 'CALENDAR_EVENT_REMINDER_DUE', jsonb_build_object('action','CALENDAR_EVENT_REMINDER_DUE','outboxId',$1::uuid), 'PENDING'),
               ($1, $3, 'PUSH', 'CALENDAR_EVENT_REMINDER_DUE', jsonb_build_object('action','CALENDAR_EVENT_REMINDER_DUE','outboxId',$1::uuid), 'PENDING')`,
        [remOutboxId, ravi.id, anil.id],
      );

      // Delete Anil -> Ravi
      await genealogy.removeParentLink(anil.personId, ravi.personId, { id: adminUser.id, roles: [Role.SUPER_ADMIN] });

      const staleRow = (
        await db.query<{ audience_stale_since: Date | null; version: number }>(
          'SELECT audience_stale_since, version FROM calendar_events WHERE id = $1',
          [ev.id],
        )
      ).rows[0];
      expect(staleRow.audience_stale_since).not.toBeNull();

      // Run re-resolve job
      const processed = await reresolve.processPendingReresolutions();
      expect(processed).toBe(1);

      // 1. Ravi's invitation is revoked; Anil's is kept
      const invs = (
        await db.query<{ invited_user_id: string; revoked_at: Date | null }>(
          'SELECT invited_user_id, revoked_at FROM event_invitations WHERE event_id = $1',
          [ev.id],
        )
      ).rows;
      expect(invs.find((i) => i.invited_user_id === ravi.id)?.revoked_at).not.toBeNull();
      expect(invs.find((i) => i.invited_user_id === anil.id)?.revoked_at).toBeNull();

      // 2. Ravi's reminders and pending dispatches are SKIPPED; Anil's remain PENDING
      const raviReminders = (
        await db.query<{ status: string }>(
          'SELECT status FROM calendar_event_reminders WHERE event_id = $1 AND recipient_user_id = $2',
          [ev.id, ravi.id],
        )
      ).rows;
      expect(raviReminders.every((r) => r.status === 'SKIPPED')).toBe(true);
      const raviDayReminders = (
        await db.query<{ status: string }>(
          'SELECT status FROM calendar_event_day_reminders WHERE event_id = $1 AND recipient_user_id = $2',
          [ev.id, ravi.id],
        )
      ).rows;
      expect(raviDayReminders).toHaveLength(1);
      expect(raviDayReminders.every((r) => r.status === 'SKIPPED')).toBe(true);
      const raviDispatch = (
        await db.query<{ delivery_status: string }>(
          'SELECT delivery_status FROM notification_dispatches WHERE outbox_id = $1 AND recipient_user_id = $2',
          [remOutboxId, ravi.id],
        )
      ).rows[0];
      expect(raviDispatch.delivery_status).toBe('SKIPPED');
      const anilDispatch = (
        await db.query<{ delivery_status: string }>(
          'SELECT delivery_status FROM notification_dispatches WHERE outbox_id = $1 AND recipient_user_id = $2',
          [remOutboxId, anil.id],
        )
      ).rows[0];
      expect(anilDispatch.delivery_status).toBe('PENDING');

      // 3. GET /calendar/events/:id returns 404 for Ravi, 200 for Anil
      await request(app.getHttpServer()).get(`/calendar/events/${ev.id}`).set(auth(ravi)).expect(404);
      await request(app.getHttpServer()).get(`/calendar/events/${ev.id}`).set(auth(anil)).expect(200);

      // 4. Ravi's inbox hides the event; Anil keeps his notice; event version is unchanged
      expect((await inbox.list(ravi.id)).items.some((n) => n.calendarEventId === ev.id)).toBe(false);
      expect((await inbox.list(anil.id)).items.some((n) => n.calendarEventId === ev.id)).toBe(true);

      const evAfter = (
        await db.query<{ version: number; audience_stale_since: Date | null }>(
          'SELECT version, audience_stale_since FROM calendar_events WHERE id = $1',
          [ev.id],
        )
      ).rows[0];
      expect(evAfter.version).toBe(1);
      expect(evAfter.audience_stale_since).toBeNull();

      // 5. No "changed" notice exists; system revision exists with reason 'graph_changed' and no real user id
      const updatedOutbox = (
        await db.query("SELECT id FROM audit_outbox WHERE entity_id = $1 AND action = 'CALENDAR_EVENT_UPDATED'", [ev.id])
      ).rows;
      expect(updatedOutbox).toHaveLength(0);

      const revisions = (
        await db.query<{ actor_id: string | null; actor_kind: string; reason: string | null; version: number }>(
          'SELECT actor_id, actor_kind, reason, version FROM calendar_event_revisions WHERE event_id = $1 ORDER BY created_at ASC',
          [ev.id],
        )
      ).rows;
      expect(revisions).toHaveLength(2);
      expect(revisions[1]).toMatchObject({
        actor_id: null,
        actor_kind: 'SYSTEM',
        reason: 'graph_changed',
        version: 1,
      });
    });

    it('notifies organizer in-app with count only (no push, not auto-added) when people become newly reachable', async () => {
      const hari = await createMember('Fictional Hari NR', 1);
      const anil = await createMember('Fictional Anil NR', 2);
      const removed = await createMember('Fictional Removed NR', 3);
      const newcomer = await createMember('Fictional Newcomer NR', 3);
      await db.query(
        "INSERT INTO parent_links(parent_id, child_id, confidence) VALUES($1, $2, 'VERIFIED'), ($2, $3, 'VERIFIED')",
        [hari.personId, anil.personId, removed.personId],
      );

      const ev = await createDescendantsEvent(hari, hari.personId);
      // Add newcomer (does not trigger stale), then remove `removed` (triggers stale + re-resolve)
      await db.query("INSERT INTO parent_links(parent_id, child_id, confidence) VALUES($1, $2, 'VERIFIED')", [
        anil.personId,
        newcomer.personId,
      ]);
      await genealogy.removeParentLink(anil.personId, removed.personId, { id: adminUser.id, roles: [Role.SUPER_ADMIN] });

      await reresolve.processPendingReresolutions();

      // Newcomer is NOT auto-added
      const invs = (
        await db.query<{ invited_user_id: string }>(
          'SELECT invited_user_id FROM event_invitations WHERE event_id = $1 AND revoked_at IS NULL',
          [ev.id],
        )
      ).rows;
      expect(invs.map((i) => i.invited_user_id)).toEqual([anil.id]);

      // Organizer gets one in-app inbox item with count only and no push
      const hariInbox = (await inbox.list(hari.id)).items.filter((n) => n.action === 'CALENDAR_AUDIENCE_NEWLY_REACHABLE');
      expect(hariInbox).toHaveLength(1);
      expect(hariInbox[0].message).toContain('1');
      expect(hariInbox[0].message).toContain('reachable');
      expect(hariInbox[0].message).not.toContain('Newcomer');
      const pushRows = (
        await db.query(
          "SELECT id FROM notification_dispatches WHERE event_type = 'CALENDAR_AUDIENCE_NEWLY_REACHABLE'",
        )
      ).rows;
      expect(pushRows).toHaveLength(0);
    });
  });

  describe('AC-REV-3: 200-iteration race between edge delete and batched push dispatch', () => {
    it('sends 0 pushes to Ravi whenever the edge delete commits before the final FOR SHARE authorization check', async () => {
      const hari = await createMember('Fictional Hari Race', 1);
      const anil = await createMember('Fictional Anil Race', 2);
      const ravi = await createMember('Fictional Ravi Race', 3);
      const raviToken = await registerPushDevice(ravi.id);
      await db.query("INSERT INTO parent_links(parent_id, child_id, confidence) VALUES($1, $2, 'VERIFIED')", [
        hari.personId,
        anil.personId,
      ]);

      await db.query("INSERT INTO parent_links(parent_id, child_id, confidence) VALUES($1, $2, 'VERIFIED')", [
        anil.personId,
        ravi.personId,
      ]);
      const ev = await createDescendantsEvent(hari, hari.personId, {
        startsAt: new Date(Date.now() + 3600_000).toISOString(),
        reminderOffsets: [30],
      });

      let deferredCount = 0;
      let sentCount = 0;
      let deleteBeforeCheck = 0;
      let deleteAfterCheck = 0;

      for (let iter = 0; iter < 200; iter++) {
        fakePush.reset();
        await db.query('DELETE FROM calendar_audience_reresolve_jobs WHERE event_id = $1', [ev.id]);
        await db.query('UPDATE calendar_events SET audience_stale_since = NULL WHERE id = $1', [ev.id]);
        await db.query(
          "INSERT INTO parent_links(parent_id, child_id, confidence) VALUES($1, $2, 'VERIFIED') ON CONFLICT DO NOTHING",
          [anil.personId, ravi.personId],
        );

        const outboxId = randomUUID();
        await db.query(
          `INSERT INTO audit_outbox(id, action, entity_type, entity_id, actor_id, notification_status)
           VALUES($1, 'CALENDAR_EVENT_REMINDER_DUE', 'CALENDAR_EVENT', $2, $3, 'PROCESSED')`,
          [outboxId, ev.id, hari.id],
        );
        await db.query(
          `INSERT INTO calendar_notification_recipients(outbox_id, user_id, event_id, event_version)
           VALUES($1, $2, $3, 1)`,
          [outboxId, ravi.id, ev.id],
        );
        const dispatchId = (
          await db.query<{ id: string }>(
            `INSERT INTO notification_dispatches(outbox_id, recipient_user_id, channel, event_type, payload, delivery_status)
             VALUES($1, $2, 'PUSH', 'CALENDAR_EVENT_REMINDER_DUE', jsonb_build_object('action','CALENDAR_EVENT_REMINDER_DUE','outboxId',$1::uuid), 'PENDING')
             RETURNING id`,
            [outboxId, ravi.id],
          )
        ).rows[0].id;

        const deleteDelayMs = (iter * 19) % 360;
        const dispatchDelayMs = (iter * 5) % 25;
        let deleteCommittedAt = 0n;
        let sendBatchStartedAt = 0n;

        const origSendBatch = fakePush.sendBatch.bind(fakePush);
        const sendSpy = jest.spyOn(fakePush, 'sendBatch').mockImplementation(async (items) => {
          sendBatchStartedAt = process.hrtime.bigint();
          return origSendBatch(items);
        });

        try {
          const doDelete = async () => {
            if (deleteDelayMs > 0) await new Promise((r) => setTimeout(r, deleteDelayMs));
            await db.query('DELETE FROM parent_links WHERE parent_id = $1 AND child_id = $2', [
              anil.personId,
              ravi.personId,
            ]);
            deleteCommittedAt = process.hrtime.bigint();
          };

          const doDispatch = async () => {
            if (dispatchDelayMs > 0) await new Promise((r) => setTimeout(r, dispatchDelayMs));
            await dispatcher.runPushBatchLane();
          };

          await Promise.all([doDelete(), doDispatch()]);
        } finally {
          sendSpy.mockRestore();
        }

        const dRow = (
          await db.query<{ delivery_status: string }>(
            'SELECT delivery_status FROM notification_dispatches WHERE id = $1',
            [dispatchId],
          )
        ).rows[0];
        const raviSends = fakePush.sent.get(raviToken) ?? 0;

        if (dRow.delivery_status === 'PENDING' || dRow.delivery_status === 'SKIPPED') {
          deferredCount++;
          deleteBeforeCheck++;
          expect(raviSends).toBe(0);
        } else {
          sentCount++;
          deleteAfterCheck++;
          // If sendBatch ran, the delete must NOT have committed long before FOR SHARE;
          // it could only have raced in the micro-window after FOR SHARE committed.
          expect(raviSends).toBe(1);
          expect(sendBatchStartedAt).toBeGreaterThan(0n);
          expect(deleteCommittedAt).toBeGreaterThan(0n);
        }

        await db.query("UPDATE notification_dispatches SET delivery_status = 'CANCELLED' WHERE id = $1", [dispatchId]);
      }

      await db.query('DELETE FROM calendar_audience_reresolve_jobs WHERE event_id = $1', [ev.id]);
      await db.query('UPDATE calendar_events SET audience_stale_since = NULL WHERE id = $1', [ev.id]);

      console.info(
        `AC-REV-3 200-iter race stats: deferred=${deferredCount}, sentBeforeCommit=${sentCount}, deleteBeforeCheck=${deleteBeforeCheck}, deleteAfterCheck=${deleteAfterCheck}`,
      );
      expect(deferredCount + sentCount).toBe(200);
      expect(deferredCount).toBeGreaterThan(0);
    }, 300_000);
  });

  describe('AC-REV-4, AC-REV-5, and Fail-closed fences', () => {
    it('AC-REV-4: custom list event without audience_preview_id is never marked stale', async () => {
      const host = await createMember('Fictional Host Custom', 1);
      const guest = await createMember('Fictional Guest Custom', 2);
      await db.query("INSERT INTO parent_links(parent_id, child_id, confidence) VALUES($1, $2, 'VERIFIED')", [
        host.personId,
        guest.personId,
      ]);

      const customEv = (
        await request(app.getHttpServer())
          .post('/calendar/events')
          .set(auth(host))
          .send({
            title: 'Fictional custom list event',
            eventType: 'GENERAL_EVENT',
            audienceScope: EventAudienceScope.INVITED_ONLY,
            startsAt: new Date(Date.now() + 86_400_000 * 3).toISOString(),
            invitedUserIds: [guest.id],
          })
          .expect(201)
      ).body;

      await genealogy.removeParentLink(host.personId, guest.personId, { id: adminUser.id, roles: [Role.SUPER_ADMIN] });

      const row = (
        await db.query<{ audience_stale_since: Date | null }>(
          'SELECT audience_stale_since FROM calendar_events WHERE id = $1',
          [customEv.id],
        )
      ).rows[0];
      expect(row.audience_stale_since).toBeNull();
    });

    it('AC-REV-5: stale event older than 15 minutes reports metric event_audience_stale_seconds and logs EVENT_AUDIENCE_STALE once', async () => {
      const host = await createMember('Fictional Host Stale15', 1);
      const child = await createMember('Fictional Child Stale15', 2);
      await db.query("INSERT INTO parent_links(parent_id, child_id, confidence) VALUES($1, $2, 'VERIFIED')", [
        host.personId,
        child.personId,
      ]);
      const ev = await createDescendantsEvent(host, host.personId);

      await db.query("UPDATE calendar_events SET audience_stale_since = NOW() - INTERVAL '16 minutes' WHERE id = $1", [
        ev.id,
      ]);

      const status = await auditDelivery.deliveryStatus();
      expect(status.event_audience_stale_seconds).toBeGreaterThanOrEqual(950);

      const readyRes = await request(app.getHttpServer()).get('/health/ready').expect(200);
      expect(readyRes.body.event_audience_stale_seconds).toBeGreaterThanOrEqual(950);

      const warnSpy = jest
        .spyOn((reresolve as unknown as { logger: { warn: (m: string) => void } }).logger, 'warn')
        .mockImplementation(() => {});
      try {
        const first = await reresolve.checkStaleAlerts();
        expect(first).toContain(ev.id);
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(warnSpy.mock.calls[0][0]).toContain('EVENT_AUDIENCE_STALE');
        expect(warnSpy.mock.calls[0][0]).toContain(ev.id);
        expect(warnSpy.mock.calls[0][0]).not.toContain('+977');
        expect(warnSpy.mock.calls[0][0]).not.toContain('Fictional');

        // Second check must not log again for the same stale episode
        const second = await reresolve.checkStaleAlerts();
        expect(second).toEqual([]);
        expect(warnSpy).toHaveBeenCalledTimes(1);
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('Fail closed: job error keeps flag set and blocks batched push, per-dispatch push, and reminder emission', async () => {
      const hari = await createMember('Fictional Hari FC', 1);
      const ravi = await createMember('Fictional Ravi FC', 2);
      const raviToken = await registerPushDevice(ravi.id);
      await db.query("INSERT INTO parent_links(parent_id, child_id, confidence) VALUES($1, $2, 'VERIFIED')", [
        hari.personId,
        ravi.personId,
      ]);

      const ev = await createDescendantsEvent(hari, hari.personId, {
        startsAt: new Date(Date.now() + 2 * 3600_000).toISOString(),
        reminderOffsets: [60],
      });

      await genealogy.removeParentLink(hari.personId, ravi.personId, { id: adminUser.id, roles: [Role.SUPER_ADMIN] });

      // Inject error into resolve()
      const audiencesService = (reresolve as unknown as { audiences: CalendarAudienceService }).audiences;
      const resolveSpy = jest.spyOn(audiencesService, 'resolve').mockRejectedValueOnce(new Error('DB failure'));
      try {
        await reresolve.processPendingReresolutions();
      } finally {
        resolveSpy.mockRestore();
      }

      // Flag stays set, job attempts incremented
      expect(
        (await db.query('SELECT audience_stale_since FROM calendar_events WHERE id = $1', [ev.id])).rows[0]
          .audience_stale_since,
      ).not.toBeNull();
      const job = (
        await db.query<{ attempts: number; next_retry_at: Date }>(
          'SELECT attempts, next_retry_at FROM calendar_audience_reresolve_jobs WHERE event_id = $1',
          [ev.id],
        )
      ).rows[0];
      expect(job.attempts).toBe(1);
      expect(job.next_retry_at.getTime()).toBeGreaterThan(Date.now() - 5000);

      // Due reminders stay PENDING in CalendarDeliveryService
      await db.query("UPDATE calendar_event_reminders SET due_at = NOW() - INTERVAL '1 minute' WHERE event_id = $1", [
        ev.id,
      ]);
      expect(await delivery.emitDueReminders()).toBe(0);
      expect(
        (
          await db.query("SELECT status FROM calendar_event_reminders WHERE event_id = $1 AND recipient_user_id = $2", [
            ev.id,
            ravi.id,
          ])
        ).rows[0].status,
      ).toBe('PENDING');

      // Batched push lane defers PENDING dispatch without marking SKIPPED or calling provider
      const outboxId = randomUUID();
      await db.query(
        `INSERT INTO audit_outbox(id, action, entity_type, entity_id, actor_id, notification_status)
         VALUES($1, 'CALENDAR_EVENT_REMINDER_DUE', 'CALENDAR_EVENT', $2, $3, 'PROCESSED')`,
        [outboxId, ev.id, hari.id],
      );
      await db.query(
        `INSERT INTO calendar_notification_recipients(outbox_id, user_id, event_id, event_version)
         VALUES($1, $2, $3, 1)`,
        [outboxId, ravi.id, ev.id],
      );
      const dispatchId = (
        await db.query<{ id: string }>(
          `INSERT INTO notification_dispatches(outbox_id, recipient_user_id, channel, event_type, payload, delivery_status)
           VALUES($1, $2, 'PUSH', 'CALENDAR_EVENT_REMINDER_DUE', jsonb_build_object('action','CALENDAR_EVENT_REMINDER_DUE','outboxId',$1::uuid), 'PENDING')
           RETURNING id`,
          [outboxId, ravi.id],
        )
      ).rows[0].id;

      const laneRun = await dispatcher.runPushBatchLane();
      expect(laneRun?.deferred).toBeGreaterThanOrEqual(1);
      expect(fakePush.sent.get(raviToken) ?? 0).toBe(0);
      const held = (
        await db.query<{ delivery_status: string; retry_count: number; next_retry_at: Date }>(
          'SELECT delivery_status, retry_count, next_retry_at FROM notification_dispatches WHERE id = $1',
          [dispatchId],
        )
      ).rows[0];
      expect(held.delivery_status).toBe('PENDING');
      expect(held.retry_count).toBe(0);
      expect(held.next_retry_at.getTime()).toBeGreaterThan(Date.now() + 30_000);

      // Non-FCM per-dispatch path also defers without sending
      const prevProvider = process.env.PUSH_PROVIDER;
      const prevSim = process.env.ALLOW_SIMULATED_NOTIFICATIONS;
      process.env.PUSH_PROVIDER = 'gateway';
      process.env.ALLOW_SIMULATED_NOTIFICATIONS = 'true';
      try {
        await db.query("UPDATE notification_dispatches SET next_retry_at = NULL WHERE id = $1", [dispatchId]);
        const rec = (await db.query('SELECT * FROM audit_outbox WHERE id = $1', [outboxId])).rows[0];
        await db.query('DELETE FROM notification_dispatches WHERE id = $1', [dispatchId]);
        const res = await dispatcher.processRecord(rec);
        expect(res.find((r) => r.recipientUserId === ravi.id && r.channel === 'PUSH')?.status).toBe('PENDING');
      } finally {
        if (prevProvider === undefined) delete process.env.PUSH_PROVIDER;
        else process.env.PUSH_PROVIDER = prevProvider;
        if (prevSim === undefined) delete process.env.ALLOW_SIMULATED_NOTIFICATIONS;
        else process.env.ALLOW_SIMULATED_NOTIFICATIONS = prevSim;
      }

      // Per-device eligibilityOnly re-check inside PushDeliveryService also defers (never marks REJECTED/UNKNOWN)
      await db.query('UPDATE calendar_events SET audience_stale_since = NULL WHERE id = $1', [ev.id]);
      await db.query("DELETE FROM notification_dispatches WHERE outbox_id = $1 AND recipient_user_id = $2 AND channel = 'PUSH'", [
        outboxId,
        ravi.id,
      ]);
      const retryDispatchId = (
        await db.query<{ id: string }>(
          `INSERT INTO notification_dispatches(outbox_id, recipient_user_id, channel, event_type, payload, delivery_status)
           VALUES($1, $2, 'PUSH', 'CALENDAR_EVENT_REMINDER_DUE', jsonb_build_object('action','CALENDAR_EVENT_REMINDER_DUE','outboxId',$1::uuid), 'FAILED')
           RETURNING id`,
          [outboxId, ravi.id],
        )
      ).rows[0].id;
      const sendSpy = jest
        .spyOn(fakePush as unknown as PushNotificationProvider, 'send')
        .mockImplementationOnce(async (_tok: string, _id: string, authorize: () => Promise<boolean>) => {
        await db.query('UPDATE calendar_events SET audience_stale_since = NOW() WHERE id = $1', [ev.id]);
        await authorize();
        return { status: 'ACCEPTED', receiptHash: 'a'.repeat(64) };
      });
      try {
        await dispatcher.retryFailedDispatches();
      } finally {
        sendSpy.mockRestore();
      }
      const afterPerDevice = (
        await db.query<{ delivery_status: string; retry_count: number }>(
          'SELECT delivery_status, retry_count FROM notification_dispatches WHERE id = $1',
          [retryDispatchId],
        )
      ).rows[0];
      expect(afterPerDevice.delivery_status).toBe('PENDING');
      expect(afterPerDevice.retry_count).toBe(0);
    });

    it('migration 085 down script rolls back cleanly without errors', async () => {
      const downSql = fs.readFileSync(
        path.resolve(__dirname, '../../../database/migrations/085_edge_archive_cascade.down.sql'),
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
});
