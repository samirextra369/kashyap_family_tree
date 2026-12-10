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
import { getJwtSecret, JWT_ALGORITHM, JWT_AUDIENCE, JWT_ISSUER } from '../src/modules/auth/auth.constants';
import { createDisposableDatabase, DisposableDatabase, assertDatabaseIsolation } from './helpers/disposable-db';

// R1-1: self-service export contains only the requester's own data (doc 19 §3).
describe('Self-service account data export (PostgreSQL/HTTP)', () => {
  let iso: DisposableDatabase, app: INestApplication, db: DatabaseService;
  let sita: { id: string; token: string; personId: string };
  let gopal: { id: string; token: string; personId: string };
  let branch: string;
  const bearer = (u: { token: string }) => ({ Authorization: `Bearer ${u.token}` });

  beforeAll(async () => {
    iso = await createDisposableDatabase('data_export'); await assertDatabaseIsolation(iso.client, iso.dbName);
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication(); await app.init();
    db = module.get(DatabaseService); await assertDatabaseIsolation(db, iso.dbName);
    const users = module.get(UserRepository);
    branch = (await db.query("INSERT INTO branches(code,name_nepali,name_english) VALUES('EXP1','परीक्षण','Fictional export') RETURNING id")).rows[0].id;
    const fixture = async (phone: string, first: string) => {
      const u = await users.findOrCreateByPhone(phone); await users.setPhoneVerified(u.id, true);
      await users.assignRole(u.id, Role.VERIFIED_MEMBER, branch);
      const person = (await db.query(
        "INSERT INTO persons(branch_id,generation,birth_year_bs,is_claimed,claimed_user_id,occupation) VALUES($1,1,2040,true,$2,'Fictional teacher') RETURNING id",
        [branch, u.id])).rows[0];
      await db.query('UPDATE user_accounts SET person_id=$2 WHERE id=$1', [u.id, person.id]);
      await db.query("INSERT INTO person_names(person_id,language,first_name,last_name,full_name,is_primary) VALUES($1,'en',$2,'Fictional',$3,true)", [person.id, first, `${first} Fictional`]);
      const session = await module.get(SessionRepository).createSession({ userId: u.id, refreshTokenHash: randomUUID(), devicePlatform: 'WEB', ipAddress: '127.0.0.1', userAgent: 'export-fixture', expiresAt: new Date(Date.now() + 3600_000) });
      const token = module.get(JwtService).sign({ sub: u.id, sid: session.id, tokenType: 'access' }, { secret: getJwtSecret(), issuer: JWT_ISSUER, audience: JWT_AUDIENCE, algorithm: JWT_ALGORITHM });
      return { id: u.id, token, personId: person.id };
    };
    sita = await fixture('+9779847666601', 'Sita');
    gopal = await fixture('+9779847666602', 'Gopal');

    const conv = (await db.query('INSERT INTO chat_conversations(is_group,created_by) VALUES(false,$1) RETURNING id', [gopal.id])).rows[0].id;
    await db.query("INSERT INTO chat_messages(conversation_id,sender_id,message_text) VALUES($1,$2,'Fictional note from Sita'),($1,$3,'Fictional reply from Gopal')", [conv, sita.id, gopal.id]);
    await db.query("INSERT INTO chat_messages(conversation_id,sender_id,message_text,deleted_at) VALUES($1,$2,'Fictional deleted note',now())", [conv, sita.id]);
    await db.query("INSERT INTO community_posts(author_user_id,content,title,status) VALUES($1,'Fictional post by Sita','Fictional title','PUBLISHED'),($2,'Fictional post by Gopal','Other title','PUBLISHED')", [sita.id, gopal.id]);
    await db.query("INSERT INTO profile_claims(target_person_id,claimant_user_id,status,relationship_description,statement_of_truth,review_notes,reviewed_by) VALUES($1,$2,'APPROVED','Fictional self claim',true,'Fictional reviewer note',$3)", [sita.personId, sita.id, gopal.id]);
  }, 90000);
  afterAll(async () => { if (app) await app.close(); if (iso) await iso.drop(); });

  it('requires sign-in', async () => {
    await request(app.getHttpServer()).get('/me/export').expect(401);
  });

  it('returns only the requester\'s own data, never another member\'s identity or messages', async () => {
    const res = await request(app.getHttpServer()).get('/me/export').set(bearer(sita)).expect(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.headers['content-disposition']).toContain('attachment');
    const body = res.body;
    expect(body.format).toBe('kashyap-account-export');
    expect(body.account.id).toBe(sita.id);
    expect(body.person.id).toBe(sita.personId);
    expect(body.person.occupation).toBe('Fictional teacher');
    expect(body.personNames.map((n: { fullName: string }) => n.fullName)).toEqual(['Sita Fictional']);
    expect(body.messages.map((m: { text: string }) => m.text)).toEqual(['Fictional note from Sita']);
    expect(body.communityPosts.map((p: { content: string }) => p.content)).toEqual(['Fictional post by Sita']);
    expect(body.claims).toHaveLength(1);
    expect(body.claims[0]).not.toHaveProperty('reviewNotes');
    const text = JSON.stringify(body);
    for (const leak of [gopal.id, gopal.personId, 'Gopal', 'Fictional reviewer note', 'Fictional deleted note', 'refresh', 'storage'])
      expect(text).not.toContain(leak);
  });

  it('rate-limits repeated exports and audits counts only', async () => {
    await request(app.getHttpServer()).get('/me/export').set(bearer(sita)).expect(429);
    const audit = (await db.query("SELECT new_value FROM audit_outbox WHERE action='ACCOUNT_DATA_EXPORTED' AND entity_id=$1", [sita.id])).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0].new_value.counts).toMatchObject({ messages: 1, communityPosts: 1, claims: 1 });
    expect(JSON.stringify(audit[0].new_value)).not.toContain('Fictional');
    // A different member is not affected by Sita's limit.
    await request(app.getHttpServer()).get('/me/export').set(bearer(gopal)).expect(200);
  });
});
