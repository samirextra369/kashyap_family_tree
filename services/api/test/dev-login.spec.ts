import { NotFoundException } from '@nestjs/common';
import { devLoginEnabled } from '../src/modules/auth/dev/dev-login.policy';
import { DevLoginService } from '../src/modules/auth/dev/dev-login.service';

describe('Dev login gate', () => {
  it('is off unless explicitly enabled', () => {
    expect(devLoginEnabled({ NODE_ENV: 'development' })).toBe(false);
    expect(devLoginEnabled({ NODE_ENV: 'development', AUTH_DEV_LOGIN_ENABLED: '1' })).toBe(false);
  });
  it('is allowed only in development and test', () => {
    expect(devLoginEnabled({ NODE_ENV: 'development', AUTH_DEV_LOGIN_ENABLED: 'true' })).toBe(true);
    expect(devLoginEnabled({ NODE_ENV: 'test', AUTH_DEV_LOGIN_ENABLED: 'true' })).toBe(true);
  });
  it('fails startup when enabled anywhere else, including an unset NODE_ENV', () => {
    for (const NODE_ENV of ['production', 'staging', undefined]) {
      expect(() => devLoginEnabled({ NODE_ENV, AUTH_DEV_LOGIN_ENABLED: 'true' })).toThrow('only allowed');
    }
  });
});

describe('DevLoginService', () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; });
  const deps = () => {
    const tx = { query: jest.fn(async (sql: string) =>
      sql.startsWith('SELECT user_id') ? { rows: [] } :
      sql.startsWith('INSERT INTO user_accounts') ? { rows: [{ id: 'acc-1' }] } : { rows: [] }) };
    return {
      tx,
      db: { transaction: jest.fn(async (fn: any) => fn(tx)) },
      users: { findById: jest.fn(async () => ({ id: 'acc-1', is_active: true, is_suspended: false })) },
      audit: { recordAuditIntent: jest.fn(async () => ({ id: 'a-1' })) },
      auth: { createVerifiedSession: jest.fn(async () => ({ accessToken: 't' })) },
    };
  };
  const make = (d: ReturnType<typeof deps>) =>
    new DevLoginService(d.db as any, d.users as any, d.audit as any, d.auth as any);

  it('refuses to construct in production when the flag is set', () => {
    process.env.NODE_ENV = 'production'; process.env.AUTH_DEV_LOGIN_ENABLED = 'true';
    expect(() => make(deps())).toThrow('only allowed');
  });
  it('returns 404 when disabled and touches nothing', async () => {
    process.env.NODE_ENV = 'development'; delete process.env.AUTH_DEV_LOGIN_ENABLED;
    const d = deps();
    await expect(make(d).login('dev.user@example.test', 'ip', 'ua')).rejects.toBeInstanceOf(NotFoundException);
    expect(d.db.transaction).not.toHaveBeenCalled();
  });
  it('creates the email identity, audits, and issues a normal session when enabled', async () => {
    process.env.NODE_ENV = 'development'; process.env.AUTH_DEV_LOGIN_ENABLED = 'true';
    const d = deps();
    await expect(make(d).login(' Dev.User@Example.test ', 'ip', 'ua')).resolves.toEqual({ accessToken: 't' });
    expect(d.tx.query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO account_email_identities'), ['dev.user@example.test', 'acc-1']);
    expect(d.audit.recordAuditIntent).toHaveBeenCalledWith(expect.objectContaining({ action: 'DEV_LOGIN', entityId: 'acc-1' }), d.tx);
    expect(d.auth.createVerifiedSession).toHaveBeenCalledTimes(1);
  });
});
