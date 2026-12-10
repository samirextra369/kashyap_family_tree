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

// R1-5 (doc 19 §3): removal of a living non-member's Person, dual decision, redaction keeps edges.
describe('Person removal requests and privacy redaction (PostgreSQL/HTTP)', () => {
  let iso: DisposableDatabase, app: INestApplication, db: DatabaseService;
  type Actor = { id: string; token: string; personId: string };
  let superA: Actor, superB: Actor, central: Actor, member: Actor;
  let branch: string, subject: string, child: string;
  const http = () => request(app.getHttpServer());
  const bearer = (u: Actor) => ({ Authorization: `Bearer ${u.token}` });
  const form = { relationship: 'self', requesterName: 'Fictional Requester', requesterContact: 'requester@example.test', subjectDescription: 'Fictional Subject of the fictional Kaski branch' };

  beforeAll(async () => {
    iso = await createDisposableDatabase('person_removal'); await assertDatabaseIsolation(iso.client, iso.dbName);
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication(); await app.init();
    db = module.get(DatabaseService); await assertDatabaseIsolation(db, iso.dbName);
    const users = module.get(UserRepository);
    branch = (await db.query("INSERT INTO branches(code,name_nepali,name_english) VALUES('RMV1','परीक्षण','Fictional removal') RETURNING id")).rows[0].id;
    const person = async (first: string, extra = '') => (await db.query(
      `INSERT INTO persons(branch_id,generation,birth_year_bs,birth_date_ad,occupation,current_address,biography${extra ? ',living_status' : ''})
       VALUES($1,2,2040,'1984-03-02','Fictional farmer','Fictional village','Fictional biography'${extra ? `,'${extra}'` : ''}) RETURNING id`, [branch])).rows[0].id as string;
    const name = (pid: string, first: string) => db.query(
      "INSERT INTO person_names(person_id,language,first_name,last_name,full_name,is_primary) VALUES($1,'en',$2,'Fictional',$3,true)", [pid, first, `${first} Fictional`]);
    const fixture = async (phone: string, role: Role, first: string): Promise<Actor> => {
      const u = await users.findOrCreateByPhone(phone); await users.setPhoneVerified(u.id, true);
      await users.assignRole(u.id, role, role === Role.SUPER_ADMIN || role === Role.CENTRAL_ADMIN ? undefined : branch);
      const pid = await person(first); await name(pid, first);
      await db.query('UPDATE persons SET is_claimed=true, claimed_user_id=$2 WHERE id=$1', [pid, u.id]);
      await db.query('UPDATE user_accounts SET person_id=$2 WHERE id=$1', [u.id, pid]);
      const session = await module.get(SessionRepository).createSession({ userId: u.id, refreshTokenHash: randomUUID(), devicePlatform: 'WEB', ipAddress: '127.0.0.1', userAgent: 'removal-fixture', expiresAt: new Date(Date.now() + 3600_000) });
      const token = module.get(JwtService).sign({ sub: u.id, sid: session.id, tokenType: 'access' }, { secret: getJwtSecret(), issuer: JWT_ISSUER, audience: JWT_AUDIENCE, algorithm: JWT_ALGORITHM });
      return { id: u.id, token, personId: pid };
    };
    superA = await fixture('+9779847777701', Role.SUPER_ADMIN, 'Alpha');
    superB = await fixture('+9779847777702', Role.SUPER_ADMIN, 'Bravo');
    central = await fixture('+9779847777703', Role.CENTRAL_ADMIN, 'Charlie');
    member = await fixture('+9779847777704', Role.VERIFIED_MEMBER, 'Delta');
    subject = await person('Subject'); await name(subject, 'Subject');
    child = await person('Child'); await name(child, 'Child');
    await db.query("INSERT INTO parent_links(parent_id,child_id,confidence) VALUES($1,$2,'VERIFIED')", [subject, child]);
  }, 90000);
  afterAll(async () => { if (app) await app.close(); if (iso) await iso.drop(); });

  const submit = async () => {
    const res = await http().post('/privacy/removal-requests').send(form).expect(202);
    expect(res.body).toEqual({ received: true, respondWithinDays: 30 });
    return (await db.query('SELECT id FROM person_removal_requests ORDER BY created_at DESC LIMIT 1')).rows[0].id as string;
  };

  it('accepts the public form without sign-in, validates it, and never reveals whether a record exists', async () => {
    await http().post('/privacy/removal-requests').send({ ...form, relationship: 'cousin' }).expect(400);
    await http().post('/privacy/removal-requests').send({ ...form, personId: subject }).expect(400);
    await submit();
  });

  it('restricts the admin queue to Super and Central Admins', async () => {
    await http().get('/admin/removal-requests').expect(401);
    await http().get('/admin/removal-requests').set(bearer(member)).expect(403);
    const list = await http().get('/admin/removal-requests?status=received').set(bearer(central)).expect(200);
    expect(list.body.items.length).toBeGreaterThanOrEqual(1);
  });

  it('needs two different people, the second a Super Admin, then redacts names and facts but keeps edges', async () => {
    const id = await submit();
    await http().post(`/admin/removal-requests/${id}/grant`).set(bearer(superB)).send({ reason: 'Fictional grant' }).expect(409);
    await http().post(`/admin/removal-requests/${id}/first-approval`).set(bearer(central)).send({ personId: subject, reason: 'Fictional identity confirmed' }).expect(200);
    await http().post(`/admin/removal-requests/${id}/grant`).set(bearer(central)).send({ reason: 'Fictional grant' }).expect(403);
    await db.query("INSERT INTO genealogy_change_requests(target_person_id,requester_user_id,request_type,status,proposed_changes,reason) VALUES($1,$2,'UPDATE','PENDING','{\"occupation\":\"Fictional new job\"}'::jsonb,'Fictional reason')", [subject, member.id]);

    const granted = await http().post(`/admin/removal-requests/${id}/grant`).set(bearer(superB)).send({ reason: 'Fictional grant' }).expect(200);
    expect(granted.body.status).toBe('granted');

    const names = (await db.query('SELECT full_name FROM person_names WHERE person_id=$1', [subject])).rows;
    expect(names).toEqual([{ full_name: 'Private relative' }]);
    const p = (await db.query('SELECT birth_date_ad, birth_year_bs, occupation, current_address, biography, privacy_redacted_at FROM persons WHERE id=$1', [subject])).rows[0];
    expect(p).toMatchObject({ birth_date_ad: null, birth_year_bs: null, occupation: null, current_address: null, biography: null });
    expect(p.privacy_redacted_at).not.toBeNull();
    expect((await db.query('SELECT 1 FROM parent_links WHERE parent_id=$1 AND child_id=$2', [subject, child])).rows).toHaveLength(1);
    const cr = (await db.query('SELECT status, proposed_changes, reason FROM genealogy_change_requests WHERE target_person_id=$1', [subject])).rows[0];
    expect(cr).toMatchObject({ status: 'REJECTED', proposed_changes: {}, reason: '[redacted for privacy]' });
    const audit = (await db.query("SELECT new_value FROM audit_outbox WHERE action='PERSON_PRIVACY_REDACTED' AND entity_id=$1", [subject])).rows;
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit[0].new_value)).not.toMatch(/Subject|Fictional/);

    // Later writes cannot bring the data back.
    await db.query("UPDATE persons SET occupation='Fictional returned', biography='Fictional returned' WHERE id=$1", [subject]);
    expect((await db.query('SELECT occupation, biography FROM persons WHERE id=$1', [subject])).rows[0]).toEqual({ occupation: null, biography: null });
    await expect(db.query("INSERT INTO person_names(person_id,language,first_name,last_name,full_name,is_primary) VALUES($1,'ne','Fictional','Back','Fictional Back',false)", [subject])).rejects.toThrow('PERSON_PRIVACY_REDACTED');
    await expect(db.query("UPDATE person_names SET full_name='Subject Fictional' WHERE person_id=$1", [subject])).rejects.toThrow('PERSON_PRIVACY_REDACTED');
    await db.query("UPDATE person_names SET name_key='private relative' WHERE person_id=$1", [subject]);

    await http().post(`/admin/removal-requests/${id}/decline`).set(bearer(superA)).send({ reason: 'Fictional late decline' }).expect(409);
  });

  it('refuses members (they delete their own account), deceased relatives and already-redacted records', async () => {
    const id = await submit();
    await http().post(`/admin/removal-requests/${id}/first-approval`).set(bearer(superA)).send({ personId: member.personId, reason: 'Fictional member target' }).expect(409);
    const deceased = (await db.query("INSERT INTO persons(branch_id,generation,living_status) VALUES($1,1,'DECEASED') RETURNING id", [branch])).rows[0].id;
    await http().post(`/admin/removal-requests/${id}/first-approval`).set(bearer(superA)).send({ personId: deceased, reason: 'Fictional deceased target' }).expect(409);
    await http().post(`/admin/removal-requests/${id}/first-approval`).set(bearer(superA)).send({ personId: subject, reason: 'Fictional repeat target' }).expect(409);
    const declined = await http().post(`/admin/removal-requests/${id}/decline`).set(bearer(central)).send({ reason: 'Fictional not found' }).expect(200);
    expect(declined.body.status).toBe('declined');
  });
});
