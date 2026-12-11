import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as request from 'supertest';
import { randomUUID } from 'crypto';
import { AppModule } from '../src/app.module';
import { DatabaseService } from '../src/database/database.service';
import { UserRepository } from '../src/database/repositories/user.repository';
import { SessionRepository } from '../src/database/repositories/session.repository';
import { Role } from '@kashyap/contracts';
import { getJwtSecret, JWT_ISSUER, JWT_AUDIENCE, JWT_ALGORITHM } from '../src/modules/auth/auth.constants';
import { createDisposableDatabase, DisposableDatabase, assertDatabaseIsolation } from './helpers/disposable-db';

describe('COM-03 community reactions (D-09 config)', () => {
  let iso: DisposableDatabase, app: INestApplication, db: DatabaseService;
  let author: any, reader: any, moderator: any, outsider: any, postId: string;
  const token = (u: any) => `Bearer ${u.token}`;
  const saved = { type: process.env.COMMUNITY_REACTION_TYPE, pub: process.env.COMMUNITY_REACTION_COUNTS_PUBLIC };
  const put = (u: any, liked: boolean) => request(app.getHttpServer()).put(`/community/posts/${postId}/like`).set('Authorization', token(u)).send({ liked });
  const get = (u: any) => request(app.getHttpServer()).get(`/community/posts/${postId}/reactions`).set('Authorization', token(u));

  beforeAll(async () => {
    iso = await createDisposableDatabase('comreact'); await assertDatabaseIsolation(iso.client, iso.dbName);
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication(); await app.init();
    db = module.get(DatabaseService); await assertDatabaseIsolation(db, iso.dbName);
    const a = (await db.query("INSERT INTO branches(code,name_nepali,name_english) VALUES('REA_A','परीक्षण अ','Fictional A') RETURNING id")).rows[0].id;
    const b = (await db.query("INSERT INTO branches(code,name_nepali,name_english) VALUES('REA_B','परीक्षण ब','Fictional B') RETURNING id")).rows[0].id;
    async function user(phone: string, role: Role, br: string) {
      const u = await module.get(UserRepository).findOrCreateByPhone(phone); await module.get(UserRepository).assignRole(u.id, role, br);
      const s = await module.get(SessionRepository).createSession({ userId: u.id, refreshTokenHash: randomUUID(), devicePlatform: 'WEB', ipAddress: '127.0.0.1', userAgent: 'react-test', expiresAt: new Date(Date.now() + 3600000) });
      const jwt = module.get(JwtService).sign({ sub: u.id, sid: s.id, phoneNumber: phone, tokenType: 'access' }, { secret: getJwtSecret(), issuer: JWT_ISSUER, audience: JWT_AUDIENCE, algorithm: JWT_ALGORITHM });
      return { id: u.id, token: jwt };
    }
    author = await user('+9779847300001', Role.VERIFIED_MEMBER, a); reader = await user('+9779847300002', Role.VERIFIED_MEMBER, a);
    moderator = await user('+9779847300003', Role.BRANCH_ADMIN, a); outsider = await user('+9779847300004', Role.VERIFIED_MEMBER, b);
    const created = (await request(app.getHttpServer()).post('/community/posts').set('Authorization', token(author))
      .send({ title: 'Fictional reaction post', content: 'Fictional content', category: 'DISCUSSION', branchId: a }).expect(201)).body;
    await request(app.getHttpServer()).post(`/community/posts/${created.id}/moderate`).set('Authorization', token(moderator))
      .send({ decision: 'PUBLISHED', version: created.version, notes: 'Fictional approval' }).expect(201);
    postId = created.id;
  });
  afterEach(() => {
    for (const [k, v] of [['COMMUNITY_REACTION_TYPE', saved.type], ['COMMUNITY_REACTION_COUNTS_PUBLIC', saved.pub]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });
  afterAll(async () => { if (app) await app.close(); if (iso) await iso.drop(); });

  it('default mode stores LIKE and hides counts from non-authors', async () => {
    delete process.env.COMMUNITY_REACTION_TYPE; delete process.env.COMMUNITY_REACTION_COUNTS_PUBLIC;
    expect((await put(reader, true).expect(200)).body).toMatchObject({ likesCount: 1, isLiked: true, reactionType: 'like' });
    expect((await db.query('SELECT reaction_type FROM community_reactions WHERE post_id=$1', [postId])).rows[0].reaction_type).toBe('LIKE');
    expect((await get(reader).expect(200)).body).toEqual({ type: 'like', reactedByMe: true });
    expect((await get(author).expect(200)).body).toEqual({ type: 'like', reactedByMe: false, count: 1 });
    expect((await get(moderator).expect(200)).body.count).toBe(1);
    await put(reader, false).expect(200);
    expect((await get(author).expect(200)).body.count).toBe(0);
  });

  it('namaste mode toggles on and off idempotently and stores NAMASTE', async () => {
    process.env.COMMUNITY_REACTION_TYPE = 'namaste';
    await put(reader, true).expect(200); await put(reader, true).expect(200);
    expect((await db.query('SELECT reaction_type FROM community_reactions WHERE post_id=$1', [postId])).rows.map(r => r.reaction_type)).toEqual(['NAMASTE']);
    expect((await get(reader).expect(200)).body).toEqual({ type: 'namaste', reactedByMe: true });
    await put(reader, false).expect(200); await put(reader, false).expect(200);
    expect((await get(reader).expect(200)).body.reactedByMe).toBe(false);
    expect((await db.query('SELECT 1 FROM community_reactions WHERE post_id=$1', [postId])).rows).toHaveLength(0);
  });

  it('counts are shown to everyone when COMMUNITY_REACTION_COUNTS_PUBLIC=true', async () => {
    process.env.COMMUNITY_REACTION_COUNTS_PUBLIC = 'true';
    await put(reader, true).expect(200);
    expect((await get(reader).expect(200)).body).toMatchObject({ reactedByMe: true, count: 1 });
    await put(reader, false).expect(200);
  });

  it('a viewer who cannot see the post is refused as existing visibility rules do', async () => {
    await get(outsider).expect(403);
    await request(app.getHttpServer()).get(`/community/posts/${postId}/reactions`).expect(401);
    await request(app.getHttpServer()).get(`/community/posts/${randomUUID()}/reactions`).set('Authorization', token(reader)).expect(404);
  });

  it('capabilities report the active type and counts flag', async () => {
    process.env.COMMUNITY_REACTION_TYPE = 'namaste';
    const body = (await request(app.getHttpServer()).get('/capabilities').set('Authorization', token(reader)).expect(200)).body;
    expect(body).toMatchObject({ communityReactionType: 'namaste', communityReactionCountsPublic: false });
  });
});
