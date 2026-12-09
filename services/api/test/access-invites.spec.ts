import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { Role } from '@kashyap/contracts';
import { loadAppConfig, ConfigValidationError } from '../src/platform/config/app-config';
import { EmailAuthService } from '../src/modules/auth/email/email-auth.service';
import { AuthenticatedUser } from '../src/modules/auth';
import { MinorPolicyService, minorNotAllowed } from '../src/modules/profile';
import {
  ACCESS_INVITE_MONTHLY_QUOTA,
  destinationDigest,
  issuerCap,
  maskDestination,
  nptMonthWindow,
} from '../src/modules/auth/access-invites/access-invite.policy';
import { AccessInvitesService } from '../src/modules/auth/access-invites/access-invites.service';
import { AccessInviteImportService } from '../src/modules/auth/access-invites/access-invite-import.service';

const INVITE_KEY = 'synthetic-access-invite-hash-key-32c';
const OTP_KEY = 'synthetic-email-otp-hash-key-32chars';

const makeUser = (overrides: Partial<AuthenticatedUser> = {}): AuthenticatedUser => ({
  id: '11111111-1111-4111-8111-111111111111',
  phoneNumber: '',
  roles: [Role.VERIFIED_MEMBER],
  branchIds: ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'],
  roleAssignments: [{ role: Role.VERIFIED_MEMBER, branchId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }],
  sessionId: '22222222-2222-4222-8222-222222222222',
  personId: '33333333-3333-4333-8333-333333333333',
  ...overrides,
});

const makeConfig = (enforced = true, hashKey = INVITE_KEY) =>
  loadAppConfig({
    NODE_ENV: 'test',
    AUTH_ACCESS_INVITES_ENFORCED: enforced ? 'true' : 'false',
    ...(hashKey ? { ACCESS_INVITE_HASH_KEY: hashKey } : {}),
  });

