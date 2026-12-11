import { Test } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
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

// PRF-10 (R1): guardian-managed records for under-16 Persons. Fictional data only.
describe('Guardians of under-16 Persons (PostgreSQL/HTTP)', () => {
  let iso: DisposableDatabase, app: INestApplication, db: DatabaseService, branch: string;
  type Actor = { id: string; token: string; personId: string };
  let parent: Actor, other: Actor, admin: Actor, unverified: Actor;
  let kid: string, olderKid: string, claimedKid: string, strangerKid: string, edgeKid: string;
  const http = () => request(app.getHttpServer());
  const bearer = (u: Actor) => ({ Authorization: `Bearer ${u.token}` });
  const iso8 = (yearsAgo: number) => { const d = new Date(); d.setUTCFullYear(d.getUTCFullYear() - yearsAgo); return d.toISOString().slice(0, 10); };

  beforeAll(async () => {
    iso = await createDisposableDatabase('guardians'); await assertDatabaseIsolation(iso.client, iso.dbName);
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication(); app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true })); await app.init();
    db = module.get(DatabaseService); await assertDatabaseIsolation(db, iso.dbName);
    const users = module.get(UserRepository);
    branch = (await db.query("INSERT INTO branches(code,name_nepali,name_english) VALUES('GRD1','परीक्षण','Fictional guardians') RETURNING id")).rows[0].id;
    const person = async (first: string, dob: string) => {
      const id = (await db.query("INSERT INTO persons(branch_id,generation,birth_date_ad) VALUES($1,2,$2) RETURNING id", [branch, dob])).rows[0].id as string;
      await db.query("INSERT INTO person_names(person_id,language,first_name,last_name,full_name,is_primary) VALUES($1,'en',$2,'Fictional',$3,true)", [id, first, `${first} Fictional`]);
      return id;
    };
    const fixture = async (phone: string, role: Role, first: string, verified = true): Promise<Actor> => {
      const u = await users.findOrCreateByPhone(phone); await users.setPhoneVerified(u.id, verified);
      await users.assignRole(u.id, role, role === Role.SUPER_ADMIN ? undefined : branch);
      const pid = await person(first, '1985-03-02');
      await db.query('UPDATE persons SET is_claimed=true, claimed_user_id=$2 WHERE id=$1', [pid, u.id]);
      await db.query('UPDATE user_accounts SET person_id=$2 WHERE id=$1', [u.id, pid]);
      const session = await module.get(SessionRepository).createSession({ userId: u.id, refreshTokenHash: randomUUID(), devicePlatform: 'WEB', ipAddress: '127.0.0.1', userAgent: 'guardian-fixture', expiresAt: new Date(Date.now() + 3600_000) });
      const token = module.get(JwtService).sign({ sub: u.id, sid: session.id, tokenType: 'access' }, { secret: getJwtSecret(), issuer: JWT_ISSUER, audience: JWT_AUDIENCE, algorithm: JWT_ALGORITHM });
      return { id: u.id, token, personId: pid };
    };
    parent = await fixture('+9779847666601', Role.VERIFIED_MEMBER, 'Parent');
    other = await fixture('+9779847666602', Role.VERIFIED_MEMBER, 'Other');
    admin = await fixture('+9779847666603', Role.SUPER_ADMIN, 'Admin');
    unverified = await fixture('+9779847666604', Role.VERIFIED_MEMBER, 'Unverified', false);
    const link = (p: string, c: string, conf = 'VERIFIED') => db.query('INSERT INTO parent_links(parent_id,child_id,confidence) VALUES($1,$2,$3)', [p, c, conf]);
    kid = await person('Kid', iso8(8)); await link(parent.personId, kid);
    olderKid = await person('Older', iso8(16)); await link(parent.personId, olderKid);
    claimedKid = await person('Claimed', iso8(9)); await link(parent.personId, claimedKid);
    const teen = await users.findOrCreateByPhone('+9779847666605');
    await db.query('UPDATE persons SET is_claimed=true, claimed_user_id=$2 WHERE id=$1', [claimedKid, teen.id]);
    await db.query('UPDATE user_accounts SET person_id=$2 WHERE id=$1', [teen.id, claimedKid]);
    strangerKid = await person('Stranger', iso8(7)); // no edge to parent
    edgeKid = await person('Edge', iso8(6)); await link(parent.personId, edgeKid, 'UNVERIFIED');
    await link(unverified.personId, kid);
  }, 120000);
  afterAll(async () => { if (app) await app.close(); if (iso) await iso.drop(); });

  const addAs = (u: Actor, p: string) => http().post(`/genealogy/people/${p}/guardians`).set(bearer(u));

  it('refuses a non-parent, an unverified edge, a person aged 16+, a claimed minor and an unverified account', async () => {
    expect((await addAs(other, kid).expect(403)).body.errorCode).toBe('NOT_VERIFIED_PARENT');
    expect((await addAs(parent, strangerKid).expect(403)).body.errorCode).toBe('NOT_VERIFIED_PARENT');
    expect((await addAs(parent, edgeKid).expect(403)).body.errorCode).toBe('NOT_VERIFIED_PARENT');
    expect((await addAs(parent, olderKid).expect(409)).body.errorCode).toBe('PERSON_NOT_UNDER_16');
    expect((await addAs(parent, claimedKid).expect(409)).body.errorCode).toBe('MINOR_ALREADY_CLAIMED');
    expect((await addAs(unverified, kid).expect(403)).body.errorCode).toBe('GUARDIAN_ACCOUNT_INACTIVE');
    expect((await db.query('SELECT count(*)::int AS n FROM person_guardians')).rows[0].n).toBe(0);
  });

  let guardianId: string;
  it('a verified parent becomes guardian, idempotently, with an audit intent that holds ids only', async () => {
    const a = await addAs(parent, kid).expect(201); guardianId = a.body.id;
    expect(a.body).toMatchObject({ minorPersonId: kid, guardianAccountId: parent.id, status: 'active' });
    expect((await addAs(parent, kid).expect(201)).body.id).toBe(guardianId);
    expect((await db.query("SELECT count(*)::int AS n FROM person_guardians WHERE status='active'")).rows[0].n).toBe(1);
    const audit = (await db.query("SELECT new_value FROM audit_outbox WHERE action='GUARDIAN_ADDED'")).rows;
    expect(audit).toHaveLength(1);
    expect(Object.keys(audit[0].new_value).sort()).toEqual(['guardianAccountId', 'minorPersonId']);
  });

  it('lists guardians for the guardian and admins only', async () => {
    const res = await http().get(`/genealogy/people/${kid}/guardians`).set(bearer(parent)).expect(200);
    expect(res.body).toHaveLength(1);
    await http().get(`/genealogy/people/${kid}/guardians`).set(bearer(admin)).expect(200);
    await http().get(`/genealogy/people/${kid}/guardians`).set(bearer(other)).expect(403);
  });

  it('the guardian edits a field and may narrow visibility', async () => {
    const v = (await db.query('SELECT version FROM persons WHERE id=$1', [kid])).rows[0].version;
    await http().patch(`/genealogy/people/${kid}/managed-profile`).set(bearer(parent))
      .send({ version: v, education: 'Fictional primary school', phoneVisibility: 'PRIVATE' }).expect(200);
    const row = (await db.query('SELECT education, phone_visibility, version FROM persons WHERE id=$1', [kid])).rows[0];
    expect(row).toMatchObject({ education: 'Fictional primary school', phone_visibility: 'PRIVATE', version: v + 1 });
  });

  it('refuses widening visibility past the minor defaults, and edits by non-guardians', async () => {
    const v = (await db.query('SELECT version FROM persons WHERE id=$1', [kid])).rows[0].version;
    const res = await http().patch(`/genealogy/people/${kid}/managed-profile`).set(bearer(parent)).send({ version: v, profileVisibility: 'PUBLIC' }).expect(403);
    expect(res.body.code).toBe('MINOR_VISIBILITY_LOCKED');
    await http().patch(`/genealogy/people/${kid}/managed-profile`).set(bearer(parent)).send({ version: v, phoneVisibility: 'RELATIVES' }).expect(403);
    await http().patch(`/genealogy/people/${kid}/managed-profile`).set(bearer(other)).send({ version: v, education: 'x' }).expect(403);
    await http().patch(`/genealogy/people/${kid}/managed-profile`).set(bearer(parent)).send({ version: v, birthDateAd: '2000-01-01' }); // not a guardian field: the whitelist drops it
    expect((await db.query('SELECT birth_date_ad::text AS d FROM persons WHERE id=$1', [kid])).rows[0].d).toBe(iso8(8));
  });

  it('ending works (admin or guardian) and stops edit rights', async () => {
    await http().delete(`/genealogy/people/${kid}/guardians/${guardianId}`).set(bearer(other)).expect(403);
    const res = await http().delete(`/genealogy/people/${kid}/guardians/${guardianId}`).set(bearer(admin)).expect(200);
    expect(res.body).toMatchObject({ status: 'ended', endedReason: 'ENDED_BY_ADMIN' });
    const v = (await db.query('SELECT version FROM persons WHERE id=$1', [kid])).rows[0].version;
    await http().patch(`/genealogy/people/${kid}/managed-profile`).set(bearer(parent)).send({ version: v, education: 'again' }).expect(403);
    expect((await db.query("SELECT count(*)::int AS n FROM audit_outbox WHERE action='GUARDIAN_ENDED'")).rows[0].n).toBe(1);
  });

  it('removing the basis edge ends rights on the next use', async () => {
    const g = (await addAs(parent, kid).expect(201)).body.id;
    await db.query('DELETE FROM parent_links WHERE parent_id=$1 AND child_id=$2', [parent.personId, kid]);
    const v = (await db.query('SELECT version FROM persons WHERE id=$1', [kid])).rows[0].version;
    const res = await http().patch(`/genealogy/people/${kid}/managed-profile`).set(bearer(parent)).send({ version: v, education: 'late' }).expect(403);
    expect(res.body.errorCode).toBe('GUARDIANSHIP_ENDED');
    expect((await db.query('SELECT status, ended_reason FROM person_guardians WHERE id=$1', [g])).rows[0]).toEqual({ status: 'ended', ended_reason: 'EDGE_REMOVED' });
    expect((await db.query('SELECT education FROM persons WHERE id=$1', [kid])).rows[0].education).toBe('Fictional primary school');
  });

  it('turning 16 ends rights and widens nothing', async () => {
    await db.query('INSERT INTO parent_links(parent_id,child_id,confidence) VALUES($1,$2,\'VERIFIED\')', [parent.personId, kid]);
    const g = (await addAs(parent, kid).expect(201)).body.id;
    await db.query('UPDATE persons SET birth_date_ad=$2 WHERE id=$1', [kid, iso8(16)]);
    const before = (await db.query('SELECT phone_visibility, profile_visibility, version FROM persons WHERE id=$1', [kid])).rows[0];
    await http().patch(`/genealogy/people/${kid}/managed-profile`).set(bearer(parent)).send({ version: before.version, education: 'x' }).expect(403);
    expect((await db.query('SELECT ended_reason FROM person_guardians WHERE id=$1', [g])).rows[0].ended_reason).toBe('MINOR_TURNED_16');
    expect((await db.query('SELECT phone_visibility, profile_visibility, version FROM persons WHERE id=$1', [kid])).rows[0]).toEqual(before);
  });
});
