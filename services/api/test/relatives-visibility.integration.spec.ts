import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as request from 'supertest';
import { randomUUID } from 'crypto';
import { AppModule } from '../src/app.module';
import { DatabaseService } from '../src/database/database.service';
import { UserRepository } from '../src/database/repositories/user.repository';
import { SessionRepository } from '../src/database/repositories/session.repository';
import { ProfileService } from '../src/modules/profile/profile.service';
import { Role } from '@kashyap/contracts';
import { getJwtSecret, JWT_ALGORITHM, JWT_AUDIENCE, JWT_ISSUER } from '../src/modules/auth/auth.constants';
import { assertDatabaseIsolation, createDisposableDatabase, DisposableDatabase } from './helpers/disposable-db';

/**
 * E3-7 / PRF-04 (AC-PRF-04-1..4): the RELATIVES visibility level on the live graph. Fictional data only.
 * Graph (every link VERIFIED, distances are edge counts to Gita):
 *   Anil - Ram - Hari - Shyam - Gita            (Anil is at distance 4, Shyam is Gita's parent)
 *   Gita - P1 - P2 - P3 - P4 - P5 - P6 - Bikash (Bikash is at distance 7)
 */
describe('E3-7 RELATIVES visibility on the live graph (PostgreSQL/HTTP)', () => {
  let iso: DisposableDatabase, module: TestingModule, app: INestApplication, db: DatabaseService, users: UserRepository;
  let branch: string;
  const ids: Record<string, string> = {};
  const accounts: Record<string, { id: string; token: string }> = {};
  const settingKey = 'visibility.relatives_max_distance';
  const reason = 'Fictional relatives distance test change';
  const server = () => app.getHttpServer();
  const auth = (who: string) => ({ Authorization: `Bearer ${accounts[who].token}` });
  let phoneSeq = 0;

  async function person(key: string, owner?: string): Promise<string> {
    const row = (await db.query(
      `INSERT INTO persons(branch_id,generation,birth_year_bs,is_claimed,claimed_user_id,occupation,education,biography,current_address)
       VALUES($1,3,2040,$2,$3,'Fictional baker','Fictional school','Fictional biography','Fictional lane 7') RETURNING id`,
      [branch, Boolean(owner), owner ?? null],
    )).rows[0];
    await db.query("INSERT INTO person_names(person_id,language,first_name,last_name,full_name,is_primary) VALUES($1,'ne','परीक्षण',$2,$3,true)", [row.id, key, `परीक्षण ${key}`]);
    await db.query("INSERT INTO person_names(person_id,language,first_name,last_name,full_name,is_primary) VALUES($1,'en','Fictional',$2,$3,true)", [row.id, key, `Fictional ${key}`]);
    ids[key] = row.id;
    return row.id;
  }
  async function account(key: string, role: Role, linkedTo?: string): Promise<void> {
    const u = await users.findOrCreateByPhone(`+97798476880${String(++phoneSeq).padStart(2, '0')}`);
    await users.setPhoneVerified(u.id, true);
    await users.assignRole(u.id, role, role === Role.SUPER_ADMIN ? undefined : branch);
    if (linkedTo) {
      await db.query('UPDATE user_accounts SET person_id=$2 WHERE id=$1', [u.id, linkedTo]);
      await db.query('UPDATE persons SET is_claimed=true, claimed_user_id=$2 WHERE id=$1', [linkedTo, u.id]);
    }
    const session = await module.get(SessionRepository).createSession({ userId: u.id, refreshTokenHash: randomUUID(), devicePlatform: 'WEB', ipAddress: '127.0.0.1', userAgent: 'relatives-fixture', expiresAt: new Date(Date.now() + 3600000) });
    const token = module.get(JwtService).sign({ sub: u.id, sid: session.id, tokenType: 'access' }, { secret: getJwtSecret(), issuer: JWT_ISSUER, audience: JWT_AUDIENCE, algorithm: JWT_ALGORITHM });
    accounts[key] = { id: u.id, token };
  }
  const link = (parent: string, child: string) => db.query("INSERT INTO parent_links(parent_id,child_id,confidence) VALUES($1,$2,'VERIFIED')", [ids[parent], ids[child]]);
  const setLevel = (column: string, level: string) => db.query(`UPDATE persons SET ${column}=$2 WHERE id=$1`, [ids.gita, level]);
  const profile = (viewer: string) => request(server()).get(`/genealogy/people/${ids.gita}`).set(auth(viewer));
  const setDistance = async (value: number, expected = 200) => {
    const current = (await db.query('SELECT version FROM application_settings WHERE setting_key=$1', [settingKey])).rows[0].version;
    return request(server()).patch(`/admin/settings/${settingKey}`).set(auth('admin')).send({ value, version: current, reason }).expect(expected);
  };

  beforeAll(async () => {
    iso = await createDisposableDatabase('relatives');
    await assertDatabaseIsolation(iso.client, iso.dbName);
    module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    await app.init();
    db = module.get(DatabaseService);
    users = module.get(UserRepository);
    await assertDatabaseIsolation(db, iso.dbName);
    branch = (await db.query("INSERT INTO branches(code,name_nepali,name_english) VALUES('REL1','परीक्षण','Fictional relatives') RETURNING id")).rows[0].id;
    await account('admin', Role.SUPER_ADMIN);
    await account('gita', Role.VERIFIED_MEMBER); // owner of Gita's Person, linked below
    await person('gita', accounts.gita.id);
    await db.query('UPDATE user_accounts SET person_id=$2 WHERE id=$1', [accounts.gita.id, ids.gita]);
    for (const key of ['ram', 'hari', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6']) await person(key);
    await person('anil'); await account('anil', Role.VERIFIED_MEMBER, ids.anil);
    await person('shyam'); await account('shyam', Role.VERIFIED_MEMBER, ids.shyam);
    await person('bikash'); await account('bikash', Role.VERIFIED_MEMBER, ids.bikash);
    await account('stranger', Role.REGISTERED_USER); // unlinked, not a verified member
    await account('unlinkedMember', Role.VERIFIED_MEMBER); // verified but with no Person
    for (const [parent, child] of [['ram', 'anil'], ['hari', 'ram'], ['shyam', 'hari'], ['shyam', 'gita'], ['gita', 'p1'], ['p1', 'p2'], ['p2', 'p3'], ['p3', 'p4'], ['p4', 'p5'], ['p5', 'p6'], ['p6', 'bikash']]) await link(parent, child);
  }, 120000);
  afterAll(async () => { if (app) await app.close(); if (iso) await iso.drop(); });
  beforeEach(async () => {
    await db.query("UPDATE persons SET profile_visibility='RELATIVES' WHERE id=$1", [ids.gita]);
    const row = (await db.query('SELECT value, version FROM application_settings WHERE setting_key=$1', [settingKey])).rows[0];
    if (row.value !== 4) await setDistance(4);
  });

  it('seeds the audited setting with default 4 (range 1..12) and the RELATIVES level is accepted by the database', async () => {
    const row = (await db.query('SELECT value FROM application_settings WHERE setting_key=$1', [settingKey])).rows[0];
    expect(row.value).toBe(4);
    await setDistance(0, 400); await setDistance(13, 400);
  });

  it('AC-PRF-04-1: distance 4 sees the RELATIVES field, distance 7 gets the key omitted (not null, not hidden)', async () => {
    const anil = await profile('anil').expect(200);
    expect(anil.body.occupation).toBe('Fictional baker');
    const bikash = await profile('bikash').expect(200);
    expect(bikash.body).not.toHaveProperty('occupation');
    expect(bikash.body).not.toHaveProperty('education');
    expect(bikash.body).not.toHaveProperty('biography');
    expect(JSON.stringify(bikash.body)).not.toContain('Fictional baker');
    expect(JSON.stringify(bikash.body)).not.toContain('hidden');
  });

  it('AC-PRF-04-2: lowering the setting 4 -> 3 applies on the next request, is audited, and only a Super Admin may change it', async () => {
    expect((await profile('anil').expect(200)).body.occupation).toBe('Fictional baker');
    await request(server()).patch(`/admin/settings/${settingKey}`).set(auth('anil')).send({ value: 3, version: 1, reason }).expect(403);
    await request(server()).patch(`/admin/settings/${settingKey}`).set(auth('shyam')).send({ value: 3, version: 1, reason }).expect(403);
    await setDistance(3);
    expect((await profile('anil').expect(200)).body).not.toHaveProperty('occupation');
    expect((await profile('shyam').expect(200)).body.occupation).toBe('Fictional baker'); // immediate family, independent of distance
    const revision = (await db.query('SELECT old_value,new_value,actor_id,reason FROM application_setting_revisions WHERE setting_key=$1 ORDER BY version DESC LIMIT 1', [settingKey])).rows[0];
    expect(revision).toMatchObject({ old_value: 4, new_value: 3, actor_id: accounts.admin.id, reason });
    const audit = (await db.query("SELECT count(*)::int AS n FROM audit_outbox WHERE action='APPLICATION_SETTING_CHANGED' AND actor_id=$1", [accounts.admin.id])).rows[0].n;
    expect(audit).toBeGreaterThan(0);
  });

  it('AC-PRF-04-3: deleting an edge applies on the very next request (live graph, no kinship cache)', async () => {
    expect((await profile('anil').expect(200)).body.occupation).toBe('Fictional baker');
    await db.query('DELETE FROM parent_links WHERE parent_id=$1 AND child_id=$2', [ids.ram, ids.anil]);
    try {
      expect((await profile('anil').expect(200)).body).not.toHaveProperty('occupation');
    } finally {
      await link('ram', 'anil');
    }
    expect((await profile('anil').expect(200)).body.occupation).toBe('Fictional baker');
    // An UNVERIFIED edge never counts, and neither does an archived Person on the path.
    await db.query("UPDATE parent_links SET confidence='UNVERIFIED' WHERE parent_id=$1 AND child_id=$2", [ids.hari, ids.ram]);
    expect((await profile('anil').expect(200)).body).not.toHaveProperty('occupation');
    await db.query("UPDATE parent_links SET confidence='VERIFIED' WHERE parent_id=$1 AND child_id=$2", [ids.hari, ids.ram]);
    await db.query('UPDATE persons SET is_archived=true WHERE id=$1', [ids.hari]);
    expect((await profile('anil').expect(200)).body).not.toHaveProperty('occupation');
    await db.query('UPDATE persons SET is_archived=false WHERE id=$1', [ids.hari]);
    expect((await profile('anil').expect(200)).body.occupation).toBe('Fictional baker');
  });

  it('self, address and date of birth at RELATIVES follow the same rule; unlinked viewers are at infinity', async () => {
    await db.query("UPDATE persons SET address_visibility='RELATIVES', dob_visibility='RELATIVES', birth_date_ad='1990-04-02', birth_date_bs='2047-12-20' WHERE id=$1", [ids.gita]);
    const own = (await profile('gita').expect(200)).body;
    expect(own.currentAddress).toBe('Fictional lane 7');
    const anil = (await profile('anil').expect(200)).body;
    expect(anil.currentAddress).toBe('Fictional lane 7');
    const bikash = (await profile('bikash').expect(200)).body;
    expect(bikash).not.toHaveProperty('currentAddress');
    expect(bikash.birthDateAd).toBeUndefined();
    const unlinked = await profile('unlinkedMember').expect(200);
    expect(unlinked.body).not.toHaveProperty('occupation');
    expect(unlinked.body).not.toHaveProperty('currentAddress');
    await db.query("UPDATE persons SET address_visibility='VERIFIED_COMMUNITY', dob_visibility='VERIFIED_COMMUNITY' WHERE id=$1", [ids.gita]);
  });

  describe('AC-PRF-04-4: one decision across profile, search, tree and audience preview (levels x viewers x endpoints)', () => {
    const levels = ['PRIVATE', 'IMMEDIATE_FAMILY', 'RELATIVES', 'VERIFIED_COMMUNITY', 'PUBLIC'] as const;
    const viewers = ['gita', 'shyam', 'anil', 'bikash', 'stranger'] as const; // self, immediate family, relative within max, member beyond max, unlinked
    const verified = new Set(['gita', 'shyam', 'anil', 'bikash']);
    /** The ONE expected decision for "is Gita's record listed for this viewer at this level". */
    const listed = (level: string, viewer: string): boolean => {
      if (viewer === 'gita') return true;
      switch (level) {
        case 'PRIVATE': return false;
        case 'IMMEDIATE_FAMILY': return viewer === 'shyam';
        case 'RELATIVES': return viewer === 'shyam' || verified.has(viewer);
        case 'VERIFIED_COMMUNITY': return verified.has(viewer);
        default: return true;
      }
    };
    // The calendar preview also applies its own older, stricter event rules (never loosened by E3-7):
    // it only lists PUBLIC, VERIFIED_COMMUNITY and RELATIVES records, and only to verified organizers.
    const inPreview = (level: string, viewer: string) =>
      verified.has(viewer) && ['PUBLIC', 'VERIFIED_COMMUNITY', 'RELATIVES'].includes(level) && listed(level, viewer);

    const cases = levels.flatMap((level) => viewers.map((viewer) => [level, viewer] as const));
    const endpoints = {
      profile: async (viewer: string) => (await profile(viewer)).status === 200,
      search: async (viewer: string) => {
        const res = await request(server()).get('/genealogy/search').query({ branchId: branch, limit: 100 }).set(auth(viewer)).expect(200);
        return res.body.items.some((item: { id: string }) => item.id === ids.gita);
      },
      tree: async (viewer: string) => {
        const res = await request(server()).get(`/genealogy/people/${ids.gita}/tree`).set(auth(viewer));
        return res.status === 200 && res.body.id === ids.gita && res.body.nameEnglish !== 'Private Member';
      },
      preview: async (viewer: string) => {
        const res = await request(server()).post('/calendar/events/preview').set(auth(viewer)).send({ audienceScope: 'INVITED_ONLY', audienceSelection: { type: 'BRANCH', branchId: branch } });
        return res.status === 201 && res.body.recipients.some((r: { personId: string }) => r.personId === ids.gita);
      },
    };
    it.each(cases)('level %s, viewer %s', async (level, viewer) => {
      await setLevel('profile_visibility', level);
      const expected = { profile: listed(level, viewer), search: listed(level, viewer), tree: listed(level, viewer), preview: inPreview(level, viewer) };
      const actual = {
        profile: await endpoints.profile(viewer), search: await endpoints.search(viewer),
        tree: await endpoints.tree(viewer), preview: await endpoints.preview(viewer),
      };
      expect(actual).toEqual(expected);
    }, 60000);
  });

  it('performance guard: one walk per profile request, none when no field needs it, at most one for lists', async () => {
    const { KinshipReadPort } = require('../src/modules/genealogy/privacy/kinship-read');
    const port = module.get(KinshipReadPort) as { distancesFrom: (...a: unknown[]) => Promise<unknown> };
    const spy = jest.spyOn(port, 'distancesFrom');
    try {
      await profile('anil').expect(200);
      expect(spy).toHaveBeenCalledTimes(1);
      spy.mockClear();
      await db.query("UPDATE persons SET profile_visibility='VERIFIED_COMMUNITY' WHERE id=$1", [ids.gita]);
      await profile('anil').expect(200);
      expect(spy).toHaveBeenCalledTimes(0);
      await request(server()).get(`/genealogy/people/${ids.gita}/tree`).set(auth('anil')).expect(200);
      await request(server()).get('/genealogy/search').query({ branchId: branch, limit: 100 }).set(auth('anil')).expect(200);
      expect(spy.mock.calls.length).toBeLessThanOrEqual(2);
      spy.mockClear();
      await request(server()).get(`/genealogy/people/${ids.gita}/tree`).set(auth('anil')).expect(200);
      expect(spy.mock.calls.length).toBeLessThanOrEqual(1);
    } finally { spy.mockRestore(); }
  });

  describe('minor lock (E1-2): a minor cannot widen a field to RELATIVES', () => {
    const on = { minAge: { enforcementEnabled: true, years: 16 } };
    const off = { minAge: { enforcementEnabled: false, years: 16 } };
    const ymd = (years: number, plusDays: number) => {
      const d = new Date(Date.now() + (5 * 60 + 45) * 60000 + plusDays * 86400000);
      return `${String(d.getUTCFullYear() - years).padStart(4, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
    };
    async function dobAccount(dob: string): Promise<string> {
      const id = (await db.query('INSERT INTO user_accounts (phone_number,is_phone_verified) VALUES ($1,true) RETURNING id', [`+97798${Math.floor(10000000 + Math.random() * 90000000)}`])).rows[0].id;
      (module.get(ProfileService) as unknown as { appConfig: unknown }).appConfig = off;
      await module.get(ProfileService).completePersonalProfile(id, { fullName: 'Fictional Maya', nameLanguage: 'en', birthDate: { calendar: 'AD', value: dob } });
      return id;
    }
    async function tokenFor(accountId: string): Promise<string> {
      const session = await module.get(SessionRepository).createSession({ userId: accountId, refreshTokenHash: randomUUID(), devicePlatform: 'web', expiresAt: new Date(Date.now() + 3600000) });
      return module.get(JwtService).sign({ sub: accountId, sid: session.id, tokenType: 'access' }, { secret: getJwtSecret(), issuer: JWT_ISSUER, audience: JWT_AUDIENCE, algorithm: JWT_ALGORITHM });
    }
    it('rejects RELATIVES for every locked field with MINOR_VISIBILITY_LOCKED and accepts narrower scopes', async () => {
      const minor = await dobAccount(ymd(18, 1)); // turns 18 tomorrow
      (module.get(ProfileService) as unknown as { appConfig: unknown }).appConfig = on;
      try {
        const token = await tokenFor(minor);
        const put = (body: object) => request(server()).put('/profile/privacy').set({ Authorization: `Bearer ${token}` }).send(body);
        for (const field of ['profileVisibility', 'contactVisibility', 'addressVisibility', 'dobVisibility']) {
          const res = await put({ [field]: 'RELATIVES' });
          expect(res.status).toBe(403);
          expect(res.body).toMatchObject({ code: 'MINOR_VISIBILITY_LOCKED', fields: [field] });
        }
        await put({ dobVisibility: 'IMMEDIATE_FAMILY', contactVisibility: 'PRIVATE' }).expect(200);
      } finally { (module.get(ProfileService) as unknown as { appConfig: unknown }).appConfig = off; }
      const adult = await dobAccount(ymd(30, 0));
      const adultToken = await tokenFor(adult);
      await request(server()).put('/profile/privacy').set({ Authorization: `Bearer ${adultToken}` }).send({ profileVisibility: 'RELATIVES' }).expect(200);
    });
  });
});
