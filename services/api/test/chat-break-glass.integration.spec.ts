import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as request from 'supertest';
import { randomUUID } from 'crypto';
import { Role } from '@kashyap/contracts';
import { AppModule } from '../src/app.module';
import { DatabaseService } from '../src/database/database.service';
import { UserRepository } from '../src/database/repositories/user.repository';
import { SessionRepository } from '../src/database/repositories/session.repository';
import { APP_CONFIG, AppConfig, loadAppConfig } from '../src/platform/config/app-config';
import { getJwtSecret, JWT_ALGORITHM, JWT_AUDIENCE, JWT_ISSUER } from '../src/modules/auth/auth.constants';
import { createDisposableDatabase, DisposableDatabase, assertDatabaseIsolation } from './helpers/disposable-db';

// MSG-08 break-glass: dual-approved, audited, time-boxed reading. Fictional data only.
describe('Chat break-glass (real PostgreSQL/HTTP)', () => {
  interface Fx { id: string; token: string }
  let iso: DisposableDatabase, app: INestApplication, db: DatabaseService, config: AppConfig;
  let central: Fx, centralOther: Fx, superA: Fx, superB: Fx, member: Fx;
  let conversationId: string;
  const base = '/admin/chat/break-glass';
  const auth = (u: Fx) => ({ Authorization: `Bearer ${u.token}` });
  const http = () => request(app.getHttpServer());
  const reason = 'Fictional safety review of a reported thread';
  const create = (u: Fx, extra: object = {}) => http().post(base).set(auth(u)).send({ conversationId, reasonCode: 'SAFETY_EMERGENCY', reason, ...extra });
  const audits = async (action: string) => (await db.query('SELECT * FROM audit_outbox WHERE action=$1 ORDER BY created_at', [action])).rows;

  beforeAll(async () => {
    iso = await createDisposableDatabase('chat_break_glass');
    await assertDatabaseIsolation(iso.client, iso.dbName);
    config = { ...loadAppConfig({ NODE_ENV: 'test' } as NodeJS.ProcessEnv), chatBreakGlass: { enabled: false } };
    const module = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(APP_CONFIG).useValue(config).compile();
    app = module.createNestApplication();
    await app.init();
    db = module.get(DatabaseService);
    await assertDatabaseIsolation(db, iso.dbName);
    const users = module.get(UserRepository);
    const fixture = async (phone: string, role: Role): Promise<Fx> => {
      const u = await users.findOrCreateByPhone(phone);
      await users.setPhoneVerified(u.id, true);
      await users.assignRole(u.id, role, null);
      const session = await module.get(SessionRepository).createSession({ userId: u.id, refreshTokenHash: randomUUID(), devicePlatform: 'WEB', ipAddress: '127.0.0.1', userAgent: 'break-glass', expiresAt: new Date(Date.now() + 3600000) });
      const token = module.get(JwtService).sign({ sub: u.id, sid: session.id, tokenType: 'access' }, { secret: getJwtSecret(), issuer: JWT_ISSUER, audience: JWT_AUDIENCE, algorithm: JWT_ALGORITHM });
      return { id: u.id, token };
    };
    central = await fixture('+9779847557701', Role.CENTRAL_ADMIN);
    centralOther = await fixture('+9779847557706', Role.CENTRAL_ADMIN);
    superA = await fixture('+9779847557702', Role.SUPER_ADMIN);
    superB = await fixture('+9779847557703', Role.SUPER_ADMIN);
    member = await fixture('+9779847557704', Role.VERIFIED_MEMBER);
    const talker = await fixture('+9779847557705', Role.VERIFIED_MEMBER);
    conversationId = (await db.query("INSERT INTO chat_conversations(is_group,title,conversation_type) VALUES(true,'Fictional group','CUSTOM_GROUP') RETURNING id")).rows[0].id;
    await db.query('INSERT INTO chat_participants(conversation_id,user_id) VALUES($1,$2)', [conversationId, talker.id]);
    for (let i = 1; i <= 5; i++) await db.query('INSERT INTO chat_messages(conversation_id,sender_id,message_text) VALUES($1,$2,$3)', [conversationId, talker.id, `Fictional line ${i}`]);
  }, 90000);
  afterAll(async () => { if (app) await app.close(); if (iso) await iso.drop(); });

  it('is absent (404) for everyone while CHAT_BREAK_GLASS_ENABLED is off (default)', async () => {
    expect(loadAppConfig({ NODE_ENV: 'test' } as NodeJS.ProcessEnv).chatBreakGlass.enabled).toBe(false);
    await http().get(base).expect(404);
    await create(superA).expect(404);
    await http().get(`${base}/${randomUUID()}/messages`).set(auth(superA)).expect(404);
    expect((await db.query('SELECT count(*)::int AS n FROM chat_break_glass_requests')).rows[0].n).toBe(0);
    config.chatBreakGlass = { enabled: true };
  });

  it('refuses non-admins and unauthenticated callers', async () => {
    await http().get(base).expect(401);
    await create(member).expect(403);
    await http().get(base).set(auth(member)).expect(403);
  });

  it('validates the request and never echoes the reason', async () => {
    await create(central, { reasonCode: 'CURIOSITY' }).expect(400);
    await create(central, { reason: 'short' }).expect(400);
    await create(central, { reason: 'x'.repeat(1001) }).expect(400);
    await create(central, { messageReportId: randomUUID() }).expect(400);
    await create(central, { extra: 1 }).expect(400);
  });

  it('enforces dual control, the read gates, scope, audit, expiry and close', async () => {
    const made = await create(central).expect(201);
    const id = made.body.id as string;
    expect(made.body).toMatchObject({ status: 'requested', requestedBy: central.id, fromSequence: expect.any(Number) });
    expect(JSON.stringify(made.body)).not.toContain(reason);

    await http().get(`${base}/${id}/messages`).set(auth(central)).expect(403); // not approved yet
    await http().post(`${base}/${id}/approve`).set(auth(central)).expect(403); // central admin cannot approve at all
    const requesterSuper = await create(superA).expect(201);
    await http().post(`${base}/${requesterSuper.body.id}/approve`).set(auth(superA)).expect(403); // not own request
    await http().post(`${base}/${id}/approve`).set(auth(member)).expect(403);

    const approved = await http().post(`${base}/${id}/approve`).set(auth(superB)).expect(200);
    expect(approved.body).toMatchObject({ status: 'approved', approvedBy: superB.id });
    const window = new Date(approved.body.expiresAt).getTime() - new Date(approved.body.approvedAt).getTime();
    expect(window).toBe(24 * 3_600_000);
    await http().post(`${base}/${id}/approve`).set(auth(superB)).expect(409); // already decided
    await http().get(`${base}/${id}/messages`).set(auth(superA)).expect(403); // neither requester nor approver

    // Narrow the scope to messages 2..4 and soft-delete message 3: only 2 and 4 come back.
    const seqs = (await db.query('SELECT id,sequence::int AS s FROM chat_messages WHERE conversation_id=$1 ORDER BY sequence', [conversationId])).rows;
    await db.query('UPDATE chat_break_glass_requests SET from_sequence=$2,to_sequence=$3 WHERE id=$1', [id, seqs[1].s, seqs[3].s]);
    await db.query('UPDATE chat_messages SET deleted_at=now() WHERE id=$1', [seqs[2].id]);
    const read = await http().get(`${base}/${id}/messages`).set(auth(central)).expect(200);
    expect(read.body.items.map((m: { sequence: number }) => m.sequence)).toEqual([seqs[1].s, seqs[3].s]);
    expect(read.body.items[0].content).toBe('Fictional line 2');
    const byApprover = await http().get(`${base}/${id}/messages`).set(auth(superB)).expect(200);
    expect(byApprover.body.items).toHaveLength(2);

    const reads = await audits('CHAT_BREAK_GLASS_READ');
    expect(reads).toHaveLength(2);
    expect(reads[0].new_value).toMatchObject({ requestId: id, conversationId, count: 2 });
    for (const a of [...reads, ...(await audits('CHAT_BREAK_GLASS_REQUESTED')), ...(await audits('CHAT_BREAK_GLASS_APPROVED'))]) {
      expect(JSON.stringify(a)).not.toContain('Fictional line');
      expect(JSON.stringify(a)).not.toContain(reason);
    }
    expect((await audits('CHAT_BREAK_GLASS_APPROVED')).length).toBeGreaterThanOrEqual(1);

    // Detail with reason: approver (Super Admin) and requester see it; a different Central Admin does not.
    const detail = await http().get(`${base}/${id}`).set(auth(superB)).expect(200);
    expect(detail.body).toMatchObject({ id, reason, status: 'approved' });
    await http().get(`${base}/${id}`).set(auth(central)).expect(200);
    await http().get(`${base}/${id}`).set(auth(centralOther)).expect(403);
    await http().get(`${base}/${id}`).set(auth(member)).expect(403);
    expect(JSON.stringify((await http().get(base).set(auth(superB)).expect(200)).body)).not.toContain(reason);

    // Expiry
    await db.query("UPDATE chat_break_glass_requests SET expires_at=now()-interval '1 minute' WHERE id=$1", [id]);
    await http().get(`${base}/${id}/messages`).set(auth(central)).expect(403);
    const listed = await http().get(`${base}?status=expired`).set(auth(superA)).expect(200);
    expect(listed.body.items.map((i: { id: string }) => i.id)).toContain(id);
    expect(JSON.stringify(listed.body)).not.toContain(reason);

    // Close
    const second = await create(central).expect(201);
    await http().post(`${base}/${second.body.id}/approve`).set(auth(superB)).expect(200);
    await http().post(`${base}/${second.body.id}/close`).set(auth(superA)).expect(403);
    await http().post(`${base}/${second.body.id}/close`).set(auth(central)).expect(200);
    await http().get(`${base}/${second.body.id}/messages`).set(auth(central)).expect(403);
    await http().post(`${base}/${second.body.id}/close`).set(auth(central)).expect(409);
    expect((await audits('CHAT_BREAK_GLASS_CLOSED'))).toHaveLength(1);

    // Deny path: a different super admin, never the requester.
    const third = await create(central).expect(201);
    await http().post(`${base}/${third.body.id}/deny`).set(auth(central)).expect(403);
    await http().post(`${base}/${third.body.id}/deny`).set(auth(superA)).expect(200);
    await http().post(`${base}/${third.body.id}/approve`).set(auth(superB)).expect(409);
  });

  it('scopes a report-linked request to the messages around the reported one', async () => {
    const conv = (await db.query("INSERT INTO chat_conversations(is_group,title,conversation_type) VALUES(true,'Fictional long thread','CUSTOM_GROUP') RETURNING id")).rows[0].id as string;
    await db.query('INSERT INTO chat_participants(conversation_id,user_id) VALUES($1,$2)', [conv, member.id]);
    await db.query("INSERT INTO chat_messages(conversation_id,sender_id,message_text) SELECT $1,$2,'Fictional line '||g FROM generate_series(1,300) g", [conv, member.id]);
    const seqs = (await db.query('SELECT id, sequence::int AS s FROM chat_messages WHERE conversation_id=$1 ORDER BY sequence', [conv])).rows as Array<{ id: string; s: number }>;
    const target = seqs[149];
    const reportId = (await db.query("INSERT INTO chat_message_reports(message_id,reporter_id,reason) VALUES($1,$2,'Fictional report') RETURNING id", [target.id, member.id])).rows[0].id as string;
    const made = await http().post(base).set(auth(central)).send({ conversationId: conv, reasonCode: 'REPORTED_ABUSE', reason, messageReportId: reportId }).expect(201);
    expect(made.body).toMatchObject({ messageReportId: reportId, fromSequence: seqs[49].s, toSequence: seqs[249].s });
    // Without a report the scope is the latest 200 messages.
    const latest = await http().post(base).set(auth(central)).send({ conversationId: conv, reasonCode: 'LEGAL_REQUEST', reason }).expect(201);
    expect(latest.body).toMatchObject({ fromSequence: seqs[100].s, toSequence: seqs[299].s });
  });

  it('an admin who is in the conversation cannot request access to it', async () => {
    await db.query('INSERT INTO chat_participants(conversation_id,user_id) VALUES($1,$2)', [conversationId, superA.id]);
    await create(superA).expect(403);
    await db.query('DELETE FROM chat_participants WHERE conversation_id=$1 AND user_id=$2', [conversationId, superA.id]);
  });
});
