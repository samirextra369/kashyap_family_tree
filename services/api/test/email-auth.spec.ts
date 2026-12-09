import { BrevoEmailProvider, CaptureEmailProvider } from '../src/modules/auth/email/email-provider';
import { EmailAuthService, normalizeEmail } from '../src/modules/auth/email/email-auth.service';
import { loadAppConfig } from '../src/platform/config/app-config';

describe('Email identity and delivery boundaries', () => {
  afterEach(() => { jest.restoreAllMocks(); delete process.env.EMAIL_API_KEY; delete process.env.EMAIL_SENDER; });

  it('suppresses uninvited delivery and rejects challenges for removed invitees', async () => {
    const env = process.env;
    process.env = {...env, AUTH_EMAIL_PILOT_ENABLED: 'true',
      AUTH_EMAIL_PILOT_ALLOWLIST: ' Member@EXAMPLE.ORG ', EMAIL_OTP_HASH_KEY: 'x'.repeat(32)};
    try {
      const redis = {isReady: () => true, eval: jest.fn().mockResolvedValue(1)};
      const provider = {sendCode: jest.fn()};
      const audit = {recordAuditIntent: jest.fn()};
      const db = {transaction: jest.fn()};
      const auth = new EmailAuthService(redis as any, db as any, {} as any,
        {} as any, audit as any, {} as any, provider as any);
      const denied = await auth.request('uninvited@example.org', 'test');
      expect(denied).toMatchObject({expiresInSeconds: 300, cooldownSeconds: 60});
      expect(redis.eval).not.toHaveBeenCalled();
      expect(provider.sendCode).not.toHaveBeenCalled();
      await auth.request('member@example.org', 'test');
      expect(provider.sendCode).toHaveBeenCalledWith('member@example.org', expect.stringMatching(/^\d{6}$/), expect.any(String));
      delete process.env.AUTH_EMAIL_PILOT_ALLOWLIST;
      redis.eval.mockResolvedValueOnce('member@example.org');
      await expect(auth.verify({otpSessionId: denied.otpSessionId, code: '123456'} as any, 'test', 'test'))
        .rejects.toThrow('Invalid or expired verification code');
      expect(db.transaction).not.toHaveBeenCalled();
    } finally {
      process.env = env;
    }
  });

  it('AC-IAM-09-1: writes a decoy Redis challenge without provider delivery when access invites are enforced', async () => {
    const env = process.env;
    process.env = { ...env, EMAIL_OTP_HASH_KEY: 'x'.repeat(32) };
    try {
      const redis = { isReady: () => true, eval: jest.fn().mockResolvedValue(1) };
      const provider = { sendCode: jest.fn() };
      const audit = { recordAuditIntent: jest.fn().mockResolvedValue({}) };
      const invites = { destinationAllowed: jest.fn().mockResolvedValue(false) };
      const cfg = loadAppConfig({
        NODE_ENV: 'test',
        AUTH_ACCESS_INVITES_ENFORCED: 'true',
        ACCESS_INVITE_HASH_KEY: 'y'.repeat(32),
      });
      const auth = new EmailAuthService(
        redis as any,
        {} as any,
        {} as any,
        {} as any,
        audit as any,
        {} as any,
        provider as any,
        cfg,
        invites as any,
      );
      const denied = await auth.request('uninvited@example.org', 'test');
      expect(denied).toMatchObject({ expiresInSeconds: 300, cooldownSeconds: 60 });
      expect(redis.eval).toHaveBeenCalledTimes(1);
      expect(provider.sendCode).not.toHaveBeenCalled();
      expect(audit.recordAuditIntent).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'ACCESS_INVITE_DENIED',
          entityId: denied.otpSessionId,
          newValue: { reason: 'NOT_INVITED', channel: 'email' },
        }),
      );
    } finally {
      process.env = env;
    }
  });

  it('AC-IAM-09-1: invited and uninvited requests both return without waiting for the email provider (no timing oracle)', async () => {
    const env = process.env;
    process.env = { ...env, EMAIL_OTP_HASH_KEY: 'x'.repeat(32) };
    try {
      const redis = { isReady: () => true, eval: jest.fn().mockResolvedValue(1) };
      // A provider that never answers: awaiting it on the invited path would hang the request.
      const provider = { sendCode: jest.fn(() => new Promise<void>(() => undefined)) };
      const audit = { recordAuditIntent: jest.fn().mockResolvedValue({}) };
      const invites = { destinationAllowed: jest.fn(async (_c: string, email: string) => email === 'invited@example.org') };
      const cfg = loadAppConfig({ NODE_ENV: 'test', AUTH_ACCESS_INVITES_ENFORCED: 'true', ACCESS_INVITE_HASH_KEY: 'y'.repeat(32) });
      const auth = new EmailAuthService(redis as any, {} as any, {} as any, {} as any, audit as any, {} as any, provider as any, cfg, invites as any);
      const settle = <T>(p: Promise<T>) => Promise.race([p.then(() => 'returned'), new Promise(r => setTimeout(() => r('hung'), 200))]);
      expect(await settle(auth.request('invited@example.org', 'test'))).toBe('returned');
      expect(await settle(auth.request('stranger@example.org', 'test'))).toBe('returned');
      expect(provider.sendCode).toHaveBeenCalledTimes(1);
      // Same number of Redis round trips on both paths before the response.
      expect(redis.eval).toHaveBeenCalledTimes(2);
    } finally {
      process.env = env;
    }
  });

  it('removes the challenge and records the failure when background delivery fails', async () => {
    const env = process.env;
    process.env = { ...env, EMAIL_OTP_HASH_KEY: 'x'.repeat(32) };
    try {
      const redis = { isReady: () => true, eval: jest.fn().mockResolvedValue(1) };
      const provider = { sendCode: jest.fn().mockRejectedValue(new Error('provider down')) };
      const audit = { recordAuditIntent: jest.fn().mockResolvedValue({}) };
      const invites = { destinationAllowed: jest.fn().mockResolvedValue(true) };
      const cfg = loadAppConfig({ NODE_ENV: 'test', AUTH_ACCESS_INVITES_ENFORCED: 'true', ACCESS_INVITE_HASH_KEY: 'y'.repeat(32) });
      const auth = new EmailAuthService(redis as any, {} as any, {} as any, {} as any, audit as any, {} as any, provider as any, cfg, invites as any);
      const res = await auth.request('invited@example.org', 'test');
      expect(res).toMatchObject({ expiresInSeconds: 300, cooldownSeconds: 60 });
      await new Promise(r => setImmediate(r));
      expect(redis.eval).toHaveBeenLastCalledWith(expect.stringContaining('DEL'), 1, 'email:challenge:' + res.otpSessionId);
      expect(audit.recordAuditIntent).toHaveBeenCalledWith(expect.objectContaining({ action: 'EMAIL_DELIVERY_FAILED' }));
    } finally {
      process.env = env;
    }
  });

  it('normalizes case and whitespace, preserving plus and dotted mailbox identity', () => {
    expect(normalizeEmail('  Member.Name+tree@EXAMPLE.ORG ')).toBe('member.name+tree@example.org');
    expect(normalizeEmail('membername@example.org')).not.toBe(normalizeEmail('member.name@example.org'));
  });

  it.each(['a@', 'a\nb@example.org', 'é@example.org', 'a@example.org\r\nBcc: victim@example.org'])('rejects invalid mailbox %p', email => {
    expect(() => normalizeEmail(email)).toThrow();
  });

  it('does not send with absent provider configuration', async () => {
    const fetcher = jest.spyOn(global, 'fetch');
    await expect(new BrevoEmailProvider().sendCode('member@example.org', '123456', 'test')).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('uses the official provider endpoint with a bounded timeout and masks failure details', async () => {
    process.env.EMAIL_API_KEY = 'synthetic-api-key';
    process.env.EMAIL_SENDER = 'login@example.org';
    const fetcher = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: false } as Response);
    await expect(new BrevoEmailProvider().sendCode('member@example.org', '123456', 'test')).rejects.toThrow('Email delivery is unavailable');
    expect(fetcher.mock.calls[0][0]).toBe('https://api.brevo.com/v3/smtp/email');
    expect(fetcher.mock.calls[0][1]?.signal).toBeDefined();
  });

  it('disables capture in production', async () => {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      await expect(new CaptureEmailProvider().sendCode('member@example.org', '123456')).rejects.toThrow();
    } finally { process.env.NODE_ENV = previous; }
  });
});
