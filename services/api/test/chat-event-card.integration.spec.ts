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
  personId: string;
  token: string;
  roles: Role[];
  branchIds: string[];
  roleAssignments: Array<{ role: Role; branchId: string }>;
}

describe('Event card in chat with permission-checked per-viewer render (EVT-10, AC-EVT-10-1)', () => {
  let iso: DisposableDatabase;
  let app: INestApplication;
  let module: TestingModule;
  let db: DatabaseService;
  let chat: ChatService;
  let calendar: CalendarService;
  let chatEvents: ChatEvents;

  let branch: string;
  let otherBranch: string;
  let anil: FixtureUser;
  let hari: FixtureUser;
  let bikash: FixtureUser;
  let groupId: string;
  let privateEventId: string;
  let privateEventStartsAt: string;

  const auth = (u: FixtureUser) => `Bearer ${u.token}`;

  async function createUser(phone: string, fullName: string, targetBranch: string): Promise<FixtureUser> {
    const u = await module.get(UserRepository).findOrCreateByPhone(phone);
    await module.get(UserRepository).assignRole(u.id, Role.VERIFIED_MEMBER, targetBranch);
    const person = (
      await db.query(
        "INSERT INTO persons(gender,living_status,generation,branch_id,birth_year_bs,is_claimed,claimed_user_id) VALUES('MALE','LIVING',3,$1,2040,true,$2) RETURNING id",
        [targetBranch, u.id],
      )
    ).rows[0];
    await db.query(
      "INSERT INTO person_names(person_id,language,first_name,last_name,full_name,is_primary) VALUES($1,'en','Fictional','Member',$2,true)",
      [person.id, fullName],
    );
    await db.query('UPDATE user_accounts SET person_id=$2 WHERE id=$1', [u.id, person.id]);
    await db.query(
      'INSERT INTO notification_preferences(user_id,push_enabled,sms_enabled,email_enabled) VALUES($1,false,false,false) ON CONFLICT(user_id) DO NOTHING',
      [u.id],
    );
    const session = await module.get(SessionRepository).createSession({
      userId: u.id,
      refreshTokenHash: randomUUID(),
      devicePlatform: 'WEB',
      ipAddress: '127.0.0.1',
      userAgent: 'chat-event-card-test',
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
      personId: person.id,
      token,
      roles: [Role.VERIFIED_MEMBER],
      branchIds: [targetBranch],
      roleAssignments: [{ role: Role.VERIFIED_MEMBER, branchId: targetBranch }],
    };
  }

  function openSocket(token: string) {
    const ws = new WebSocket(`ws://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}/chat/socket`, {
      origin: 'http://127.0.0.1:3002',
    });
    const queue: Array<Record<string, unknown>> = [];
    ws.on('message', data => queue.push(JSON.parse(data.toString()) as Record<string, unknown>));
    const opened = new Promise<void>((resolve, reject) => {
      ws.once('open', () => {
        ws.send(JSON.stringify({ type: 'auth', token }));
        resolve();
      });
      ws.once('error', reject);
    });
    async function frame(type: string, predicate: (f: Record<string, unknown>) => boolean = () => true, timeout = 8000) {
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
    iso = await createDisposableDatabase('chat_event_card');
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
      await db.query("INSERT INTO branches(code,name_nepali,name_english) VALUES('EVT_CARD_A','शाखा क','Fictional Branch A') RETURNING id")
    ).rows[0].id;
    otherBranch = (
      await db.query("INSERT INTO branches(code,name_nepali,name_english) VALUES('EVT_CARD_B','शाखा ख','Fictional Branch B') RETURNING id")
    ).rows[0].id;

    anil = await createUser('+9779847600001', 'Fictional Anil', branch);
    hari = await createUser('+9779847600002', 'Fictional Hari', branch);
    bikash = await createUser('+9779847600003', 'Fictional Bikash', otherBranch);

    // Group containing Anil (organizer/sender), Hari (invited), and Bikash (not invited)
    groupId = (
      await chat.create(anil, {
        type: 'GROUP',
        title: 'Fictional Mixed Group',
        memberPersonIds: [hari.personId, bikash.personId],
      })
    ).id;

    privateEventStartsAt = new Date(Date.now() + 86400000 * 5).toISOString();
    const createdEvent = await calendar.createEvent(anil.id, {
      title: 'Fictional Secret Bratabandha',
      eventType: EventType.BRATABANDHA,
      audienceScope: EventAudienceScope.PRIVATE,
      location: 'Fictional Courtyard Hall',
      startsAt: privateEventStartsAt,
      invitedUserIds: [hari.id],
    });
    privateEventId = createdEvent.id;

    await calendar.rsvpEvent(privateEventId, hari.id, { response: 'GOING' });
  }, 60000);

  afterAll(async () => {
    if (app) await app.close();
    if (iso) await iso.drop();
  });

  it('AC-EVT-10-1: member who can see the event gets the card; chat member outside audience gets available:false with no details', async () => {
    const clientMessageId = randomUUID();
    const publishSpy = jest.spyOn(chatEvents, 'publish');

    const sent = await request(app.getHttpServer())
      .post(`/chat/conversations/${groupId}/messages`)
      .set('Authorization', auth(anil))
      .send({ content: 'Please check the ceremony schedule', eventId: privateEventId, clientMessageId })
      .expect(201);

    expect(publishSpy).toHaveBeenCalledWith(groupId, 'message', sent.body.sequence);
    publishSpy.mockRestore();

    // Verify stored row only stores event_id and sender's own text, never copied event fields
    const stored = (await db.query('SELECT message_text, event_id FROM chat_messages WHERE id=$1', [sent.body.id])).rows[0];
    expect(stored.event_id).toBe(privateEventId);
    expect(stored.message_text).toBe('Please check the ceremony schedule');

    // Authorized member (Hari) sees full card with his own RSVP
    const hariMsgs = (
      await request(app.getHttpServer())
        .get(`/chat/conversations/${groupId}/messages`)
        .set('Authorization', auth(hari))
        .expect(200)
    ).body;
    const hariMsg = hariMsgs.find((m: { id: string }) => m.id === sent.body.id);
    expect(hariMsg).toBeDefined();
    expect(hariMsg.content).toBe('Please check the ceremony schedule');
    expect(hariMsg.eventCard).toEqual({
      eventId: privateEventId,
      available: true,
      title: 'Fictional Secret Bratabandha',
      startsAt: privateEventStartsAt,
      solarDate: null,
      isAllDay: false,
      tithiYearBs: null,
      tithiMonthBs: null,
      tithiPaksha: null,
      tithiNumber: null,
      location: 'Fictional Courtyard Hall',
      myRsvp: 'GOING',
      eventType: EventType.BRATABANDHA,
      lifecycleState: 'ACTIVE',
    });

    // Organizer (Anil) also sees the card
    const anilMsgs = (
      await request(app.getHttpServer())
        .get(`/chat/conversations/${groupId}/messages`)
        .set('Authorization', auth(anil))
        .expect(200)
    ).body;
    const anilMsg = anilMsgs.find((m: { id: string }) => m.id === sent.body.id);
    expect(anilMsg.eventCard).toMatchObject({
      eventId: privateEventId,
      available: true,
      title: 'Fictional Secret Bratabandha',
      location: 'Fictional Courtyard Hall',
      myRsvp: null,
    });

    // Unauthorized chat member (Bikash) gets neutral { eventId, available: false } and NO event fields
    const bikashRes = await request(app.getHttpServer())
      .get(`/chat/conversations/${groupId}/messages`)
      .set('Authorization', auth(bikash))
      .expect(200);
    const bikashMsg = bikashRes.body.find((m: { id: string }) => m.id === sent.body.id);
    expect(bikashMsg).toBeDefined();
    expect(bikashMsg.content).toBe('Please check the ceremony schedule');
    expect(bikashMsg.eventCard).toEqual({
      eventId: privateEventId,
      available: false,
    });
    expect(Object.keys(bikashMsg.eventCard).sort()).toEqual(['available', 'eventId']);
    expect(JSON.stringify(bikashRes.body)).not.toContain('Fictional Secret Bratabandha');
    expect(JSON.stringify(bikashRes.body)).not.toContain('Fictional Courtyard Hall');
  });

  it('rejects a sender who cannot see the event with neutral 403 and same code for nonexistent event', async () => {
    const beforeCount = (await db.query('SELECT count(*)::int AS c FROM chat_messages WHERE conversation_id=$1', [groupId])).rows[0].c;

    const uninvitedRes = await request(app.getHttpServer())
      .post(`/chat/conversations/${groupId}/messages`)
      .set('Authorization', auth(bikash))
      .send({ content: 'Attempting restricted share', eventId: privateEventId, clientMessageId: randomUUID() })
      .expect(403);

    const nonexistentRes = await request(app.getHttpServer())
      .post(`/chat/conversations/${groupId}/messages`)
      .set('Authorization', auth(anil))
      .send({ content: 'Attempting missing share', eventId: randomUUID(), clientMessageId: randomUUID() })
      .expect(403);

    expect(uninvitedRes.body.errorCode).toBe(nonexistentRes.body.errorCode);
    expect(uninvitedRes.body.message).toBe(nonexistentRes.body.message);

    const afterCount = (await db.query('SELECT count(*)::int AS c FROM chat_messages WHERE conversation_id=$1', [groupId])).rows[0].c;
    expect(afterCount).toBe(beforeCount);
  });

  it('allows sharing an event card with omitted content without inventing event text', async () => {
    const sent = await request(app.getHttpServer())
      .post(`/chat/conversations/${groupId}/messages`)
      .set('Authorization', auth(anil))
      .send({ eventId: privateEventId, clientMessageId: randomUUID() })
      .expect(201);

    const bikashRes = await request(app.getHttpServer())
      .get(`/chat/conversations/${groupId}/messages`)
      .set('Authorization', auth(bikash))
      .expect(200);
    const bikashMsg = bikashRes.body.find((m: { id: string }) => m.id === sent.body.id);
    expect(bikashMsg.content).toBe('');
    expect(bikashMsg.eventCard).toEqual({ eventId: privateEventId, available: false });
  });

  it('pushes per-viewer rendered eventCard in WebSocket snapshots and keeps non-event message shape unchanged', async () => {
    const anilWs = openSocket(anil.token);
    const bikashWs = openSocket(bikash.token);
    try {
      await anilWs.join(groupId);
      await bikashWs.join(groupId);

      // Plain text message has no eventCard field
      const plainRes = await request(app.getHttpServer())
        .post(`/chat/conversations/${groupId}/messages`)
        .set('Authorization', auth(anil))
        .send({ content: 'Plain message without event', clientMessageId: randomUUID() })
        .expect(201);

      const anilPlainSnap = await anilWs.frame(
        'snapshot',
        f => Array.isArray(f.messages) && f.messages.some((m: { id: string }) => m.id === plainRes.body.id),
      );
      const plainMsg = (anilPlainSnap.messages as Array<Record<string, unknown>>).find(m => m.id === plainRes.body.id);
      expect(plainMsg).toBeDefined();
      expect('eventCard' in plainMsg!).toBe(false);

      // Event card message renders per viewer over WebSocket push
      const cardRes = await request(app.getHttpServer())
        .post(`/chat/conversations/${groupId}/messages`)
        .set('Authorization', auth(anil))
        .send({ content: 'Live card push', eventId: privateEventId, clientMessageId: randomUUID() })
        .expect(201);

      const [anilSnap, bikashSnap] = await Promise.all([
        anilWs.frame('snapshot', f => Array.isArray(f.messages) && f.messages.some((m: { id: string }) => m.id === cardRes.body.id)),
        bikashWs.frame('snapshot', f => Array.isArray(f.messages) && f.messages.some((m: { id: string }) => m.id === cardRes.body.id)),
      ]);

      const anilCardMsg = (anilSnap.messages as Array<{ id: string; eventCard?: Record<string, unknown> }>).find(m => m.id === cardRes.body.id);
      const bikashCardMsg = (bikashSnap.messages as Array<{ id: string; eventCard?: Record<string, unknown> }>).find(m => m.id === cardRes.body.id);

      expect(anilCardMsg?.eventCard).toMatchObject({ eventId: privateEventId, available: true, title: 'Fictional Secret Bratabandha' });
      expect(bikashCardMsg?.eventCard).toEqual({ eventId: privateEventId, available: false });
      expect(JSON.stringify(bikashSnap)).not.toContain('Fictional Secret Bratabandha');
      expect(JSON.stringify(bikashSnap)).not.toContain('Fictional Courtyard Hall');
    } finally {
      anilWs.ws.terminate();
      bikashWs.ws.terminate();
    }
  }, 25000);

  it('hides the card on the next read when the viewer invitation is removed', async () => {
    const beforeMsgs = (
      await request(app.getHttpServer())
        .get(`/chat/conversations/${groupId}/messages`)
        .set('Authorization', auth(hari))
        .expect(200)
    ).body;
    expect(beforeMsgs.find((m: { eventCard?: { eventId: string } }) => m.eventCard?.eventId === privateEventId).eventCard.available).toBe(true);

    // Revoke Hari's invitation
    await db.query('UPDATE event_invitations SET revoked_at=NOW() WHERE event_id=$1 AND invited_user_id=$2', [privateEventId, hari.id]);

    const afterRes = await request(app.getHttpServer())
      .get(`/chat/conversations/${groupId}/messages`)
      .set('Authorization', auth(hari))
      .expect(200);
    const cardMsgs = afterRes.body.filter((m: { eventCard?: { eventId: string } }) => m.eventCard?.eventId === privateEventId);
    expect(cardMsgs.length).toBeGreaterThan(0);
    for (const msg of cardMsgs) {
      expect(msg.eventCard).toEqual({ eventId: privateEventId, available: false });
    }
    expect(JSON.stringify(afterRes.body)).not.toContain('Fictional Secret Bratabandha');
    expect(JSON.stringify(afterRes.body)).not.toContain('Fictional Courtyard Hall');
  });

  it('omits eventCard on soft-deleted messages and preserves BS-only event dates without inventing AD startsAt', async () => {
    const bsEvent = await calendar.createEvent(anil.id, {
      title: 'Fictional BS Ceremony',
      eventType: EventType.KUL_PUJA,
      audienceScope: EventAudienceScope.PRIVATE,
      solarDate: '2083-01-18',
      invitedUserIds: [hari.id],
    });

    const bsMsgRes = await request(app.getHttpServer())
      .post(`/chat/conversations/${groupId}/messages`)
      .set('Authorization', auth(anil))
      .send({ content: 'BS event card', eventId: bsEvent.id, clientMessageId: randomUUID() })
      .expect(201);

    const hariMsgs = (
      await request(app.getHttpServer())
        .get(`/chat/conversations/${groupId}/messages`)
        .set('Authorization', auth(hari))
        .expect(200)
    ).body;
    const bsCard = hariMsgs.find((m: { id: string }) => m.id === bsMsgRes.body.id);
    expect(bsCard.eventCard).toMatchObject({
      eventId: bsEvent.id,
      available: true,
      title: 'Fictional BS Ceremony',
      startsAt: null,
      solarDate: '2083-01-18',
      isAllDay: true,
      myRsvp: 'INVITED',
    });

    // Soft-delete the message and verify eventCard is removed
    await request(app.getHttpServer())
      .delete(`/chat/conversations/${groupId}/messages/${bsMsgRes.body.id}`)
      .set('Authorization', auth(anil))
      .expect(200);

    const afterDelete = (
      await request(app.getHttpServer())
        .get(`/chat/conversations/${groupId}/messages`)
        .set('Authorization', auth(hari))
        .expect(200)
    ).body;
    const deletedMsg = afterDelete.find((m: { id: string }) => m.id === bsMsgRes.body.id);
    expect(deletedMsg).toMatchObject({ id: bsMsgRes.body.id, content: '', isDeleted: true });
    expect('eventCard' in deletedMsg).toBe(false);
  });
});
