import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as request from 'supertest';
import { randomUUID } from 'crypto';
import { WebSocket } from 'ws';
import { AppModule } from '../src/app.module';
import { DatabaseService } from '../src/database/database.service';
import { UserRepository } from '../src/database/repositories/user.repository';
import { SessionRepository } from '../src/database/repositories/session.repository';
import { ChatService } from '../src/modules/chat/chat.service';
import { ChatEvents } from '../src/modules/chat/chat-events';
import { ChatEventsSubscriber } from '../src/modules/chat/chat-events-subscriber';
import { CalendarService } from '../src/modules/calendar/calendar.service';
import { EventAudienceScope, EventType, Role } from '@kashyap/contracts';
import { getJwtSecret, JWT_ALGORITHM, JWT_AUDIENCE, JWT_ISSUER } from '../src/modules/auth/auth.constants';
import { createDisposableDatabase, DisposableDatabase, assertDatabaseIsolation } from './helpers/disposable-db';

interface FixtureUser {
  id: string;
  phoneNumber: string;
  sessionId: string;
  personId: string | null;
  token: string;
  roles: Role[];
  branchIds: string[];
  roleAssignments: Array<{ role: Role; branchId: string }>;
}

describe('Event organizer direct chat & event group creation (EVT-10, AC-EVT-10-2, AC-EVT-10-3)', () => {
  let iso: DisposableDatabase;
  let app: INestApplication;
  let module: TestingModule;
  let db: DatabaseService;
  let chat: ChatService;
  let calendar: CalendarService;
  let chatEvents: ChatEvents;

  let branch: string;
  let otherBranch: string;

  let anil: FixtureUser; // organizer
  let hari: FixtureUser; // Going
  let gita: FixtureUser; // Maybe
  let ram: FixtureUser; // Invited (awaiting)
  let bikash: FixtureUser; // Outside audience / Declined
  let maya: FixtureUser; // Minor (17)
  let blockedInvitee: FixtureUser; // Going but chat_blocks with Anil
  let revokedInvitee: FixtureUser; // Going then invitation revoked
  let unlinkedUser: FixtureUser; // Verified account without Person
  let branchManager: FixtureUser; // BRANCH_ADMIN for branch
  let otherBranchManager: FixtureUser; // BRANCH_ADMIN for otherBranch
  let superAdmin: FixtureUser; // SUPER_ADMIN
  let kamalaPersonId: string; // Unclaimed Person (no account)

  const auth = (u: FixtureUser) => ({ Authorization: `Bearer ${u.token}` });

  async function createFixtureUser(
    phone: string,
    fullName: string,
    targetBranch: string,
    options: { role?: Role; birthYearBs?: number; withPerson?: boolean } = {},
  ): Promise<FixtureUser> {
    const role = options.role ?? Role.VERIFIED_MEMBER;
    const u = await module.get(UserRepository).findOrCreateByPhone(phone);
    await module.get(UserRepository).assignRole(u.id, role, targetBranch);

    let personId: string | null = null;
    if (options.withPerson !== false) {
      const birthYearBs = options.birthYearBs ?? 2040;
      const person = (
        await db.query<{ id: string }>(
          `INSERT INTO persons(gender, living_status, generation, branch_id, birth_year_bs, is_claimed, claimed_user_id)
           VALUES('MALE', 'LIVING', 3, $1, $2, TRUE, $3) RETURNING id`,
          [targetBranch, birthYearBs, u.id],
        )
      ).rows[0];
      personId = person.id;
      await db.query(
        `INSERT INTO person_names(person_id, language, first_name, last_name, full_name, is_primary)
         VALUES($1, 'en', 'Fictional', 'Member', $2, TRUE)`,
        [personId, fullName],
      );
      await db.query('UPDATE user_accounts SET person_id=$2 WHERE id=$1', [u.id, personId]);
    }

    await db.query(
      'INSERT INTO notification_preferences(user_id, push_enabled, sms_enabled, email_enabled) VALUES($1, false, false, false) ON CONFLICT(user_id) DO NOTHING',
      [u.id],
    );
    const session = await module.get(SessionRepository).createSession({
      userId: u.id,
      refreshTokenHash: randomUUID(),
      devicePlatform: 'WEB',
      ipAddress: '127.0.0.1',
      userAgent: 'chat-event-group-test',
      expiresAt: new Date(Date.now() + 3600000),
    });
    const token = module.get(JwtService).sign(
      { sub: u.id, sid: session.id, phoneNumber: phone, tokenType: 'access' },
      { secret: getJwtSecret(), issuer: JWT_ISSUER, audience: JWT_AUDIENCE, algorithm: JWT_ALGORITHM },
    );
    return {
      id: u.id,
      phoneNumber: phone,
      sessionId: session.id,
      personId,
      token,
      roles: [role],
      branchIds: [targetBranch],
      roleAssignments: [{ role, branchId: targetBranch }],
    };
  }

  function openSocket(token: string) {
    const ws = new WebSocket(
      `ws://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}/chat/socket`,
      { origin: 'http://127.0.0.1:3002' },
    );
    const queue: Array<Record<string, unknown>> = [];
    ws.on('message', data => queue.push(JSON.parse(data.toString()) as Record<string, unknown>));
    const opened = new Promise<void>((resolve, reject) => {
      ws.once('open', () => {
        ws.send(JSON.stringify({ type: 'auth', token }));
        resolve();
      });
      ws.once('error', reject);
    });
    async function frame(
      type: string,
      predicate: (f: Record<string, unknown>) => boolean = () => true,
      timeout = 8000,
    ) {
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        const index = queue.findIndex(f => f.type === type && predicate(f));
        if (index >= 0) return queue.splice(index, 1)[0];
        await new Promise(r => setTimeout(r, 20));
      }
      throw new Error(`Expected socket ${type}`);
    }
    async function join(conversationId: string) {
      await opened;
      await frame('authenticated');
      ws.send(JSON.stringify({ type: 'subscribe', conversationId }));
      return frame('snapshot');
    }
    return { ws, join, frame };
  }

  beforeAll(async () => {
    iso = await createDisposableDatabase('chat_event_group');
    await assertDatabaseIsolation(iso.client, iso.dbName);
    module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    await app.listen(0, '127.0.0.1');
    db = module.get(DatabaseService);
    chat = module.get(ChatService);
    calendar = module.get(CalendarService);
    chatEvents = module.get(ChatEvents);
    await assertDatabaseIsolation(db, iso.dbName);

    const subscriber = module.get(ChatEventsSubscriber);
    subscriber.start();
    const deadline = Date.now() + 15000;
    while (subscriber.isDegraded() && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 50));
    }

    branch = (
      await db.query<{ id: string }>(
        "INSERT INTO branches(code, name_nepali, name_english) VALUES('EVT_GRP_A', 'शाखा क', 'Fictional Branch A') RETURNING id",
      )
    ).rows[0].id;
    otherBranch = (
      await db.query<{ id: string }>(
        "INSERT INTO branches(code, name_nepali, name_english) VALUES('EVT_GRP_B', 'शाखा ख', 'Fictional Branch B') RETURNING id",
      )
    ).rows[0].id;

    anil = await createFixtureUser('+9779847800001', 'Fictional Anil', branch);
    hari = await createFixtureUser('+9779847800002', 'Fictional Hari', branch);
    gita = await createFixtureUser('+9779847800003', 'Fictional Gita', branch);
    ram = await createFixtureUser('+9779847800004', 'Fictional Ram', branch);
    bikash = await createFixtureUser('+9779847800005', 'Fictional Bikash', otherBranch);
    maya = await createFixtureUser('+9779847800006', 'Fictional Maya', branch, { birthYearBs: 2066 });
    blockedInvitee = await createFixtureUser('+9779847800007', 'Fictional Blocked', branch);
    revokedInvitee = await createFixtureUser('+9779847800008', 'Fictional Revoked', branch);
    unlinkedUser = await createFixtureUser('+9779847800009', 'Fictional Unlinked', branch, { withPerson: false });
    branchManager = await createFixtureUser('+9779847800010', 'Fictional Branch Manager', branch, {
      role: Role.BRANCH_ADMIN,
    });
    otherBranchManager = await createFixtureUser('+9779847800011', 'Fictional Other Manager', otherBranch, {
      role: Role.BRANCH_ADMIN,
    });
    superAdmin = await createFixtureUser('+9779847800012', 'Fictional Super Admin', otherBranch, {
      role: Role.SUPER_ADMIN,
    });

    kamalaPersonId = (
      await db.query<{ id: string }>(
        "INSERT INTO persons(gender, living_status, generation, branch_id, birth_year_bs, is_claimed) VALUES('FEMALE', 'LIVING', 2, $1, 2015, FALSE) RETURNING id",
        [branch],
      )
    ).rows[0].id;
    await db.query(
      "INSERT INTO person_names(person_id, language, first_name, last_name, full_name, is_primary) VALUES($1, 'en', 'Fictional', 'Kamala', 'Fictional Kamala', TRUE)",
      [kamalaPersonId],
    );
  }, 60000);

  afterAll(async () => {
    if (app) await app.close();
    if (iso) await iso.drop();
  });

  it('AC-EVT-10-2: "Message organizer" opens a direct conversation only when MSG-01 chat eligibility holds', async () => {
    const startsAt = new Date(Date.now() + 86400000 * 4).toISOString();
    const created = await calendar.createEvent(anil.id, {
      title: 'Fictional Message Organizer Ceremony',
      eventType: EventType.KUL_PUJA,
      audienceScope: EventAudienceScope.INVITED_ONLY,
      startsAt,
      invitedUserIds: [hari.id, maya.id, blockedInvitee.id],
    });
    await db.query(
      "INSERT INTO event_invitations(event_id, invited_user_id, rsvp_status) VALUES($1, $2, 'INVITED')",
      [created.id, unlinkedUser.id],
    );

    const msgOrg = (u: FixtureUser) =>
      request(app.getHttpServer()).post(`/chat/event-organizers/${created.id}`).set(auth(u));

    // Eligible invitee (Hari) sees canMessageOrganizer=true and creates/reuses one DIRECT conversation
    const hariDetail = await request(app.getHttpServer())
      .get(`/calendar/events/${created.id}`)
      .set(auth(hari))
      .expect(200);
    expect(hariDetail.body.canMessageOrganizer).toBe(true);

    const [first, second] = await Promise.all([msgOrg(hari).expect(201), msgOrg(hari).expect(201)]);
    expect(first.body).toMatchObject({ id: second.body.id, type: 'DIRECT', isParticipant: true });

    // Organizer cannot message themselves; uninvited outsider & nonexistent event return identical 404
    const organizerSelf = await msgOrg(anil).expect(404);
    const outsiderRes = await msgOrg(bikash).expect(404);
    const nonexistentRes = await request(app.getHttpServer())
      .post(`/chat/event-organizers/${randomUUID()}`)
      .set(auth(hari))
      .expect(404);
    expect(outsiderRes.body.message).toBe(nonexistentRes.body.message);
    expect(organizerSelf.body.message).toBe(nonexistentRes.body.message);

    // Minor invitee (Maya) and unlinked account cannot open direct chat (MSG-01 -> 403)
    await msgOrg(maya).expect(403);
    await msgOrg(unlinkedUser).expect(403);

    // Blocked invitee cannot open direct chat (403)
    await db.query('INSERT INTO chat_blocks(blocker_id, blocked_id) VALUES($1, $2)', [
      anil.id,
      blockedInvitee.id,
    ]);
    try {
      await msgOrg(blockedInvitee).expect(403);
    } finally {
      await db.query('DELETE FROM chat_blocks WHERE blocker_id=$1 AND blocked_id=$2', [
        anil.id,
        blockedInvitee.id,
      ]);
    }

    // Contact visibility restriction on organizer blocks direct chat (403)
    await db.query("UPDATE persons SET profile_visibility='PRIVATE' WHERE id=$1", [anil.personId]);
    try {
      await msgOrg(hari).expect(403);
    } finally {
      await db.query("UPDATE persons SET profile_visibility='VERIFIED_COMMUNITY' WHERE id=$1", [
        anil.personId,
      ]);
    }

    // Declined RSVP hides canMessageOrganizer and rejects open
    await calendar.rsvpEvent(created.id, hari.id, { response: 'DECLINED' });
    const afterDecline = await request(app.getHttpServer())
      .get(`/calendar/events/${created.id}`)
      .set(auth(hari))
      .expect(200);
    expect(afterDecline.body.canMessageOrganizer).toBe(false);
    await msgOrg(hari).expect(404);

    // Restoring RSVP allows again, then cancelling event closes it
    await calendar.rsvpEvent(created.id, hari.id, { response: 'GOING' });
    await calendar.cancelEvent(created.id, anil as never, { version: 1, reason: 'Fictional cancellation' });
    await msgOrg(hari).expect(404);
  });

  it('AC-EVT-10-3: creates one event group from current Going/Maybe accounts, ignores later RSVPs, and enforces group rules + E0-5 signals', async () => {
    const startsAt = new Date(Date.now() + 86400000 * 6).toISOString();
    const created = await calendar.createEvent(anil.id, {
      title: 'Fictional Bratabandha Coordination',
      eventType: EventType.BRATABANDHA,
      audienceScope: EventAudienceScope.INVITED_ONLY,
      startsAt,
      invitedUserIds: [hari.id, gita.id, ram.id, bikash.id, maya.id, blockedInvitee.id, revokedInvitee.id],
    });

    // Unclaimed Person (Kamala) invited with proxy GOING -> must be skipped (no account, no invented user)
    await db.query(
      "INSERT INTO event_invitations(event_id, invited_person_id, rsvp_status, proxy_by) VALUES($1, $2, 'GOING', $3)",
      [created.id, kamalaPersonId, anil.id],
    );

    await calendar.rsvpEvent(created.id, hari.id, { response: 'GOING' });
    await calendar.rsvpEvent(created.id, gita.id, { response: 'MAYBE' });
    // Ram remains INVITED (awaiting)
    await calendar.rsvpEvent(created.id, bikash.id, { response: 'DECLINED' });
    await calendar.rsvpEvent(created.id, maya.id, { response: 'GOING' });
    await calendar.rsvpEvent(created.id, blockedInvitee.id, { response: 'GOING' });
    await calendar.rsvpEvent(created.id, revokedInvitee.id, { response: 'GOING' });
    await db.query('UPDATE event_invitations SET revoked_at=NOW() WHERE event_id=$1 AND invited_user_id=$2', [
      created.id,
      revokedInvitee.id,
    ]);
    await db.query('INSERT INTO chat_blocks(blocker_id, blocked_id) VALUES($1, $2)', [
      blockedInvitee.id,
      anil.id,
    ]);

    const createGroupReq = (u: FixtureUser, body?: Record<string, unknown>) =>
      request(app.getHttpServer())
        .post(`/chat/event-groups/${created.id}`)
        .set(auth(u))
        .send(body);

    // Validation & auth checks
    await request(app.getHttpServer()).post(`/chat/event-groups/${created.id}`).expect(401);
    await request(app.getHttpServer()).post('/chat/event-groups/not-a-uuid').set(auth(anil)).expect(400);
    await createGroupReq(anil, { memberPersonIds: [ram.personId] }).expect(400);

    // Uninvited outsider (no visibility) and nonexistent event return identical neutral 404
    const missingRes = await request(app.getHttpServer())
      .post(`/chat/event-groups/${randomUUID()}`)
      .set(auth(anil))
      .expect(404);
    const outsiderUser = await createFixtureUser('+9779847800099', 'Fictional Outsider', otherBranch);
    const outsiderRes = await createGroupReq(outsiderUser).expect(404);
    expect(outsiderRes.body).toEqual(missingRes.body);

    // Invitee who can see event but is not organizer/manager gets 403
    await createGroupReq(hari).expect(403);

    // Concurrent creates by organizer produce exactly one group (idempotent)
    const [res1, res2] = await Promise.all([createGroupReq(anil).expect(201), createGroupReq(anil).expect(201)]);
    expect(res1.body.id).toBe(res2.body.id);
    expect(res1.body).toMatchObject({
      type: 'GROUP',
      eventId: created.id,
      title: 'Fictional Bratabandha Coordination',
      isParticipant: true,
      myRole: 'OWNER',
      version: 1,
      memberCount: 3,
    });

    const groupId = res1.body.id as string;
    const convRows = (await db.query('SELECT * FROM chat_conversations WHERE event_id=$1', [created.id])).rows;
    expect(convRows).toHaveLength(1);

    const detail = await chat.info(groupId, anil as never);
    const memberIds = detail.members.map((m: { userId: string }) => m.userId).sort();
    expect(memberIds).toEqual([anil.id, gita.id, hari.id].sort());
    expect(detail.members.find((m: { userId: string }) => m.userId === anil.id)?.role).toBe('OWNER');

    // Audit recorded once with no PII
    const audits = (
      await db.query("SELECT * FROM audit_outbox WHERE entity_id=$1 AND action='CHAT_GROUP_CREATED'", [groupId])
    ).rows;
    expect(audits).toHaveLength(1);
    expect(JSON.stringify(audits)).not.toContain('+977');
    expect(JSON.stringify(audits)).not.toContain('Fictional Kamala');

    // Later RSVP changes must NOT alter membership automatically (even on repeat POST)
    await calendar.rsvpEvent(created.id, ram.id, { response: 'GOING' });
    await calendar.rsvpEvent(created.id, hari.id, { response: 'DECLINED' });
    const repeat = await createGroupReq(anil).expect(201);
    expect(repeat.body.id).toBe(groupId);
    expect(
      (await chat.info(groupId, anil as never)).members.map((m: { userId: string }) => m.userId).sort(),
    ).toEqual([anil.id, gita.id, hari.id].sort());

    // Non-member cannot self-join private event group
    await request(app.getHttpServer()).post(`/chat/conversations/${groupId}/join`).set(auth(ram)).expect(404);

    // Owner cannot leave before transferring ownership
    await request(app.getHttpServer()).post(`/chat/conversations/${groupId}/leave`).set(auth(anil)).expect(409);

    // E0-5 membership signals & WebSocket close on removal and leave; existing history boundary on manual add
    const oldMsg = await chat.send(groupId, anil as never, {
      content: 'Before manual add',
      clientMessageId: randomUUID(),
    });
    const hariWs = openSocket(hari.token);
    const gitaWs = openSocket(gita.token);
    try {
      await hariWs.join(groupId);
      await gitaWs.join(groupId);

      const publishSpy = jest.spyOn(chatEvents, 'publish');

      const hariClosed = new Promise<number>(resolve => hariWs.ws.once('close', resolve));
      await request(app.getHttpServer())
        .delete(`/chat/conversations/${groupId}/members/${hari.id}`)
        .set(auth(anil))
        .send({ version: 1 })
        .expect(200);
      expect(publishSpy).toHaveBeenCalledWith(groupId, 'membership');
      expect(await hariClosed).toBe(4403);
      await request(app.getHttpServer()).get(`/chat/conversations/${groupId}/messages`).set(auth(hari)).expect(404);

      const gitaClosed = new Promise<number>(resolve => gitaWs.ws.once('close', resolve));
      await request(app.getHttpServer())
        .post(`/chat/conversations/${groupId}/leave`)
        .set(auth(gita))
        .expect(201);
      expect(publishSpy).toHaveBeenCalledWith(groupId, 'membership');
      expect(await gitaClosed).toBe(4403);
      await request(app.getHttpServer()).get(`/chat/conversations/${groupId}/messages`).set(auth(gita)).expect(404);

      // Idempotent call after removal/leave must NOT re-add Hari or Gita
      await createGroupReq(anil).expect(201);
      expect(
        (await chat.info(groupId, anil as never)).members.map((m: { userId: string }) => m.userId),
      ).toEqual([anil.id]);

      // Manual add via existing ChatService path publishes membership and isolates old history
      await request(app.getHttpServer())
        .post(`/chat/conversations/${groupId}/members`)
        .set(auth(anil))
        .send({ version: 3, personId: ram.personId })
        .expect(201);
      expect(publishSpy).toHaveBeenCalledWith(groupId, 'membership');
      publishSpy.mockRestore();

      const ramMsgs = (
        await request(app.getHttpServer())
          .get(`/chat/conversations/${groupId}/messages`)
          .set(auth(ram))
          .expect(200)
      ).body;
      expect(ramMsgs.some((m: { id: string }) => m.id === oldMsg.id)).toBe(false);
    } finally {
      hariWs.ws.terminate();
      gitaWs.ws.terminate();
      await db.query('DELETE FROM chat_blocks WHERE blocker_id=$1 AND blocked_id=$2', [
        blockedInvitee.id,
        anil.id,
      ]);
    }
  }, 30000);

  it('recognizes branch/super event managers, includes organizer as member, enforces eventVisibility, and rejects cancelled/recurring', async () => {
    // 1. Branch event created by Anil in `branch`: branchManager (BRANCH_ADMIN in `branch`) can create group;
    //    otherBranchManager (BRANCH_ADMIN in `otherBranch`) gets 404 when outside audience, 403 when invited to branch-tagged event.
    const branchEvent = await calendar.createEvent(anil.id, {
      title: 'Fictional Branch Event',
      eventType: EventType.COMMUNITY_MEETING,
      audienceScope: EventAudienceScope.BRANCH,
      branchId: branch,
      startsAt: new Date(Date.now() + 86400000 * 7).toISOString(),
      invitedUserIds: [hari.id],
    });
    await calendar.rsvpEvent(branchEvent.id, hari.id, { response: 'GOING' });

    await request(app.getHttpServer())
      .post(`/chat/event-groups/${branchEvent.id}`)
      .set(auth(otherBranchManager))
      .expect(404);

    const communityBranchEvent = await calendar.createEvent(anil.id, {
      title: 'Fictional Community Branch-Tagged Event',
      eventType: EventType.COMMUNITY_MEETING,
      audienceScope: EventAudienceScope.COMMUNITY,
      branchId: branch,
      startsAt: new Date(Date.now() + 86400000 * 7 + 3600000).toISOString(),
    });
    await request(app.getHttpServer())
      .post(`/chat/event-groups/${communityBranchEvent.id}`)
      .set(auth(otherBranchManager))
      .expect(403);

    const mgrGroup = await request(app.getHttpServer())
      .post(`/chat/event-groups/${branchEvent.id}`)
      .set(auth(branchManager))
      .expect(201);
    expect(mgrGroup.body).toMatchObject({ myRole: 'OWNER', isParticipant: true, memberCount: 3 });
    const mgrDetail = await chat.info(mgrGroup.body.id, branchManager as never);
    expect(mgrDetail.members.map((m: { userId: string }) => m.userId).sort()).toEqual(
      [branchManager.id, anil.id, hari.id].sort(),
    );

    // 2. Super Admin can create an event group for a private event
    const superEvent = await calendar.createEvent(anil.id, {
      title: 'Fictional Super Event',
      eventType: EventType.GENERAL_EVENT,
      audienceScope: EventAudienceScope.INVITED_ONLY,
      startsAt: new Date(Date.now() + 86400000 * 8).toISOString(),
      invitedUserIds: [gita.id],
    });
    await calendar.rsvpEvent(superEvent.id, gita.id, { response: 'MAYBE' });
    const superGroup = await request(app.getHttpServer())
      .post(`/chat/event-groups/${superEvent.id}`)
      .set(auth(superAdmin))
      .expect(201);
    expect(superGroup.body.memberCount).toBe(3); // superAdmin (OWNER) + anil + gita

    // 3. Cancelled event without existing group -> 409
    const cancelledEvent = await calendar.createEvent(anil.id, {
      title: 'Fictional Cancelled Event',
      eventType: EventType.GENERAL_EVENT,
      audienceScope: EventAudienceScope.PRIVATE,
      startsAt: new Date(Date.now() + 86400000 * 9).toISOString(),
      invitedUserIds: [],
    });
    await calendar.cancelEvent(cancelledEvent.id, anil as never, { version: 1, reason: 'Cancelled before group' });
    await request(app.getHttpServer())
      .post(`/chat/event-groups/${cancelledEvent.id}`)
      .set(auth(anil))
      .expect(409);

    // 4. Recurring occurrence -> 404
    const ruleId = (
      await db.query<{ id: string }>(
        `INSERT INTO calendar_recurrence_rules(owner_id, source_event_id, source_version, source_date, local_time, leap_policy, rule_version, source_ref, consent_granted, state)
         VALUES($1, $2, 1, '2026-06-01', '10:00', 'FEBRUARY_28', 'gregorian-annual-1', 'fixture', TRUE, 'PENDING') RETURNING id`,
        [anil.id, branchEvent.id],
      )
    ).rows[0].id;
    const recurringEventId = (
      await db.query<{ id: string }>(
        `INSERT INTO calendar_events(title, event_type, host_user_id, audience_scope, date_bs, recurrence_rule_id, recurrence_year, provenance)
         VALUES('Fictional Annual Occurrence', 'KUL_PUJA', $1, 'PRIVATE', '2083-01-01', $2, 2083, '{}') RETURNING id`,
        [anil.id, ruleId],
      )
    ).rows[0].id;
    await request(app.getHttpServer())
      .post(`/chat/event-groups/${recurringEventId}`)
      .set(auth(anil))
      .expect(404);
  });
});
