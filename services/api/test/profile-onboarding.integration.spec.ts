import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { randomUUID } from 'crypto';
import { AppModule } from '../src/app.module';
import { DatabaseService } from '../src/database/database.service';
import { AuditOutboxRepository } from '../src/database/repositories/audit-outbox.repository';
import { ProfileService } from '../src/modules/profile/profile.service';
import { SessionRepository } from '../src/database/repositories/session.repository';
import { getJwtSecret, JWT_ISSUER, JWT_AUDIENCE, JWT_ALGORITHM } from '../src/modules/auth/auth.constants';
import { assertDatabaseIsolation, createDisposableDatabase, DisposableDatabase } from './helpers/disposable-db';

describe('Unlinked personal onboarding with real PostgreSQL', () => {
  let module: TestingModule;
  let app: INestApplication;
  let database: DisposableDatabase;
  let db: DatabaseService;
  let service: ProfileService;
  let userId: string;
  let url: string;
  const body = { fullName: 'Fictional Onboarding Member', nameLanguage: 'en', birthDate: { calendar: 'AD', value: '2000-02-29' }, motherName: 'Fictional Parent' };
  beforeAll(async () => {
    database = await createDisposableDatabase('onboarding');
    await assertDatabaseIsolation(database.client, database.dbName);
    process.env.DB_NAME = database.dbName;
    module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    await app.init();
    await app.listen(0, '127.0.0.1');
    url = await app.getUrl();
    db = module.get(DatabaseService);
    service = module.get(ProfileService);
    await assertDatabaseIsolation(db, database.dbName);
  });
  beforeEach(async () => {
    const result = await db.query("INSERT INTO user_accounts (phone_number,is_phone_verified) VALUES ($1,true) RETURNING id", [`+97798${Math.floor(10000000 + Math.random() * 90000000)}`]);
    userId = result.rows[0].id;
  });
  afterAll(async () => {
    if (app) await app.close();
    if (database) await database.drop();
  });
  it('persists a usable self profile without creating genealogy or family access', async () => {
    const before = (await db.query('SELECT count(*)::int AS total FROM persons')).rows[0].total;
    await service.completePersonalProfile(userId, body);
    const restored = await service.getMe(userId);
    expect(restored.personalProfile).toEqual(body);
    expect(restored.onboarding).toEqual({ required: false, completed: true, familyStatus: 'UNLINKED' });
    expect(restored.personId).toBeUndefined();
    expect((await db.query('SELECT person_id FROM user_accounts WHERE id=$1', [userId])).rows[0].person_id).toBeNull();
    expect((await db.query('SELECT count(*)::int AS total FROM persons')).rows[0].total).toBe(before);
  });
  it('serializes concurrent identical retries and writes one durable safe audit event', async () => {
    await Promise.all([service.completePersonalProfile(userId, body), service.completePersonalProfile(userId, body)]);
    const audit = await db.query("SELECT old_value,new_value FROM audit_outbox WHERE actor_id=$1 AND action='PERSONAL_PROFILE_COMPLETED'", [userId]);
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0].new_value).toEqual({ completed: true, sourceCalendar: 'AD' });
    expect(JSON.stringify(audit.rows)).not.toContain(body.birthDate.value);
  });
  it('rolls back account data when the durable audit write fails', async () => {
    const audit = module.get(AuditOutboxRepository);
    const failure = jest.spyOn(audit, 'recordAuditIntent').mockRejectedValueOnce(new Error('Fictional audit outage'));
    try {
      await expect(service.completePersonalProfile(userId, body)).rejects.toThrow('Fictional audit outage');
    } finally { failure.mockRestore(); }
    const restored = await service.getMe(userId);
    expect(restored.personalProfile).toBeUndefined();
    expect(restored.onboarding.completed).toBe(false);
  });
  it('rejects genealogy authority smuggled into an onboarding request', async () => {
    await expect(service.completePersonalProfile(userId, { ...body, personId: 'not-authority' })).rejects.toMatchObject({ status: 400 });
    expect((await service.getMe(userId)).personalProfile).toBeUndefined();
  });
  it('does not overwrite canonical dates or names for an already linked account', async () => {
    const person = (await db.query("INSERT INTO persons (birth_date_ad) VALUES ('1990-01-01') RETURNING id")).rows[0];
    await db.query('UPDATE user_accounts SET person_id=$1 WHERE id=$2', [person.id, userId]);
    await expect(service.completePersonalProfile(userId, body)).rejects.toMatchObject({ status: 409 });
    expect((await db.query('SELECT birth_date_ad::text AS dob FROM persons WHERE id=$1', [person.id])).rows[0].dob).toBe('1990-01-01');
    expect((await db.query("SELECT count(*)::int AS total FROM audit_outbox WHERE actor_id=$1 AND action='PERSONAL_PROFILE_COMPLETED'", [userId])).rows[0].total).toBe(0);
  });
  it('AC-IAM-08-1/2: with enforcement on, a 15y364d DOB is a 422 with no write; exactly 16 saves and sets min_age_attested_at', async () => {
    const original = (service as any).appConfig;
    (service as any).appConfig = { minAge: { enforcementEnabled: true, years: 16 } };
    const npt = new Date(Date.now() + (5 * 60 + 45) * 60000);
    const ymd = (y: number, d: Date) => `${String(d.getUTCFullYear() - y).padStart(4, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
    const turns16Today = ymd(16, npt);
    const under = ymd(16, new Date(npt.getTime() + 86400000)); // turns 16 tomorrow
    try {
      expect(npt.getUTCMonth() === 1 && npt.getUTCDate() === 29).toBe(false); // avoid leap-day flake; covered by unit tests
      await expect(service.completePersonalProfile(userId, { ...body, birthDate: { calendar: 'AD', value: under } })).rejects.toMatchObject({ status: 422 });
      expect((await db.query('SELECT unlinked_profile, min_age_attested_at FROM user_accounts WHERE id=$1', [userId])).rows[0]).toMatchObject({ unlinked_profile: expect.not.objectContaining({ personalProfile: expect.anything() }), min_age_attested_at: null });
      await service.completePersonalProfile(userId, { ...body, birthDate: { calendar: 'AD', value: turns16Today } });
      expect((await db.query('SELECT min_age_attested_at FROM user_accounts WHERE id=$1', [userId])).rows[0].min_age_attested_at).not.toBeNull();
    } finally { (service as any).appConfig = original; }
  });
  it('with enforcement off (default) an under-age DOB is saved and not attested', async () => {
    const today = new Date().toISOString().slice(0, 10);
    await service.completePersonalProfile(userId, { ...body, birthDate: { calendar: 'AD', value: today } });
    expect((await db.query('SELECT min_age_attested_at FROM user_accounts WHERE id=$1', [userId])).rows[0].min_age_attested_at).toBeNull();
  });
  async function tokenFor(accountId: string): Promise<string> {
    const session = await module.get(SessionRepository).createSession({
      userId: accountId, refreshTokenHash: randomUUID(), devicePlatform: 'web', expiresAt: new Date(Date.now() + 3600000),
    });
    return module.get(JwtService).sign({ sub: accountId, sid: session.id, tokenType: 'access' },
      { secret: getJwtSecret(), issuer: JWT_ISSUER, audience: JWT_AUDIENCE, algorithm: JWT_ALGORITHM, expiresIn: '15m' });
  }
  it('requires authentication and keeps DOB/parent details scoped to the authenticated account over HTTP', async () => {
    const post = (token?: string, payload: any = body) => fetch(`${url}/profile/onboarding`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(payload),
    });
    expect((await post()).status).toBe(401);
    const ownerToken = await tokenFor(userId);
    expect((await post(ownerToken, { ...body, userId: randomUUID() })).status).toBe(400);
    const saved = await post(ownerToken);
    expect(saved.status).toBe(201);
    expect(saved.headers.get('cache-control')).toBe('private, no-store');
    expect((await saved.json() as any).personalProfile).toEqual(body);
    const otherId = (await db.query("INSERT INTO user_accounts (phone_number,is_phone_verified) VALUES ($1,true) RETURNING id", [`+97798${Math.floor(10000000 + Math.random() * 90000000)}`])).rows[0].id;
    const other = await fetch(`${url}/profile/me?userId=${userId}`, { headers: { Authorization: `Bearer ${await tokenFor(otherId)}` } });
    expect(other.status).toBe(200);
    expect(other.headers.get('cache-control')).toBe('private, no-store');
    const otherProfile = await other.json() as any;
    expect(otherProfile.id).toBe(otherId);
    expect(otherProfile.personalProfile).toBeUndefined();
    expect(JSON.stringify(otherProfile)).not.toContain(body.birthDate.value);
  });
});
