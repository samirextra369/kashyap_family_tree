import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as request from 'supertest';
import { randomUUID } from 'crypto';
import { AppModule } from '../src/app.module';
import { DatabaseService } from '../src/database/database.service';
import { AuditOutboxRepository } from '../src/database/repositories/audit-outbox.repository';
import { UserRepository } from '../src/database/repositories/user.repository';
import { SessionRepository } from '../src/database/repositories/session.repository';
import { ApplicationSettingsService } from '../src/modules/application-settings';
import { KinshipReadPort } from '../src/modules/genealogy';
import { BirthdayService } from '../src/modules/calendar/birthday.service';
import { NotificationDispatcherService } from '../src/modules/notifications/notification-dispatcher.service';
import { NotificationInboxService } from '../src/modules/notifications/notification-inbox.service';
import { loadAppConfig } from '../src/platform/config/app-config';
import { Role } from '@kashyap/contracts';
import { getJwtSecret, JWT_ALGORITHM, JWT_AUDIENCE, JWT_ISSUER } from '../src/modules/auth/auth.constants';
import { assertDatabaseIsolation, createDisposableDatabase, DisposableDatabase } from './helpers/disposable-db';

/**
 * R1-8 / LIFE-01 + AD half of LIFE-02 on PostgreSQL. Fictional family:
 *   Gopal (grandparent) -> Prem, Rita (siblings)
 *   Prem -> Bina (adult, birthday 1990-05-10), Minu (minor, birthday 2015-03-03)
 *   Rita -> Chiran (cousin)    Bina -spouse- Sona
 * Accounts: Prem, Chiran, Sona, Bina, Follower (follows Bina), Blocker (cousin), OptOut (cousin), Stranger.
 */
