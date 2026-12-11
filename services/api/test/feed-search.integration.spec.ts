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

describe('COM-02 / SRCH-02 feed paging and search', () => {
  let iso: DisposableDatabase, app: INestApplication, db: DatabaseService;
  let branchA: string, branchB: string, viewer: any, other: any, hostB: any;
  const auth = (u: any) => `Bearer ${u.token}`;
  const get = (url: string) => request(app.getHttpServer()).get(url).set('Authorization', auth(viewer));
  const post = async (author: any, b: string, title: string, content: string, category = 'DISCUSSION', status = 'PUBLISHED', deleted = false) =>
    (await db.query(`INSERT INTO community_posts(author_user_id,branch_id,title,content,category,status,deleted_at) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [author.id, b, title, content, category, status, deleted ? new Date() : null])).rows[0].id as string;

  beforeAll(async () => {
    iso = await createDisposableDatabase('feedsearch'); await assertDatabaseIsolation(iso.client, iso.dbName);
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication(); await app.init();
    db = module.get(DatabaseService); await assertDatabaseIsolation(db, iso.dbName);
    branchA = (await db.query("INSERT INTO branches(code,name_nepali,name_english) VALUES('FS_A','परीक्षण अ','Fictional A') RETURNING id")).rows[0].id;
    branchB = (await db.query("INSERT INTO branches(code,name_nepali,name_english) VALUES('FS_B','परीक्षण ब','Fictional B') RETURNING id")).rows[0].id;
    async function user(phone: string, role: Role, b: string) {
      const u = await module.get(UserRepository).findOrCreateByPhone(phone); await module.get(UserRepository).assignRole(u.id, role, b);
      const session = await module.get(SessionRepository).createSession({ userId: u.id, refreshTokenHash: randomUUID(), devicePlatform: 'WEB', ipAddress: '127.0.0.1', userAgent: 'feed-search', expiresAt: new Date(Date.now() + 3600000) });
      const token = module.get(JwtService).sign({ sub: u.id, sid: session.id, phoneNumber: phone, tokenType: 'access' }, { secret: getJwtSecret(), issuer: JWT_ISSUER, audience: JWT_AUDIENCE, algorithm: JWT_ALGORITHM });
      return { id: u.id, token };
    }
    viewer = await user('+9779847300001', Role.VERIFIED_MEMBER, branchA);
    other = await user('+9779847300002', Role.VERIFIED_MEMBER, branchA);
    hostB = await user('+9779847300003', Role.VERIFIED_MEMBER, branchB);
  });
  afterAll(async () => { if (app) await app.close(); if (iso) await iso.drop(); });

  it('cursor paging is stable when a post is inserted between pages', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push(await post(other, branchA, `Fictional page post ${i}`, 'Fictional page body'));
    const newestFirst = [...ids].reverse();
    const first = (await get('/community/posts?limit=2&category=DISCUSSION').expect(200)).body;
    expect(first.items.map((p: any) => p.id)).toEqual(newestFirst.slice(0, 2));
    expect(first.nextCursor).toEqual(expect.any(String));
    const late = await post(other, branchA, 'Fictional late arrival', 'Fictional page body');
    const second = (await get(`/community/posts?limit=2&category=DISCUSSION&cursor=${first.nextCursor}`).expect(200)).body;
    const third = (await get(`/community/posts?limit=2&category=DISCUSSION&cursor=${second.nextCursor}`).expect(200)).body;
    const seen = [...first.items, ...second.items, ...third.items].map((p: any) => p.id);
    expect(seen).toEqual(newestFirst);
    expect(seen).not.toContain(late);
    expect(third.nextCursor).toBeNull();
    // legacy shape unchanged without new params
    expect(Array.isArray((await get('/community/posts').expect(200)).body)).toBe(true);
  });

  it('filters by category and rejects an unknown one', async () => {
    const ritual = await post(other, branchA, 'Fictional ritual note', 'Fictional body', 'RITUAL');
    const res = (await get('/community/posts?category=RITUAL').expect(200)).body;
    expect(res.items.map((p: any) => p.id)).toEqual([ritual]);
    await get('/community/posts?category=NOPE').expect(400);
  });

  it('search finds visible posts only and treats wildcards literally', async () => {
    const visible = await post(other, branchA, 'Fictional harvest gathering', 'Zebra-quartz marker');
    await post(hostB, branchB, 'Fictional other branch', 'Zebra-quartz marker');
    await post(other, branchA, 'Fictional removed post', 'Zebra-quartz marker', 'DISCUSSION', 'PUBLISHED', true);
    await post(other, branchA, 'Fictional pending post', 'Zebra-quartz marker', 'DISCUSSION', 'PENDING');
    const found = (await get('/community/posts?q=ZEBRA-QUARTZ').expect(200)).body;
    expect(found.items.map((p: any) => p.id)).toEqual([visible]);
    const pct = await post(other, branchA, 'Fictional discount 50%_sale', 'Fictional body');
    await post(other, branchA, 'Fictional discount 505xsale', 'Fictional body');
    expect((await get('/community/posts?q=' + encodeURIComponent('50%_sale')).expect(200)).body.items.map((p: any) => p.id)).toEqual([pct]);
    expect((await get('/community/posts?q=%25%25').expect(200)).body.items).toEqual([]);
    await get('/community/posts?q=a').expect(400);
  });

  it('rejects invalid cursor and limit with codes', async () => {
    expect((await get('/community/posts?cursor=garbage').expect(400)).body.code).toBe('INVALID_CURSOR');
    expect((await get('/community/posts?limit=51').expect(400)).body.code).toBe('INVALID_LIMIT');
  });

  it('event search returns only events the viewer can see', async () => {
    const ev = async (host: any, title: string, scope: string, desc = 'Fictional event') =>
      (await db.query(`INSERT INTO calendar_events(host_user_id,title,description,event_type,audience_scope,is_public,starts_at,provenance)
        VALUES($1,$2,$3,'GENERAL_EVENT',$4,FALSE,'2030-06-15T03:15:00Z','{"source":"ORGANIZER_SUPPLIED_AD"}') RETURNING id`, [host.id, title, desc, scope])).rows[0].id as string;
    const open = await ev(hostB, 'Fictional Lantern Gathering', 'COMMUNITY');
    const byDesc = await ev(hostB, 'Fictional Tea Meet', 'COMMUNITY', 'Bring a lantern please');
    await ev(hostB, 'Fictional Private Lantern', 'PRIVATE');
    const res = (await get('/calendar/browse?q=LANTERN').expect(200)).body;
    expect(res.items.map((e: any) => e.id).sort()).toEqual([open, byDesc].sort());
    expect((await get('/calendar/browse?q=' + encodeURIComponent('%%')).expect(200)).body.items).toEqual([]);
    await get('/calendar/browse?q=x').expect(400);
  });
});
