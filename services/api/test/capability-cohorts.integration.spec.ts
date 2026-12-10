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
import { getJwtSecret, JWT_ALGORITHM, JWT_AUDIENCE, JWT_ISSUER } from '../src/modules/auth/auth.constants';
import { createDisposableDatabase, DisposableDatabase, assertDatabaseIsolation } from './helpers/disposable-db';

describe('Capability cohorts (R1-4, PostgreSQL/HTTP)', () => {
  const savedFlag = process.env.COMMUNITY_REELS_ENABLED;
  let iso: DisposableDatabase;
  let app: INestApplication;
  let db: DatabaseService;
  let admin: { id: string; token: string };
  let insider: { id: string; token: string };
  let outsider: { id: string; token: string };
  const auth = (u: { token: string }) => ({ Authorization: `Bearer ${u.token}` });
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    iso = await createDisposableDatabase('cap_cohorts');
    await assertDatabaseIsolation(iso.client, iso.dbName);
    process.env.DB_NAME = iso.dbName;
    process.env.COMMUNITY_REELS_ENABLED = 'true';
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    db = moduleRef.get(DatabaseService);
    const users = moduleRef.get(UserRepository);
    await assertDatabaseIsolation(db, iso.dbName);
    const branchId = (await db.query("INSERT INTO branches(code, name_nepali, name_english) VALUES ('CAP1', 'परीक्षण', 'Fictional Cohort Branch') RETURNING id")).rows[0].id;
    const make = async (phone: string, role: Role) => {
      const u = await users.findOrCreateByPhone(phone);
      await users.setPhoneVerified(u.id, true);
      await users.assignRole(u.id, role, role === Role.SUPER_ADMIN ? undefined : branchId);
      const session = await moduleRef.get(SessionRepository).createSession({
        userId: u.id, refreshTokenHash: randomUUID(), devicePlatform: 'WEB', ipAddress: '127.0.0.1', userAgent: 'cohort-fixture',
        expiresAt: new Date(Date.now() + 3600000),
      });
      const token = moduleRef.get(JwtService).sign({ sub: u.id, sid: session.id, tokenType: 'access' },
        { secret: getJwtSecret(), issuer: JWT_ISSUER, audience: JWT_AUDIENCE, algorithm: JWT_ALGORITHM });
      return { id: u.id, token };
    };
    admin = await make('+9779847777701', Role.SUPER_ADMIN);
    insider = await make('+9779847777702', Role.VERIFIED_MEMBER);
    outsider = await make('+9779847777703', Role.VERIFIED_MEMBER);
  }, 60000);

  afterAll(async () => {
    if (savedFlag === undefined) delete process.env.COMMUNITY_REELS_ENABLED; else process.env.COMMUNITY_REELS_ENABLED = savedFlag;
    if (app) await app.close();
    if (iso) await iso.drop();
  });

  it('is Super Admin only', async () => {
    await http().get('/admin/capability-cohorts').set(auth(insider)).expect(403);
    await http().post('/admin/capability-cohorts').set(auth(insider)).send({ key: 'pilot-a', description: 'Fictional' }).expect(403);
    await http().put('/admin/capability-cohorts/rollouts/communityReels').set(auth(insider)).send({ mode: 'GLOBAL' }).expect(403);
    await http().get('/admin/capability-cohorts').expect(401);
  });

  it('narrows Reels to cohort members, changes the ETag, honours the kill switch, and audits every change', async () => {
    const reels = async (u: { token: string }, inm?: string) => {
      const r = http().get('/capabilities').set(auth(u));
      return inm ? r.set('If-None-Match', inm) : r;
    };
    const base = await (await reels(insider)).body;
    expect(base.communityReels).toBe(true);

    await http().post('/admin/capability-cohorts').set(auth(admin)).send({ key: 'pilot-a', description: 'Fictional pilot cohort' }).expect(201);
    await http().post('/admin/capability-cohorts').set(auth(admin)).send({ key: 'pilot-a', description: 'dup' }).expect(409);
    await http().put('/admin/capability-cohorts/rollouts/chatCalls').set(auth(admin)).send({ mode: 'GLOBAL' }).expect(400);
    await http().put('/admin/capability-cohorts/rollouts/communityReels').set(auth(admin)).send({ mode: 'COHORTS', cohortKeys: ['missing'] }).expect(404);
    await http().put('/admin/capability-cohorts/pilot-a/members/' + insider.id).set(auth(admin)).expect(204);
    await http().put('/admin/capability-cohorts/rollouts/communityReels').set(auth(admin)).send({ mode: 'COHORTS', cohortKeys: ['pilot-a'] }).expect(200);

    const inRes = await reels(insider);
    const outRes = await reels(outsider);
    expect(inRes.body.communityReels).toBe(true);
    expect(outRes.body.communityReels).toBe(false);
    expect(JSON.stringify(outRes.body) + JSON.stringify(inRes.body)).not.toMatch(/pilot-a|cohort/i);
    expect(outRes.headers.etag).not.toBe(inRes.headers.etag);
    await reels(outsider, outRes.headers.etag).then(r => expect(r.status).toBe(304));
    // Server enforcement matches the advertisement.
    await http().get('/community/reels').set(auth(outsider)).expect(404);

    // Membership change flips the outsider's ETag and result.
    await http().put('/admin/capability-cohorts/pilot-a/members/' + outsider.id).set(auth(admin)).expect(204);
    const flipped = await reels(outsider, outRes.headers.etag);
    expect(flipped.status).toBe(200);
    expect(flipped.body.communityReels).toBe(true);
    expect(flipped.headers.etag).toBe(inRes.headers.etag);
    await http().delete('/admin/capability-cohorts/pilot-a/members/' + outsider.id).set(auth(admin)).expect(204);
    expect((await reels(outsider)).body.communityReels).toBe(false);

    // Kill switch wins over membership.
    process.env.COMMUNITY_REELS_ENABLED = 'false';
    expect((await reels(insider)).body.communityReels).toBe(false);
    process.env.COMMUNITY_REELS_ENABLED = 'true';

    const listed = await http().get('/admin/capability-cohorts').set(auth(admin)).expect(200);
    expect(listed.body.cohorts[0]).toMatchObject({ key: 'pilot-a', memberCount: 1 });
    expect(listed.body.rollouts).toEqual([{ capability: 'communityReels', mode: 'COHORTS', cohortKeys: ['pilot-a'] }]);

    // Back to GLOBAL restores everyone; deleting the cohort cascades.
    await http().put('/admin/capability-cohorts/rollouts/communityReels').set(auth(admin)).send({ mode: 'GLOBAL' }).expect(200);
    expect((await reels(outsider)).body.communityReels).toBe(true);
    await http().delete('/admin/capability-cohorts/pilot-a').set(auth(admin)).expect(204);

    const audits = (await db.query(`SELECT action, actor_id, new_value, old_value FROM audit_outbox WHERE action LIKE 'CAP\\_%' ORDER BY created_at, id`)).rows;
    const actions = audits.map((a: any) => a.action);
    expect(actions).toEqual(expect.arrayContaining(['CAP_COHORT_CREATED', 'CAP_COHORT_MEMBER_ADD', 'CAP_COHORT_MEMBER_DEL', 'CAP_ROLLOUT_SET', 'CAP_COHORT_DELETED']));
    expect(actions.filter((a: string) => a === 'CAP_ROLLOUT_SET')).toHaveLength(2);
    expect(audits.every((a: any) => a.actor_id === admin.id)).toBe(true);
    expect(JSON.stringify(audits)).not.toMatch(/\+977/);
  });
});
