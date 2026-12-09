import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { randomUUID } from 'crypto';
import { AppModule } from '../src/app.module';
import { DatabaseService } from '../src/database/database.service';
import { ProfileService } from '../src/modules/profile/profile.service';
import { MinorPolicyService } from '../src/modules/profile/minor-policy';
import { SessionRepository } from '../src/database/repositories/session.repository';
import { getJwtSecret, JWT_ISSUER, JWT_AUDIENCE, JWT_ALGORITHM } from '../src/modules/auth/auth.constants';
import { assertDatabaseIsolation, createDisposableDatabase, DisposableDatabase } from './helpers/disposable-db';

describe('E1-2 minor defaults with real PostgreSQL (AC-IAM-08-3/4/5)', () => {
  let module: TestingModule;
  let app: INestApplication;
  let database: DisposableDatabase;
  let db: DatabaseService;
  let service: ProfileService;
  let policy: MinorPolicyService;
  let url: string;
  const on = { minAge: { enforcementEnabled: true, years: 16 } };
  const off = { minAge: { enforcementEnabled: false, years: 16 } };
  const setSwitch = (cfg: typeof on) => { (service as any).appConfig = cfg; (policy as any).appConfig = cfg; };
  const dayOffset = (days: number) => new Date(Date.now() + (5 * 60 + 45) * 60000 + days * 86400000);
  const ymd = (years: number, d: Date) => `${String(d.getUTCFullYear() - years).padStart(4, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
  const turns18Tomorrow = () => ymd(18, dayOffset(1));
  const turned18Yesterday = () => ymd(18, dayOffset(-1));
  const profile = (dob: string) => ({ fullName: 'Fictional Maya', nameLanguage: 'en', birthDate: { calendar: 'AD', value: dob } });

  async function account(dob?: string): Promise<string> {
    const id = (await db.query('INSERT INTO user_accounts (phone_number,is_phone_verified) VALUES ($1,true) RETURNING id', [`+97798${Math.floor(10000000 + Math.random() * 90000000)}`])).rows[0].id;
    if (dob) { setSwitch(off); await service.completePersonalProfile(id, profile(dob)); }
    return id;
  }
  async function tokenFor(accountId: string): Promise<string> {
    const session = await module.get(SessionRepository).createSession({ userId: accountId, refreshTokenHash: randomUUID(), devicePlatform: 'web', expiresAt: new Date(Date.now() + 3600000) });
    return module.get(JwtService).sign({ sub: accountId, sid: session.id, tokenType: 'access' },
      { secret: getJwtSecret(), issuer: JWT_ISSUER, audience: JWT_AUDIENCE, algorithm: JWT_ALGORITHM, expiresIn: '15m' });
  }

  beforeAll(async () => {
    database = await createDisposableDatabase('minordefaults');
    await assertDatabaseIsolation(database.client, database.dbName);
    process.env.DB_NAME = database.dbName;
    module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    await app.init();
    await app.listen(0, '127.0.0.1');
    url = await app.getUrl();
    db = module.get(DatabaseService);
    service = module.get(ProfileService);
    policy = module.get(MinorPolicyService);
    await assertDatabaseIsolation(db, database.dbName);
    expect(new Date(Date.now() + 86400000).getUTCDate()).toBeGreaterThan(0);
  });
  afterAll(async () => { if (app) await app.close(); if (database) await database.drop(); });

  it('AC-IAM-08-3: a 17 year old cannot widen phone/email/address or DOB/photo beyond the locked defaults', async () => {
    const id = await account(turns18Tomorrow());
    setSwitch(on);
    const token = await tokenFor(id);
    const put = (body: object) => fetch(`${url}/profile/privacy`, { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
    for (const body of [{ contactVisibility: 'IMMEDIATE_FAMILY' }, { addressVisibility: 'PUBLIC' }, { dobVisibility: 'VERIFIED_COMMUNITY' }, { profileVisibility: 'PUBLIC' }]) {
      const res = await put(body);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'MINOR_VISIBILITY_LOCKED', reason: 'AVAILABLE_FROM_AGE_18', fields: [Object.keys(body)[0]] });
    }
    expect((await put({ dobVisibility: 'IMMEDIATE_FAMILY', contactVisibility: 'PRIVATE' })).status).toBe(200);
    const me = await (await fetch(`${url}/profile/me`, { headers: { Authorization: `Bearer ${token}` } })).json() as any;
    expect(me.minorDefaults).toMatchObject({ active: true, reason: 'AVAILABLE_FROM_AGE_18', maxScope: { contactVisibility: 'PRIVATE', addressVisibility: 'PRIVATE', dobVisibility: 'IMMEDIATE_FAMILY' } });
    expect(me.privacy).toMatchObject({ contactVisibility: 'PRIVATE', addressVisibility: 'PRIVATE', dobVisibility: 'IMMEDIATE_FAMILY' });
    expect(me.turnedAdultPromptDue).toBe(false);
  });

  it('clamps a stored wider scope in the read model and on the next save for a minor', async () => {
    const id = await account(turns18Tomorrow());
    await db.query(`UPDATE user_accounts SET privacy_settings='{"contactVisibility":"PUBLIC","addressVisibility":"PUBLIC","dobVisibility":"PUBLIC","profileVisibility":"PUBLIC"}' WHERE id=$1`, [id]);
    setSwitch(on);
    expect((await service.getMe(id)).privacy).toMatchObject({ contactVisibility: 'PRIVATE', addressVisibility: 'PRIVATE', dobVisibility: 'IMMEDIATE_FAMILY', profileVisibility: 'IMMEDIATE_FAMILY' });
    await service.updatePrivacySettings(id, {} as any);
    expect((await db.query('SELECT privacy_settings FROM user_accounts WHERE id=$1', [id])).rows[0].privacy_settings).toMatchObject({ contactVisibility: 'PRIVATE', dobVisibility: 'IMMEDIATE_FAMILY' });
  });

  it('switch off (default): a 17 year old keeps today\'s behaviour, nothing locked, no prompt', async () => {
    const id = await account(turns18Tomorrow());
    setSwitch(off);
    await expect(service.updatePrivacySettings(id, { contactVisibility: 'PUBLIC' } as any)).resolves.toMatchObject({ contactVisibility: 'PUBLIC' });
    const me = await service.getMe(id);
    expect(me.minorDefaults).toBeUndefined();
    expect(me.turnedAdultPromptDue).toBe(false);
    await expect(policy.assertNotMinor(id)).resolves.toBeUndefined();
  });

  it('AC-IAM-08-4: the policy helper blocks a minor with 403 MINOR_NOT_ALLOWED, and not adults or unknown ages', async () => {
    const minor = await account(turns18Tomorrow());
    const adult = await account(turned18Yesterday());
    const unknown = await account();
    setSwitch(on);
    await expect(policy.assertNotMinor(minor)).rejects.toMatchObject({ status: 403, response: { code: 'MINOR_NOT_ALLOWED' } });
    await expect(policy.assertNotMinor(adult)).resolves.toBeUndefined();
    await expect(policy.assertNotMinor(unknown)).resolves.toBeUndefined();
    expect((await service.getMe(unknown)).minorDefaults).toBeUndefined();
  });

  it('AC-IAM-08-5: turning 18 changes no setting; one prompt is due until acknowledged, once', async () => {
    const id = await account(turned18Yesterday());
    // joined while still 17 (three days ago)
    await db.query("UPDATE user_accounts SET min_age_attested_at = NOW() - interval '3 days', privacy_settings='{\"dobVisibility\":\"IMMEDIATE_FAMILY\"}' WHERE id=$1", [id]);
    setSwitch(on);
    const before = (await db.query('SELECT privacy_settings FROM user_accounts WHERE id=$1', [id])).rows[0].privacy_settings;
    const me = await service.getMe(id);
    expect(me.minorDefaults).toBeUndefined();
    expect(me.turnedAdultPromptDue).toBe(true);
    expect((await db.query('SELECT privacy_settings FROM user_accounts WHERE id=$1', [id])).rows[0].privacy_settings).toEqual(before);
    const token = await tokenFor(id);
    const ack = () => fetch(`${url}/profile/privacy/review-acknowledgement`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    expect((await ack()).status).toBe(201);
    expect((await ack()).status).toBe(201);
    expect((await service.getMe(id)).turnedAdultPromptDue).toBe(false);
    expect((await db.query("SELECT count(*)::int AS n FROM audit_outbox WHERE actor_id=$1 AND action='ADULT_PRIVACY_PROMPT_ACKNOWLEDGED'", [id])).rows[0].n).toBe(1);
    expect((await db.query('SELECT privacy_settings FROM user_accounts WHERE id=$1', [id])).rows[0].privacy_settings).toEqual(before);
    const joinedAdult = await account('1990-05-05');
    setSwitch(on);
    expect((await service.getMe(joinedAdult)).turnedAdultPromptDue).toBe(false);
  });
});