describe('R1-8 birthday notifications (PostgreSQL)', () => {
  let iso: DisposableDatabase, module: TestingModule, app: INestApplication, db: DatabaseService, users: UserRepository;
  let inbox: NotificationInboxService, audit: AuditOutboxRepository;
  let branch: string;
  let clock = new Date('2027-05-10T02:15:00Z');
  const ids: Record<string, string> = {};
  const acct: Record<string, { id: string; token: string }> = {};
  let phoneSeq = 0;
  const savedSim = process.env.ALLOW_SIMULATED_NOTIFICATIONS;

  const cfg = (on: boolean) => loadAppConfig({ ...process.env, BIRTHDAY_NOTIFICATIONS_ENABLED: on ? 'true' : 'false' });
  const svc = (on = true) => new BirthdayService(db, audit, module.get(KinshipReadPort), module.get(ApplicationSettingsService), cfg(on), () => clock);
  const dispatcher = () => new NotificationDispatcherService(db, undefined, inbox, undefined, undefined, undefined, undefined, undefined, cfg(true), () => clock);

  async function person(key: string, dob: string | null, extra: Record<string, unknown> = {}) {
    const row = (await db.query(
      `INSERT INTO persons(branch_id,generation,birth_date_ad,living_status,birth_year_bs,death_date_ad) VALUES($1,3,$2,$3,$4,$5) RETURNING id`,
      [branch, dob, extra.living ?? 'LIVING', extra.bsYear ?? null, extra.deathAd ?? null])).rows[0];
    await db.query("INSERT INTO person_names(person_id,language,first_name,last_name,full_name,is_primary) VALUES($1,'en','Fictional',$2,$3,true)", [row.id, key, `Fictional ${key}`]);
    ids[key] = row.id;
  }
  async function account(key: string, linkedTo?: string) {
    const u = await users.findOrCreateByPhone(`+97798477880${String(++phoneSeq).padStart(2, '0')}`);
    await users.setPhoneVerified(u.id, true);
    await users.assignRole(u.id, Role.VERIFIED_MEMBER, branch);
    if (linkedTo) {
      await db.query('UPDATE user_accounts SET person_id=$2 WHERE id=$1', [u.id, ids[linkedTo]]);
      await db.query('UPDATE persons SET is_claimed=true, claimed_user_id=$2 WHERE id=$1', [ids[linkedTo], u.id]);
    }
    await db.query('INSERT INTO notification_preferences(user_id,push_enabled,sms_enabled,email_enabled) VALUES($1,TRUE,FALSE,FALSE)', [u.id]);
    const session = await module.get(SessionRepository).createSession({ userId: u.id, refreshTokenHash: randomUUID(), devicePlatform: 'WEB', ipAddress: '127.0.0.1', userAgent: 'r1-8', expiresAt: new Date(Date.now() + 3600000) });
    const token = module.get(JwtService).sign({ sub: u.id, sid: session.id, tokenType: 'access' }, { secret: getJwtSecret(), issuer: JWT_ISSUER, audience: JWT_AUDIENCE, algorithm: JWT_ALGORITHM });
    acct[key] = { id: u.id, token };
  }
  const parent = (p: string, c: string) => db.query('INSERT INTO parent_links(parent_id,child_id,confidence) VALUES($1,$2,$3)', [ids[p], ids[c], 'VERIFIED']);

  async function runAndDispatch(): Promise<{ emitted: number; recipients: string[]; outboxIds: string[] }> {
    const before = (await db.query("SELECT id FROM audit_outbox WHERE action='BIRTHDAY_TODAY'")).rows.map(r => r.id);
    await svc().materializeToday(clock);
    const emitted = await svc().emitDue(clock);
    const rows = (await db.query("SELECT * FROM audit_outbox WHERE action='BIRTHDAY_TODAY' AND NOT (id=ANY($1::uuid[]))", [before])).rows;
    for (const r of rows) await dispatcher().processRecord(r);
    const recipients = rows.length ? (await db.query('SELECT user_id FROM birthday_notification_recipients WHERE outbox_id=ANY($1::uuid[])', [rows.map(r => r.id)])).rows.map(r => r.user_id) : [];
    return { emitted, recipients, outboxIds: rows.map(r => r.id) };
  }
  const named = (keys: string[]) => keys.map(k => acct[k].id).sort();

  beforeAll(async () => {
    process.env.ALLOW_SIMULATED_NOTIFICATIONS = 'true';
    iso = await createDisposableDatabase('birthdays');
    await assertDatabaseIsolation(iso.client, iso.dbName);
    module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    await app.init();
    db = module.get(DatabaseService); users = module.get(UserRepository);
    inbox = module.get(NotificationInboxService); audit = module.get(AuditOutboxRepository);
    await assertDatabaseIsolation(db, iso.dbName);
    branch = (await db.query("INSERT INTO branches(code,name_nepali,name_english) VALUES('BD1','परीक्षण','Fictional birthdays') RETURNING id")).rows[0].id;
    for (const k of ['gopal', 'prem', 'rita', 'chiran', 'sona']) await person(k, '1960-01-01');
    await person('bina', '1990-05-10');
    await person('minu', '2015-03-03');
    await person('leap', '1996-02-29');
    await person('bsOnly', null, { bsYear: 2047 });
    await person('departed', '1950-05-10', { living: 'DECEASED' });
    await person('departed2', '1951-05-10', { deathAd: '2020-01-01' });
    await parent('gopal', 'prem'); await parent('gopal', 'rita'); await parent('prem', 'bina'); await parent('prem', 'minu'); await parent('rita', 'chiran');
    await db.query("INSERT INTO spouse_links(person_id,spouse_id,status,confidence) VALUES($1,$2,'CURRENT','VERIFIED')", [ids.bina, ids.sona]);
    await account('prem', 'prem'); await account('chiran', 'chiran'); await account('sona', 'sona'); await account('bina', 'bina');
    await account('follower'); await account('stranger'); await account('blocker', 'rita'); await account('optout');
    // optout: a second cousin-side account sharing no person; give it its own linked cousin person
    await person('optP', '1962-02-02'); await parent('rita', 'optP');
    await db.query('UPDATE user_accounts SET person_id=$2 WHERE id=$1', [acct.optout.id, ids.optP]);
    await db.query("INSERT INTO notification_follows(user_id,target_type,target_key,person_id) VALUES($1,'PERSON',$2::text,$2::uuid)", [acct.follower.id, ids.bina]);
    await db.query('INSERT INTO chat_blocks(blocker_id,blocked_id) VALUES($1,$2)', [acct.blocker.id, acct.bina.id]);
    await db.query('UPDATE notification_preferences SET birthdays_enabled=FALSE WHERE user_id=$1', [acct.optout.id]);
  }, 120000);
  afterAll(async () => {
    if (app) await app.close();
    if (iso) await iso.drop();
    if (savedSim === undefined) delete process.env.ALLOW_SIMULATED_NOTIFICATIONS; else process.env.ALLOW_SIMULATED_NOTIFICATIONS = savedSim;
  });

  it('switch off: nothing is materialized or emitted', async () => {
    expect(await svc(false).materializeToday(clock)).toBe(0);
    expect(await svc(false).emitDue(clock)).toBe(0);
    expect((await db.query('SELECT count(*)::int AS n FROM birthday_occurrences')).rows[0].n).toBe(0);
  });

  it('06:15 NPT: materialized but not emitted before 08:00', async () => {
    const early = new Date('2027-05-10T00:30:00Z');
    expect(await svc().materializeToday(early)).toBe(1);
    expect(await svc().emitDue(early)).toBe(0);
  });

  it('adult birthday on 10 May: relatives + followers, minus blocked, opted-out and self; BS-only and deceased never', async () => {
    const out = await runAndDispatch();
    expect(out.emitted).toBe(1);
    // Prem (parent), Chiran (cousin), Sona (spouse), Follower; not Bina (self), Blocker, OptOut, Stranger.
    expect([...out.recipients].sort()).toEqual(named(['prem', 'chiran', 'sona', 'follower']));
    const occ = (await db.query('SELECT person_id FROM birthday_occurrences')).rows.map(r => r.person_id);
    expect(occ).toEqual([ids.bina]);
    for (const k of ['bsOnly', 'departed', 'departed2']) expect(occ).not.toContain(ids[k]);
  });

  it('payload and inbox are name-free; the inbox item carries the personId; opted-out gets nothing', async () => {
    const payloads = (await db.query("SELECT payload::text AS p FROM notification_dispatches WHERE event_type='BIRTHDAY_TODAY'")).rows;
    expect(payloads.length).toBeGreaterThan(0);
    for (const r of payloads) {
      expect(r.p).not.toMatch(/Fictional/);
      expect(r.p).toContain('A family birthday today');
      expect(r.p).not.toContain(ids.bina);
    }
    const list = await inbox.list(acct.prem.id);
    const item = list.items.find((i: any) => i.category === 'BIRTHDAY') as any;
    expect(item.personId).toBe(ids.bina);
    expect(item.message).not.toMatch(/Fictional/);
    expect((await inbox.list(acct.optout.id)).items.filter((i: any) => i.category === 'BIRTHDAY')).toHaveLength(0);
    expect((await inbox.list(acct.blocker.id)).items.filter((i: any) => i.category === 'BIRTHDAY')).toHaveLength(0);
  });

  it('exactly once across repeated runs and a re-dispatch', async () => {
    const again = await runAndDispatch();
    expect(again.emitted).toBe(0);
    expect((await db.query("SELECT count(*)::int AS n FROM audit_outbox WHERE action='BIRTHDAY_TODAY'")).rows[0].n).toBe(1);
    const rec = (await db.query("SELECT * FROM audit_outbox WHERE action='BIRTHDAY_TODAY'")).rows[0];
    await dispatcher().processRecord(rec);
    expect((await db.query("SELECT count(*)::int AS n FROM notification_inbox WHERE category='BIRTHDAY'")).rows[0].n).toBe(4);
    expect((await db.query("SELECT count(*)::int AS n FROM notification_dispatches WHERE event_type='BIRTHDAY_TODAY' AND channel='PUSH'")).rows[0].n).toBe(4);
  });

  it('a block placed after emission revokes delivery and the deep link', async () => {
    await db.query('INSERT INTO chat_blocks(blocker_id,blocked_id) VALUES($1,$2)', [acct.chiran.id, acct.bina.id]);
    const items = (await inbox.list(acct.chiran.id)).items.filter((i: any) => i.category === 'BIRTHDAY');
    expect(items).toHaveLength(0);
    await db.query('DELETE FROM chat_blocks WHERE blocker_id=$1', [acct.chiran.id]);
  });

  it('minor: birthday goes only to verified immediate family', async () => {
    clock = new Date('2027-03-03T02:15:00Z');
    const out = await runAndDispatch();
    expect(out.emitted).toBe(1);
    // Prem is the parent. Bina is a sibling (distance 2 via Prem), so not immediate; cousin, spouse and follower excluded.
    expect([...out.recipients].sort()).toEqual(named(['prem']));
  });

  it('29 Feb birth is celebrated on 28 Feb in a non-leap year, not on 1 Mar', async () => {
    clock = new Date('2027-02-28T02:15:00Z');
    expect(await svc().materializeToday(clock)).toBe(1);
    const row = (await db.query('SELECT celebrate_on::text AS d, occurrence_year FROM birthday_occurrences WHERE person_id=$1', [ids.leap])).rows[0];
    expect(row).toEqual({ d: '2027-02-28', occurrence_year: 2027 });
    clock = new Date('2027-03-01T02:15:00Z');
    expect(await svc().materializeToday(clock)).toBe(0);
  });

  it('GET /life/birthdays/upcoming lists visible AD birthdays only', async () => {
    clock = new Date('2027-05-01T02:15:00Z');
    const res = await request(app.getHttpServer()).get('/life/birthdays/upcoming?days=30').set({ Authorization: `Bearer ${acct.chiran.token}` });
    // The endpoint reads the real clock through the module's service, which is switched off by default.
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ enabled: false, items: [] });
    const direct = await svc().upcoming({ id: acct.chiran.id, roles: [Role.VERIFIED_MEMBER], roleAssignments: [], branchIds: [branch] } as never, '30');
    expect(direct.items.map(i => i.personId)).toContain(ids.bina);
    expect(direct.items.map(i => i.personId)).not.toContain(ids.minu); // minor: immediate family only
    expect(direct.items.map(i => i.personId)).not.toContain(ids.bsOnly);
  });
});
