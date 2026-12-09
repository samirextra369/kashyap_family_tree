import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { Role } from '@kashyap/contracts';
import { createHmac, randomUUID } from 'crypto';
import { AppModule } from '../src/app.module';
import { getJwtSecret, JWT_ALGORITHM, JWT_AUDIENCE, JWT_ISSUER } from '../src/modules/auth/auth.constants';
import { AccessInviteImportService } from '../src/modules/auth/access-invites/access-invite-import.service';
import { CaptureEmailProvider, EmailProvider } from '../src/modules/auth/email/email-provider';
import { MinorPolicyService } from '../src/modules/profile';
import { DatabaseService } from '../src/database/database.service';
import { SessionRepository } from '../src/database/repositories/session.repository';
import { RedisService } from '../src/redis/redis.service';
import { assertDatabaseIsolation, createDisposableDatabase, DisposableDatabase } from './helpers/disposable-db';

describe('E1-3 Access invites integration (IAM-09, AC-IAM-08-4)', () => {
  let app: INestApplication;
  let db: DisposableDatabase;
  let database: DatabaseService;
  let redis: RedisService;
  let jwt: JwtService;
  let sessions: SessionRepository;
  let importer: AccessInviteImportService;
  let minorPolicy: MinorPolicyService;
  let base: string;

  const capture = new CaptureEmailProvider();
  const otpHashKey = 'isolated-email-otp-test-key-32chars';
  const inviteHashKey = 'isolated-access-invite-key-32chars';

  let branchId: string;
  let anilAccountId: string;
  let anilPersonId: string;
  let anilToken: string;
  let branchAdminToken: string;
  let raviToken: string;
  let bikashToken: string;

  const uniqueEmail = () => `invite-${randomUUID()}@example.org`;

  const http = async (method: string, path: string, body?: unknown, token?: string) => {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(token ? { authorization: 'Bearer ' + token } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    return { status: res.status, body: parsed as Record<string, unknown>, headers: res.headers };
  };

  const issueToken = async (accountId: string): Promise<string> => {
    const session = await sessions.createSession({
      userId: accountId,
      refreshTokenHash: randomUUID(),
      devicePlatform: 'web',
      expiresAt: new Date(Date.now() + 3600_000),
    });
    return jwt.sign(
      { sub: accountId, sid: session.id, tokenType: 'access' },
      { secret: getJwtSecret(), issuer: JWT_ISSUER, audience: JWT_AUDIENCE, algorithm: JWT_ALGORITHM, expiresIn: '15m' },
    );
  };

  const clearCooldown = async (email: string) => {
    const destination = createHmac('sha256', otpHashKey).update('destination:' + email.toLowerCase()).digest('hex');
    await redis.del('email:cooldown:' + destination);
  };

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.EMAIL_OTP_HASH_KEY = otpHashKey;
    process.env.ACCESS_INVITE_HASH_KEY = inviteHashKey;
    process.env.AUTH_EMAIL_PILOT_ENABLED = 'true';
    process.env.AUTH_ACCESS_INVITES_ENFORCED = 'true';

    db = await createDisposableDatabase('access_invites');
    await assertDatabaseIsolation(db.client, db.dbName);

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(EmailProvider)
      .useValue(capture)
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    await app.init();
    await app.listen(0, '127.0.0.1');
    base = 'http://127.0.0.1:' + app.getHttpServer().address().port;

    database = moduleRef.get(DatabaseService);
    redis = moduleRef.get(RedisService);
    jwt = moduleRef.get(JwtService);
    sessions = moduleRef.get(SessionRepository);
    importer = moduleRef.get(AccessInviteImportService);
    minorPolicy = moduleRef.get(MinorPolicyService);
    await assertDatabaseIsolation(database, db.dbName);

    const branchRes = await db.client.query<{ id: string }>(
      `INSERT INTO branches (name_nepali, name_english, code)
       VALUES ('कास्की (काल्पनिक)', 'Kaski (Fictional)', $1)
       RETURNING id`,
      ['KASKI-' + randomUUID().slice(0, 8)],
    );
    branchId = branchRes.rows[0].id;

    // Seed Anil (linked VERIFIED_MEMBER)
    anilPersonId = (
      await db.client.query<{ id: string }>(
        `INSERT INTO persons (generation, gender, living_status, branch_id, birth_date_ad)
         VALUES (3, 'MALE', 'LIVING', $1, '1990-01-15') RETURNING id`,
        [branchId],
      )
    ).rows[0].id;
    anilAccountId = (
      await db.client.query<{ id: string }>(
        `INSERT INTO user_accounts (phone_number, is_phone_verified, person_id)
         VALUES ($1, true, $2) RETURNING id`,
        ['+97798' + String(Math.floor(10000000 + Math.random() * 89999999)), anilPersonId],
      )
    ).rows[0].id;
    await db.client.query(`INSERT INTO user_roles (user_id, role, branch_id) VALUES ($1, $2, $3)`, [
      anilAccountId,
      Role.VERIFIED_MEMBER,
      branchId,
    ]);
    anilToken = await issueToken(anilAccountId);

    // Seed BRANCH_ADMIN (unlinked)
    const adminId = (
      await db.client.query<{ id: string }>(
        `INSERT INTO user_accounts (phone_number, is_phone_verified)
         VALUES ($1, true) RETURNING id`,
        ['+97798' + String(Math.floor(10000000 + Math.random() * 89999999))],
      )
    ).rows[0].id;
    await db.client.query(`INSERT INTO user_roles (user_id, role, branch_id) VALUES ($1, $2, $3)`, [
      adminId,
      Role.BRANCH_ADMIN,
      branchId,
    ]);
    branchAdminToken = await issueToken(adminId);

    // Seed Ravi (unlinked REGISTERED_USER)
    const raviId = (
      await db.client.query<{ id: string }>(
        `INSERT INTO user_accounts (phone_number, is_phone_verified)
         VALUES ($1, true) RETURNING id`,
        ['+97798' + String(Math.floor(10000000 + Math.random() * 89999999))],
      )
    ).rows[0].id;
    await db.client.query(`INSERT INTO user_roles (user_id, role) VALUES ($1, $2)`, [raviId, Role.REGISTERED_USER]);
    raviToken = await issueToken(raviId);

    // Seed Bikash (second linked VERIFIED_MEMBER)
    const bikashPersonId = (
      await db.client.query<{ id: string }>(
        `INSERT INTO persons (generation, gender, living_status, branch_id, birth_date_ad)
         VALUES (3, 'MALE', 'LIVING', $1, '1992-03-20') RETURNING id`,
        [branchId],
      )
    ).rows[0].id;
    const bikashId = (
      await db.client.query<{ id: string }>(
        `INSERT INTO user_accounts (phone_number, is_phone_verified, person_id)
         VALUES ($1, true, $2) RETURNING id`,
        ['+97798' + String(Math.floor(10000000 + Math.random() * 89999999)), bikashPersonId],
      )
    ).rows[0].id;
    await db.client.query(`INSERT INTO user_roles (user_id, role, branch_id) VALUES ($1, $2, $3)`, [
      bikashId,
      Role.VERIFIED_MEMBER,
      branchId,
    ]);
    bikashToken = await issueToken(bikashId);
  }, 60000);

  afterAll(async () => {
    delete process.env.AUTH_ACCESS_INVITES_ENFORCED;
    delete process.env.ACCESS_INVITE_HASH_KEY;
    delete process.env.AUTH_EMAIL_PILOT_ENABLED;
    delete process.env.AUTH_EMAIL_PILOT_ALLOWLIST;
    await app?.close();
    await db?.drop();
  });

  it('AC-IAM-09-1: an uninvited email gets the generic response, decoy Redis challenge, no delivery, and a NOT_INVITED audit row', async () => {
    const unknown = uniqueEmail();
    const res = await http('POST', '/auth/email/request', { email: unknown });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      otpSessionId: expect.any(String),
      expiresInSeconds: 300,
      cooldownSeconds: 60,
      message: 'If delivery is available, a verification code will arrive shortly.',
    });
    expect(capture.takeCode(unknown)).toBeUndefined();

    // Decoy challenge written to Redis with same TTL, ready=false, cannot verify
    const challengeRaw = await redis.get('email:challenge:' + res.body.otpSessionId);
    expect(challengeRaw).not.toBeNull();
    expect(JSON.parse(challengeRaw!).ready).toBe(false);
    const verifyRes = await http('POST', '/auth/email/native/verify', {
      otpSessionId: res.body.otpSessionId,
      code: '000000',
    });
    expect(verifyRes.status).toBe(401);

    const auditRows = await db.client.query<{ action: string; new_value: Record<string, unknown> }>(
      `SELECT action, new_value FROM audit_outbox WHERE entity_id = $1 AND action = 'ACCESS_INVITE_DENIED'`,
      [res.body.otpSessionId],
    );
    expect(auditRows.rows).toHaveLength(1);
    expect(auditRows.rows[0].new_value).toEqual({ reason: 'NOT_INVITED', channel: 'email' });
    expect(JSON.stringify(auditRows.rows[0])).not.toContain(unknown);
  });

  it('AC-IAM-09-2: the 11th invite is 429 INVITE_QUOTA_EXCEEDED and a Branch Admin is unlimited', async () => {
    for (let i = 0; i < 10; i++) {
      const issued = await http('POST', '/auth/access-invites', { channel: 'email', destination: uniqueEmail() }, anilToken);
      expect(issued.status).toBe(201);
    }

    const eleventh = await http('POST', '/auth/access-invites', { channel: 'email', destination: uniqueEmail() }, anilToken);
    expect(eleventh.status).toBe(429);
    expect(eleventh.body).toMatchObject({
      errorCode: 'INVITE_QUOTA_EXCEEDED',
      retryAfterSeconds: expect.any(Number),
    });
    expect(Number(eleventh.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);

    const adminIssue = await http('POST', '/auth/access-invites', { channel: 'email', destination: uniqueEmail() }, branchAdminToken);
    expect(adminIssue.status).toBe(201);
  });

  it('AC-IAM-09-2: concurrent issuance cannot exceed the monthly quota', async () => {
    // Seed a fresh linked member at quota count 9
    const pId = (
      await db.client.query<{ id: string }>(
        `INSERT INTO persons (generation, gender, living_status, branch_id) VALUES (3, 'FEMALE', 'LIVING', $1) RETURNING id`,
        [branchId],
      )
    ).rows[0].id;
    const acctId = (
      await db.client.query<{ id: string }>(
        `INSERT INTO user_accounts (phone_number, is_phone_verified, person_id) VALUES ($1, true, $2) RETURNING id`,
        ['+97798' + String(Math.floor(10000000 + Math.random() * 89999999)), pId],
      )
    ).rows[0].id;
    await db.client.query(`INSERT INTO user_roles (user_id, role, branch_id) VALUES ($1, $2, $3)`, [
      acctId,
      Role.VERIFIED_MEMBER,
      branchId,
    ]);
    const token = await issueToken(acctId);

    for (let i = 0; i < 9; i++) {
      expect((await http('POST', '/auth/access-invites', { channel: 'email', destination: uniqueEmail() }, token)).status).toBe(201);
    }

    const race = await Promise.all([
      http('POST', '/auth/access-invites', { channel: 'email', destination: uniqueEmail() }, token),
      http('POST', '/auth/access-invites', { channel: 'email', destination: uniqueEmail() }, token),
    ]);
    expect(race.map(r => r.status).sort()).toEqual([201, 429]);
  });

  it('AC-IAM-09-3: completing OTP marks the invite used, records used_by, and scopes suggestions to the issuer Person', async () => {
    const inviteeEmail = uniqueEmail();
    const issued = await http('POST', '/auth/access-invites', { channel: 'email', destination: inviteeEmail }, branchAdminToken);
    expect(issued.status).toBe(201);

    // Also test issuer_person_id population from Bikash (linked member under quota)
    const scopedEmail = uniqueEmail();
    const scopedIssue = await http('POST', '/auth/access-invites', { channel: 'email', destination: scopedEmail }, bikashToken);
    expect(scopedIssue.status).toBe(201);

    const reqRes = await http('POST', '/auth/email/request', { email: scopedEmail });
    expect(reqRes.status).toBe(200);
    const code = capture.takeCode(scopedEmail);
    expect(code).toMatch(/^\d{6}$/);

    const verRes = await http('POST', '/auth/email/native/verify', {
      otpSessionId: reqRes.body.otpSessionId,
      code,
    });
    expect(verRes.status).toBe(200);
    const newAccountId = (verRes.body.user as { id: string }).id;

    const row = await db.client.query<{ status: string; used_by: string; used_at: Date | null; issuer_person_id: string | null }>(
      `SELECT status, used_by, used_at, issuer_person_id FROM access_invites WHERE id = $1`,
      [scopedIssue.body.id],
    );
    expect(row.rows[0].status).toBe('used');
    expect(row.rows[0].used_by).toBe(newAccountId);
    expect(row.rows[0].used_at).not.toBeNull();
    expect(row.rows[0].issuer_person_id).not.toBeNull();

    const audit = await db.client.query(
      `SELECT action, actor_id FROM audit_outbox WHERE entity_id = $1 AND action = 'ACCESS_INVITE_USED'`,
      [scopedIssue.body.id],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0].actor_id).toBe(newAccountId);

    // AC-IAM-09-3 anti-lockout: used invite does not block later sign-in of the created account
    await clearCooldown(scopedEmail);
    const laterReq = await http('POST', '/auth/email/request', { email: scopedEmail });
    expect(laterReq.status).toBe(200);
    const laterCode = capture.takeCode(scopedEmail);
    expect(laterCode).toMatch(/^\d{6}$/);
    const laterVer = await http('POST', '/auth/email/native/verify', {
      otpSessionId: laterReq.body.otpSessionId,
      code: laterCode,
    });
    expect(laterVer.status).toBe(200);
    expect((laterVer.body.user as { id: string }).id).toBe(newAccountId);
  });

  it('AC-IAM-09-3: concurrent verification consumes the invite exactly once', async () => {
    const email = uniqueEmail();
    expect((await http('POST', '/auth/access-invites', { channel: 'email', destination: email }, branchAdminToken)).status).toBe(201);
    const reqRes = await http('POST', '/auth/email/request', { email });
    const code = capture.takeCode(email)!;

    const results = await Promise.all([
      http('POST', '/auth/email/native/verify', { otpSessionId: reqRes.body.otpSessionId, code }),
      http('POST', '/auth/email/native/verify', { otpSessionId: reqRes.body.otpSessionId, code }),
    ]);
    expect(results.map(r => r.status).sort()).toEqual([200, 401]);
  });

  it('AC-IAM-09-4: revoked and expired invites behave like no invite', async () => {
    const revokedEmail = uniqueEmail();
    const inv1 = await http('POST', '/auth/access-invites', { channel: 'email', destination: revokedEmail }, branchAdminToken);
    expect(inv1.status).toBe(201);
    const rev = await http('POST', `/auth/access-invites/${inv1.body.id}/revoke`, {}, branchAdminToken);
    expect(rev.status).toBe(200);
    expect(rev.body).toMatchObject({ id: inv1.body.id, status: 'revoked', revokedAt: expect.any(String) });

    const req1 = await http('POST', '/auth/email/request', { email: revokedEmail });
    expect(req1.status).toBe(200);
    expect(capture.takeCode(revokedEmail)).toBeUndefined();

    // Expired invite
    const expiredEmail = uniqueEmail();
    const inv2 = await http('POST', '/auth/access-invites', { channel: 'email', destination: expiredEmail }, branchAdminToken);
    expect(inv2.status).toBe(201);
    await db.client.query(`UPDATE access_invites SET expires_at = created_at + interval '1 millisecond' WHERE id = $1`, [inv2.body.id]);
    await new Promise(resolve => setTimeout(resolve, 10));
    const req2 = await http('POST', '/auth/email/request', { email: expiredEmail });
    expect(req2.status).toBe(200);
    expect(capture.takeCode(expiredEmail)).toBeUndefined();

    // Revoke between request and verify -> verify fails 401
    const raceEmail = uniqueEmail();
    const inv3 = await http('POST', '/auth/access-invites', { channel: 'email', destination: raceEmail }, branchAdminToken);
    expect(inv3.status).toBe(201);
    const req3 = await http('POST', '/auth/email/request', { email: raceEmail });
    const code3 = capture.takeCode(raceEmail)!;
    expect(code3).toMatch(/^\d{6}$/);
    expect((await http('POST', `/auth/access-invites/${inv3.body.id}/revoke`, {}, branchAdminToken)).status).toBe(200);
    const ver3 = await http('POST', '/auth/email/native/verify', { otpSessionId: req3.body.otpSessionId, code: code3 });
    expect(ver3.status).toBe(401);
  });

  it('AC-IAM-09-5: importing the pilot allowlist creates system invites and enforcement stops reading the env list', async () => {
    const importedEmail = uniqueEmail();
    const envOnlyEmail = uniqueEmail();
    process.env.AUTH_EMAIL_PILOT_ALLOWLIST = envOnlyEmail;

    const first = await importer.importAllowlist([importedEmail]);
    expect(first).toEqual({ created: 1, refreshed: 0, skipped: 0 });

    const rows = await db.client.query<{ issuer_kind: string; issuer_account_id: string | null; status: string; expires_at: Date }>(
      `SELECT issuer_kind, issuer_account_id, status, expires_at FROM access_invites WHERE import_source = 'AUTH_EMAIL_PILOT_ALLOWLIST'`,
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0].issuer_kind).toBe('system');
    expect(rows.rows[0].issuer_account_id).toBeNull();
    expect(rows.rows[0].status).toBe('issued');

    // Imported address receives code
    await http('POST', '/auth/email/request', { email: importedEmail });
    expect(capture.takeCode(importedEmail)).toMatch(/^\d{6}$/);

    // Env-only address not imported is denied
    await http('POST', '/auth/email/request', { email: envOnlyEmail });
    expect(capture.takeCode(envOnlyEmail)).toBeUndefined();

    // Idempotent re-run refreshes expiry only
    await db.client.query(
      `UPDATE access_invites SET expires_at = CURRENT_TIMESTAMP + interval '1 day' WHERE import_source = 'AUTH_EMAIL_PILOT_ALLOWLIST'`,
    );
    const beforeExpiry = (
      await db.client.query<{ expires_at: Date }>(
        `SELECT expires_at FROM access_invites WHERE import_source = 'AUTH_EMAIL_PILOT_ALLOWLIST'`,
      )
    ).rows[0].expires_at;

    const second = await importer.importAllowlist([importedEmail]);
    expect(second).toEqual({ created: 0, refreshed: 1, skipped: 0 });

    const afterExpiry = (
      await db.client.query<{ expires_at: Date }>(
        `SELECT expires_at FROM access_invites WHERE import_source = 'AUTH_EMAIL_PILOT_ALLOWLIST'`,
      )
    ).rows[0].expires_at;
    expect(afterExpiry.getTime()).toBeGreaterThan(beforeExpiry.getTime());
  });

  it('revocation is issuer-or-admin only and hides foreign invites behind 404', async () => {
    const targetEmail = uniqueEmail();
    const issued = await http('POST', '/auth/access-invites', { channel: 'email', destination: targetEmail }, bikashToken);
    expect(issued.status).toBe(201);

    // Another member (Anil) gets 404, never 403
    const foreign = await http('POST', `/auth/access-invites/${issued.body.id}/revoke`, {}, anilToken);
    expect(foreign.status).toBe(404);

    // Admin can revoke
    const adminRevoke = await http('POST', `/auth/access-invites/${issued.body.id}/revoke`, {}, branchAdminToken);
    expect(adminRevoke.status).toBe(200);

    // Issuer sees idempotent 200 afterwards
    const idempotent = await http('POST', `/auth/access-invites/${issued.body.id}/revoke`, {}, bikashToken);
    expect(idempotent.status).toBe(200);
    expect(idempotent.body.revokedAt).toBe(adminRevoke.body.revokedAt);
  });

  it('GET /mine returns masked hints and never the raw destination', async () => {
    const rawEmail = 'secretraw-' + randomUUID() + '@example.org';
    expect((await http('POST', '/auth/access-invites', { channel: 'email', destination: rawEmail }, bikashToken)).status).toBe(201);

    const mine = await http('GET', '/auth/access-invites/mine?limit=5', undefined, bikashToken);
    expect(mine.status).toBe(200);
    expect(JSON.stringify(mine.body)).not.toContain(rawEmail);
    const items = mine.body.items as Array<{ destinationHint: string }>;
    expect(items.some(i => i.destinationHint === 's***@example.org')).toBe(true);
  });

  it('issuing requires a linked member or an admin', async () => {
    const noToken = await http('POST', '/auth/access-invites', { channel: 'email', destination: uniqueEmail() });
    expect(noToken.status).toBe(401);

    const unlinked = await http('POST', '/auth/access-invites', { channel: 'email', destination: uniqueEmail() }, raviToken);
    expect(unlinked.status).toBe(403);
  });

  it('AC-IAM-08-4: minors cannot issue invites when MIN_AGE_ENFORCEMENT_ENABLED is on', async () => {
    const nptNow = new Date(Date.now() + (5 * 60 + 45) * 60_000);
    const minorDob = `${String(nptNow.getUTCFullYear() - 17).padStart(4, '0')}-${String(nptNow.getUTCMonth() + 1).padStart(2, '0')}-${String(nptNow.getUTCDate()).padStart(2, '0')}`;

    const minorPersonId = (
      await db.client.query<{ id: string }>(
        `INSERT INTO persons (generation, gender, living_status, branch_id, birth_date_ad)
         VALUES (4, 'FEMALE', 'LIVING', $1, $2) RETURNING id`,
        [branchId, minorDob],
      )
    ).rows[0].id;
    const minorAcctId = (
      await db.client.query<{ id: string }>(
        `INSERT INTO user_accounts (phone_number, is_phone_verified, person_id)
         VALUES ($1, true, $2) RETURNING id`,
        ['+97798' + String(Math.floor(10000000 + Math.random() * 89999999)), minorPersonId],
      )
    ).rows[0].id;
    await db.client.query(`INSERT INTO user_roles (user_id, role, branch_id) VALUES ($1, $2, $3)`, [
      minorAcctId,
      Role.VERIFIED_MEMBER,
      branchId,
    ]);
    const minorToken = await issueToken(minorAcctId);

    const originalAppConfig = (minorPolicy as unknown as { appConfig: unknown }).appConfig;
    try {
      (minorPolicy as unknown as { appConfig: unknown }).appConfig = { minAge: { enforcementEnabled: true, years: 16 } };
      const blocked = await http('POST', '/auth/access-invites', { channel: 'email', destination: uniqueEmail() }, minorToken);
      expect(blocked.status).toBe(403);
      expect(blocked.body).toMatchObject({ code: 'MINOR_NOT_ALLOWED' });

      (minorPolicy as unknown as { appConfig: unknown }).appConfig = { minAge: { enforcementEnabled: false, years: 16 } };
      const allowed = await http('POST', '/auth/access-invites', { channel: 'email', destination: uniqueEmail() }, minorToken);
      expect(allowed.status).toBe(201);
    } finally {
      (minorPolicy as unknown as { appConfig: unknown }).appConfig = originalAppConfig;
    }
  });
});