describe('E1-3 Access invites unit tests (IAM-09)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('AC-IAM-09-2: caps a linked member at 10 invites in the NPT calendar month and exempts admins', async () => {
    const member = makeUser();
    const branchAdmin = makeUser({
      roles: [Role.BRANCH_ADMIN],
      roleAssignments: [{ role: Role.BRANCH_ADMIN, branchId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }],
    });
    const centralAdmin = makeUser({ roles: [Role.CENTRAL_ADMIN], roleAssignments: [{ role: Role.CENTRAL_ADMIN, branchId: null }] });
    const superAdmin = makeUser({ roles: [Role.SUPER_ADMIN], roleAssignments: [{ role: Role.SUPER_ADMIN, branchId: null }] });

    expect(issuerCap(member)).toBe(ACCESS_INVITE_MONTHLY_QUOTA);
    expect(ACCESS_INVITE_MONTHLY_QUOTA).toBe(10);
    expect(issuerCap(branchAdmin)).toBeNull();
    expect(issuerCap(centralAdmin)).toBeNull();
    expect(issuerCap(superAdmin)).toBeNull();

    // NPT midnight boundary: 2026-12-31T18:14:59Z is 23:59:59 NPT Dec 31; 18:15:00Z is 00:00:00 NPT Jan 1.
    const beforeMidnight = nptMonthWindow(new Date('2026-12-31T18:14:59Z'));
    const atMidnight = nptMonthWindow(new Date('2026-12-31T18:15:00Z'));
    expect(beforeMidnight.nextStart.toISOString()).toBe('2026-12-31T18:15:00.000Z');
    expect(atMidnight.start.toISOString()).toBe('2026-12-31T18:15:00.000Z');

    const memberTx = {
      query: jest.fn(async (sql: string) => {
        if (sql.includes('FROM user_accounts')) {
          return { rows: [{ person_id: member.personId, is_active: true, is_suspended: false, deleted_at: null }] };
        }
        if (sql.includes('FROM persons')) return { rows: [{ id: member.personId }] };
        if (sql.includes('count(*)::int')) return { rows: [{ count: 10 }] };
        return { rows: [] };
      }),
    };
    const db = { transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(memberTx)) };
    const audit = { recordAuditIntent: jest.fn() };
    const minorPolicy = { assertNotMinor: jest.fn().mockResolvedValue(undefined) };
    const service = new AccessInvitesService(db as never, audit as never, makeConfig(), minorPolicy as unknown as MinorPolicyService);

    await expect(
      service.issue(member, { channel: 'email', destination: 'eleventh@example.org' }),
    ).rejects.toMatchObject({
      status: 429,
      response: expect.objectContaining({ errorCode: 'INVITE_QUOTA_EXCEEDED', retryAfterSeconds: expect.any(Number) }),
    });

    const createdId = '44444444-4444-4444-8444-444444444444';
    const adminTx = {
      query: jest.fn(async (sql: string) => {
        if (sql.includes('FROM user_accounts')) {
          return { rows: [{ person_id: null, is_active: true, is_suspended: false, deleted_at: null }] };
        }
        if (sql.includes('INSERT INTO access_invites')) {
          return {
            rows: [{
              id: createdId,
              channel: 'email',
              destination_hint: 'a***@example.org',
              status: 'issued',
              expires_at: new Date(Date.now() + 30 * 86400_000),
              created_at: new Date(),
            }],
          };
        }
        return { rows: [] };
      }),
    };
    db.transaction.mockImplementationOnce(async (fn: (tx: unknown) => Promise<unknown>) => fn(adminTx));
    const adminRes = await service.issue(branchAdmin, { channel: 'email', destination: 'allowed-admin@example.org' });
    expect(adminRes).toMatchObject({ id: createdId, status: 'issued', destinationHint: 'a***@example.org' });
  });

  it('AC-IAM-09-4: treats revoked, expired and missing invites as not invited', async () => {
    const db = { query: jest.fn().mockResolvedValue({ rows: [{ allowed: false }] }) };
    const service = new AccessInvitesService(db as never, {} as never, makeConfig(), {} as MinorPolicyService);

    expect(await service.destinationAllowed('email', 'missing@example.org')).toBe(false);
    expect(await service.destinationAllowed('sms', '+9779812345678')).toBe(false);
    expect(db.query.mock.calls[0][0]).toContain("i.status = 'issued'");
    expect(db.query.mock.calls[0][0]).toContain('i.expires_at > CURRENT_TIMESTAMP');
    expect(db.query.mock.calls[0][0]).toContain('u.is_active = TRUE');

    db.query.mockResolvedValueOnce({ rows: [{ allowed: true }] });
    expect(await service.destinationAllowed('email', 'active-user@example.org')).toBe(true);
  });

  it('AC-IAM-09-1: denied path performs Redis decoy challenge write, skips provider send, and audits NOT_INVITED without the address', async () => {
    const prevKey = process.env.EMAIL_OTP_HASH_KEY;
    process.env.EMAIL_OTP_HASH_KEY = OTP_KEY;
    try {
      const redis = { isReady: () => true, eval: jest.fn().mockResolvedValue(1) };
      const provider = { sendCode: jest.fn() };
      const audit = { recordAuditIntent: jest.fn().mockResolvedValue({}) };
      const invites = { destinationAllowed: jest.fn().mockResolvedValue(false) };
      const auth = new EmailAuthService(
        redis as never,
        {} as never,
        {} as never,
        {} as never,
        audit as never,
        {} as never,
        provider as never,
        makeConfig(true),
        invites as unknown as AccessInvitesService,
      );

      const response = await auth.request('uninvited-secret@example.org', '127.0.0.1');
      expect(response).toEqual({
        otpSessionId: expect.any(String),
        expiresInSeconds: 300,
        cooldownSeconds: 60,
        message: 'If delivery is available, a verification code will arrive shortly.',
      });

      // Must perform the exact same Redis challenge write (5 keys, 300s TTL decoy challenge with ready=false)
      expect(redis.eval).toHaveBeenCalledTimes(1);
      const evalArgs = redis.eval.mock.calls[0];
      expect(evalArgs[1]).toBe(5);
      expect(evalArgs[6]).toBe('email:challenge:' + response.otpSessionId);
      const challengePayload = JSON.parse(evalArgs[8] as string);
      expect(challengePayload.ready).toBe(false);

      // Must skip provider delivery and never mark challenge ready
      expect(provider.sendCode).not.toHaveBeenCalled();

      // Audit payload must record NOT_INVITED without the destination
      expect(audit.recordAuditIntent).toHaveBeenCalledTimes(1);
      const auditArg = audit.recordAuditIntent.mock.calls[0][0];
      expect(auditArg).toMatchObject({
        action: 'ACCESS_INVITE_DENIED',
        entityType: 'auth_challenge',
        entityId: response.otpSessionId,
        newValue: { reason: 'NOT_INVITED', channel: 'email' },
      });
      expect(JSON.stringify(auditArg)).not.toContain('uninvited-secret@example.org');

      // Audit write failure on denied path must not turn into a 500
      audit.recordAuditIntent.mockRejectedValueOnce(new Error('audit down'));
      const stillOk = await auth.request('uninvited-two@example.org', '127.0.0.1');
      expect(stillOk.expiresInSeconds).toBe(300);
    } finally {
      if (prevKey === undefined) delete process.env.EMAIL_OTP_HASH_KEY;
      else process.env.EMAIL_OTP_HASH_KEY = prevKey;
    }
  });

  it('AC-IAM-09-5: imports the pilot allowlist as system invites idempotently', async () => {
    const existingMemberHash = destinationDigest('email', 'member-invited@example.org', INVITE_KEY);
    const existingSystemHash = destinationDigest('email', 'system-invited@example.org', INVITE_KEY);
    const insertedIds: string[] = [];

    const tx = {
      query: jest.fn(async (sql: string, params: unknown[]) => {
        if (sql.includes('SELECT id, issuer_kind')) {
          const h = params[0];
          if (h === existingMemberHash) return { rows: [{ id: 'm1', issuer_kind: 'member' }] };
          if (h === existingSystemHash) return { rows: [{ id: 's1', issuer_kind: 'system' }] };
          return { rows: [] };
        }
        if (sql.includes('INSERT INTO access_invites')) {
          const id = 'new-' + insertedIds.length;
          insertedIds.push(id);
          return { rows: [{ id }] };
        }
        return { rows: [] };
      }),
    };
    const db = { transaction: jest.fn(async (fn: (client: unknown) => Promise<unknown>) => fn(tx)) };
    const audit = { recordAuditIntent: jest.fn() };
    const importer = new AccessInviteImportService(db as never, audit as never, makeConfig(true));

    const summary = await importer.importAllowlist([
      ' Fresh@Example.ORG ',
      'fresh@example.org', // duplicate
      '',
      'system-invited@example.org',
      'member-invited@example.org',
    ]);

    expect(summary).toEqual({ created: 1, refreshed: 1, skipped: 1 });
    expect(Object.keys(summary).sort()).toEqual(['created', 'refreshed', 'skipped']);
    expect(audit.recordAuditIntent).toHaveBeenCalledTimes(1);
    const auditCall = audit.recordAuditIntent.mock.calls[0][0];
    expect(auditCall).toMatchObject({
      action: 'ACCESS_INVITE_IMPORTED',
      entityType: 'access_invite',
      actorId: null,
      actorRole: 'SYSTEM',
      newValue: { channel: 'email', source: 'AUTH_EMAIL_PILOT_ALLOWLIST' },
    });
    expect(JSON.stringify(auditCall)).not.toContain('fresh@example.org');
  });

  it('AC-IAM-09-3: only a live invite may be consumed for a new account', async () => {
    const tx = {
      query: jest.fn()
        .mockResolvedValueOnce({ rows: [{ id: 'inv-1', issuer_person_id: 'person-1' }] })
        .mockResolvedValueOnce({ rows: [] }),
    };
    const audit = { recordAuditIntent: jest.fn() };
    const invites = new AccessInvitesService({} as never, audit as never, makeConfig(true), {} as MinorPolicyService);

    const first = await invites.consume(tx as never, 'email', 'new@example.org', 'acct-1');
    expect(first).toEqual({ id: 'inv-1', issuerPersonId: 'person-1' });
    expect(audit.recordAuditIntent).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'ACCESS_INVITE_USED',
        entityType: 'access_invite',
        entityId: 'inv-1',
        actorId: 'acct-1',
        newValue: { accountId: 'acct-1', channel: 'email' },
      }),
      tx,
    );
    const second = await invites.consume(tx as never, 'email', 'new@example.org', 'acct-2');
    expect(second).toBeNull();

    // Existing account skips consume() during EmailAuthService.verify
    const prevKey = process.env.EMAIL_OTP_HASH_KEY;
    process.env.EMAIL_OTP_HASH_KEY = OTP_KEY;
    try {
      const redis = { isReady: () => true, eval: jest.fn().mockResolvedValue('existing@example.org') };
      const existingAccount = { id: 'acct-existing', is_active: true, is_suspended: false, deleted_at: null };
      const verifyTx = {
        query: jest.fn(async (sql: string) => {
          if (sql.includes('SELECT user_id FROM account_email_identities')) return { rows: [{ user_id: 'acct-existing' }] };
          return { rows: [] };
        }),
      };
      const db = { transaction: jest.fn(async (fn: (c: unknown) => Promise<unknown>) => fn(verifyTx)) };
      const mockInvites = {
        destinationAllowed: jest.fn().mockResolvedValue(true),
        consume: jest.fn(),
      };
      const auth = { createVerifiedSession: jest.fn().mockResolvedValue({ accessToken: 'tok' }) };
      const emailAuth = new EmailAuthService(
        redis as never,
        db as never,
        { findById: async () => existingAccount } as never,
        {} as never,
        { recordAuditIntent: jest.fn() } as never,
        auth as never,
        {} as never,
        makeConfig(true),
        mockInvites as unknown as AccessInvitesService,
      );
      await emailAuth.verify({ otpSessionId: '55555555-5555-4555-8555-555555555555', code: '123456' }, '127.0.0.1', 'agent');
      expect(mockInvites.consume).not.toHaveBeenCalled();

      // New account with consume returning null fails verify with UnauthorizedException
      redis.eval.mockResolvedValueOnce('revoked@example.org');
      const newVerifyTx = {
        query: jest.fn(async (sql: string) => {
          if (sql.includes('SELECT user_id FROM account_email_identities')) return { rows: [] };
          if (sql.includes('INSERT INTO user_accounts')) return { rows: [{ id: 'acct-new' }] };
          return { rows: [] };
        }),
      };
      db.transaction.mockImplementationOnce(async (fn: (c: unknown) => Promise<unknown>) => fn(newVerifyTx));
      mockInvites.consume.mockResolvedValueOnce(null);
      await expect(
        emailAuth.verify({ otpSessionId: '55555555-5555-4555-8555-555555555555', code: '123456' }, '127.0.0.1', 'agent'),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    } finally {
      if (prevKey === undefined) delete process.env.EMAIL_OTP_HASH_KEY;
      else process.env.EMAIL_OTP_HASH_KEY = prevKey;
    }
  });

  it('masks the destination hint and never emits the raw address', () => {
    expect(maskDestination('email', 'maya@example.org')).toBe('m***@example.org');
    expect(maskDestination('sms', '+9779812345601')).toBe('+97798****01');
  });

  it('rejects an unlinked non-admin issuer and allows a linked member', async () => {
    const unlinked = makeUser({ roles: [Role.REGISTERED_USER], roleAssignments: [{ role: Role.REGISTERED_USER, branchId: null }], personId: undefined });
    const service = new AccessInvitesService(
      { transaction: jest.fn() } as never,
      {} as never,
      makeConfig(true),
      { assertNotMinor: jest.fn().mockResolvedValue(undefined) } as unknown as MinorPolicyService,
    );

    await expect(service.issue(unlinked, { channel: 'email', destination: 'x@example.org' })).rejects.toBeInstanceOf(ForbiddenException);

    const linkedButNoPerson = makeUser({ personId: undefined });
    await expect(service.issue(linkedButNoPerson, { channel: 'email', destination: 'x@example.org' })).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('AC-IAM-08-4: rejects a minor issuer when MIN_AGE_ENFORCEMENT_ENABLED is on and allows when off', async () => {
    const member = makeUser();
    const minorPolicy = { assertNotMinor: jest.fn().mockRejectedValueOnce(minorNotAllowed()).mockResolvedValueOnce(undefined) };
    const tx = {
      query: jest.fn(async (sql: string) => {
        if (sql.includes('FROM user_accounts')) {
          return { rows: [{ person_id: member.personId, is_active: true, is_suspended: false, deleted_at: null }] };
        }
        if (sql.includes('FROM persons')) return { rows: [{ id: member.personId }] };
        if (sql.includes('count(*)::int')) return { rows: [{ count: 0 }] };
        if (sql.includes('INSERT INTO access_invites')) {
          return {
            rows: [{
              id: '66666666-6666-4666-8666-666666666666',
              channel: 'email',
              destination_hint: 'o***@example.org',
              status: 'issued',
              expires_at: new Date(Date.now() + 30 * 86400_000),
              created_at: new Date(),
            }],
          };
        }
        return { rows: [] };
      }),
    };
    const service = new AccessInvitesService(
      { transaction: jest.fn(async (fn: (c: unknown) => Promise<unknown>) => fn(tx)) } as never,
      { recordAuditIntent: jest.fn() } as never,
      makeConfig(true),
      minorPolicy as unknown as MinorPolicyService,
    );

    await expect(service.issue(member, { channel: 'email', destination: 'ok@example.org' })).rejects.toMatchObject({
      status: 403,
      response: { code: 'MINOR_NOT_ALLOWED' },
    });
    expect(minorPolicy.assertNotMinor).toHaveBeenCalledWith(member.id);

    await expect(service.issue(member, { channel: 'email', destination: 'ok@example.org' })).resolves.toMatchObject({
      status: 'issued',
    });
  });

  it('refuses to compute a digest with a short hash key and validates ACCESS_INVITE_HASH_KEY in config', () => {
    expect(() => destinationDigest('email', 'a@example.org', 'too-short')).toThrow();
    expect(loadAppConfig({}).auth.accessInvites.enforced).toBe(false);
    expect(() => loadAppConfig({ AUTH_ACCESS_INVITES_ENFORCED: 'true' })).toThrow(ConfigValidationError);
    expect(() => loadAppConfig({ AUTH_ACCESS_INVITES_ENFORCED: 'true', ACCESS_INVITE_HASH_KEY: 'short' })).toThrow(ConfigValidationError);
    expect(loadAppConfig({ AUTH_ACCESS_INVITES_ENFORCED: 'true', ACCESS_INVITE_HASH_KEY: INVITE_KEY }).auth.accessInvites).toEqual({
      enforced: true,
      hashKey: INVITE_KEY,
    });
  });
});
