import { Test } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as request from 'supertest';
import { randomUUID } from 'crypto';
import { Role } from '@kashyap/contracts';
import { AppModule } from '../src/app.module';
import { DatabaseService } from '../src/database/database.service';
import { UserRepository } from '../src/database/repositories/user.repository';
import { SessionRepository } from '../src/database/repositories/session.repository';
import { getJwtSecret, JWT_ALGORITHM, JWT_AUDIENCE, JWT_ISSUER } from '../src/modules/auth/auth.constants';
import { createDisposableDatabase, DisposableDatabase, assertDatabaseIsolation } from './helpers/disposable-db';

describe('NTF-09 push delivery receipts (real PostgreSQL & HTTP)', () => {
  let iso: DisposableDatabase;
  let app: INestApplication;
  let db: DatabaseService;
  let admin: { id: string; token: string };
  let alice: { id: string; token: string };
  let bob: { id: string; token: string };
  const auth = (u: { token: string }) => ({ Authorization: `Bearer ${u.token}` });

  async function dispatch(userId: string, eventType: string, minutesAgo: number, platform: 'ANDROID' | 'IOS') {
    const id = (await db.query(
      `INSERT INTO notification_dispatches(recipient_user_id, channel, event_type, payload, delivery_status, created_at, dispatched_at)
       VALUES($1,'PUSH',$2,'{}','SENT',CURRENT_TIMESTAMP - make_interval(mins=>$3),CURRENT_TIMESTAMP - make_interval(mins=>$3)) RETURNING id`,
      [userId, eventType, minutesAgo])).rows[0].id;
    const reg = (await db.query(
      `INSERT INTO push_token_registrations(user_id, session_family_id, platform, token_hash, token_envelope, generation, expires_at)
       VALUES($1,$2,$3,$4,'fictional-envelope',$5,CURRENT_TIMESTAMP + INTERVAL '30 days') RETURNING id`,
      [userId, randomUUID(), platform, randomUUID().replace(/-/g, '').repeat(2), randomUUID()])).rows[0].id;
    const attempt = (await db.query(
      `INSERT INTO push_delivery_attempts(dispatch_id, registration_id, token_generation) VALUES($1,$2,$3) RETURNING id`,
      [id, reg, randomUUID()])).rows[0].id;
    await db.query(`UPDATE push_delivery_attempts SET status='SENDING', claim_id=$2, lease_expires_at=CURRENT_TIMESTAMP+INTERVAL '2 minutes' WHERE id=$1`, [attempt, randomUUID()]);
    await db.query(`UPDATE push_delivery_attempts SET status='ACCEPTED', receipt_hash=$2, completed_at=CURRENT_TIMESTAMP WHERE id=$1`, [attempt, 'b'.repeat(64)]);
    return id as string;
  }

  beforeAll(async () => {
    iso = await createDisposableDatabase('pushreceipts');
    await assertDatabaseIsolation(iso.client, iso.dbName);
    process.env.DB_NAME = iso.dbName;
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    await app.init();
    db = moduleRef.get(DatabaseService);
    const users = moduleRef.get(UserRepository), sessions = moduleRef.get(SessionRepository), jwt = moduleRef.get(JwtService);
    const branch = (await db.query("INSERT INTO branches(code,name_nepali,name_english) VALUES('PRC1','परीक्षण','Fictional Receipts') RETURNING id")).rows[0].id;
    const sign = async (phone: string, role: Role) => {
      const u = await users.findOrCreateByPhone(phone);
      await users.setPhoneVerified(u.id, true);
      await users.assignRole(u.id, role, role === Role.SUPER_ADMIN ? undefined : branch);
      const s = await sessions.createSession({ userId: u.id, refreshTokenHash: randomUUID(), devicePlatform: 'WEB', ipAddress: '127.0.0.1', userAgent: 'receipts-fixture', expiresAt: new Date(Date.now() + 3600000) });
      return { id: u.id, token: jwt.sign({ sub: u.id, sid: s.id, phoneNumber: phone, tokenType: 'access' }, { secret: getJwtSecret(), issuer: JWT_ISSUER, audience: JWT_AUDIENCE, algorithm: JWT_ALGORITHM }) };
    };
    admin = await sign('+9779848100001', Role.SUPER_ADMIN);
    alice = await sign('+9779848100002', Role.VERIFIED_MEMBER);
    bob = await sign('+9779848100003', Role.VERIFIED_MEMBER);
  });

  afterAll(async () => {
    if (app) await app.close();
    if (iso) await iso.drop();
  });

  it('accepts a receipt from the addressee, is idempotent, and records the open state', async () => {
    const id = await dispatch(alice.id, 'CALENDAR_EVENT_REMINDER_DUE', 2, 'ANDROID');
    const first = await request(app.getHttpServer()).post(`/notifications/${id}/received`).set(auth(alice)).send({ appState: 'background' });
    expect([200, 201]).toContain(first.status);
    const stamp = first.body.receivedAt;
    const second = await request(app.getHttpServer()).post(`/notifications/${id}/received`).set(auth(alice)).send({ appState: 'background' });
    expect([200, 201]).toContain(second.status);
    expect(second.body.receivedAt).toBe(stamp);
    const opened = await request(app.getHttpServer()).post(`/notifications/${id}/received`).set(auth(alice)).send({ appState: 'opened' });
    expect(opened.body.receivedAt).toBe(stamp);
    expect(opened.body.openedAt).toBeTruthy();
    const row = (await db.query('SELECT device_app_state, device_opened_at FROM notification_dispatches WHERE id=$1', [id])).rows[0];
    expect(row.device_app_state).toBe('opened');
    expect(row.device_opened_at).not.toBeNull();
  });

  it('rejects an invalid app state', async () => {
    const id = await dispatch(alice.id, 'CHAT_MESSAGE', 1, 'ANDROID');
    await request(app.getHttpServer()).post(`/notifications/${id}/received`).set(auth(alice)).send({ appState: 'x' }).expect(400);
  });

  it('returns a neutral 404 for another member and for an unknown id', async () => {
    const id = await dispatch(alice.id, 'CHAT_MESSAGE', 1, 'ANDROID');
    await request(app.getHttpServer()).post(`/notifications/${id}/received`).set(auth(bob)).send({}).expect(404);
    expect((await db.query('SELECT device_received_at FROM notification_dispatches WHERE id=$1', [id])).rows[0].device_received_at).toBeNull();
    await request(app.getHttpServer()).post(`/notifications/${randomUUID()}/received`).set(auth(alice)).send({}).expect(404);
  });

  it('serves the aggregate to Super Admin only, with counts and percentiles and no personal data', async () => {
    const id = await dispatch(bob.id, 'CALENDAR_EVENT_REMINDER_DUE', 3, 'IOS');
    await request(app.getHttpServer()).post(`/notifications/${id}/received`).set(auth(bob)).send({ appState: 'foreground' }).expect((r) => expect([200, 201]).toContain(r.status));
    await request(app.getHttpServer()).get('/notifications/receipts/summary').set(auth(alice)).expect(403);
    await request(app.getHttpServer()).get('/notifications/receipts/summary').expect(401);
    const res = await request(app.getHttpServer()).get('/notifications/receipts/summary').set(auth(admin)).expect(200);
    expect(res.body.totals.sent).toBeGreaterThanOrEqual(4);
    expect(res.body.totals.received).toBeGreaterThanOrEqual(2);
    // Fewer than 5 sends per kind/platform: no group may single out one member (small-cell suppression);
    // the counts remain in the totals.
    for (const g of res.body.groups as Array<{ sent: number }>) expect(g.sent).toBeGreaterThanOrEqual(5);
    expect(res.body.groups.find((g: { kind: string; platform: string }) => g.kind === 'reminder' && g.platform === 'ios')).toBeUndefined();
    const text = JSON.stringify(res.body);
    for (const secret of [alice.id, bob.id, id, '+97798481']) expect(text).not.toContain(secret);
    await request(app.getHttpServer()).get('/notifications/receipts/summary?from=2026-12-31&to=2026-01-01').set(auth(admin)).expect(400);
  });
});
