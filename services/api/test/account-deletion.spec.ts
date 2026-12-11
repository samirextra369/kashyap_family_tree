import { AccountDeletionService } from '../src/modules/profile/account-deletion.service';
import { ACCOUNT_DELETION_GRACE_DAYS, ProfileService } from '../src/modules/profile/profile.service';
import * as crypto from 'crypto';

const userId = '11111111-1111-4111-8111-111111111111';

describe('account deletion state transitions (PRF-09)', () => {
  it('schedules after a valid OTP and removes nothing yet', async () => {
    const salt = 's';
    const otp = '123456';
    const sql: string[] = [];
    const client = {
      query: jest.fn(async (text: string) => {
        sql.push(text);
        if (text.includes('FROM auth_challenges')) {
          return { rows: [{ id: 'c1', salt, attempts: 0, max_attempts: 5, consumed_at: null,
            expires_at: new Date(Date.now() + 60000), code_hash: crypto.createHash('sha256').update(otp + salt).digest('hex') }] };
        }
        if (text.includes('FROM user_accounts')) return { rows: [{ id: userId, deleted_at: null, deletion_requested_at: null, deletion_effective_at: null }] };
        return { rows: [], rowCount: 0 };
      }),
    };
    const db = { transaction: async (fn: (c: unknown) => unknown) => fn(client) };
    const audit = { recordAuditIntent: jest.fn() };
    const service = new ProfileService(db as never, {} as never, {} as never, {} as never, audit as never, {} as never);
    const result = await service.deleteAccount(userId, { otp });
    expect(result).toMatchObject({ success: true, scheduled: true, genealogyPreserved: true });
    expect(new Date(result.deletionEffectiveAt!).getTime() - new Date(result.deletedAt).getTime())
      .toBe(ACCOUNT_DELETION_GRACE_DAYS * 86400000);
    expect(sql.some((t) => /UPDATE persons|DELETE FROM account_email_identities|deleted_at = NOW/.test(t))).toBe(false);
    expect(audit.recordAuditIntent).toHaveBeenCalledWith(expect.objectContaining({ action: 'ACCOUNT_DELETION_REQUESTED' }), client);
  });

  it('keeps the original dates when a request repeats during the grace period', async () => {
    const requested = new Date(Date.now() - 5 * 86400000);
    const effective = new Date(requested.getTime() + 30 * 86400000);
    const updates: string[] = [];
    const client = {
      query: jest.fn(async (text: string) => {
        if (text.includes('FROM auth_challenges')) {
          return { rows: [{ id: 'c1', salt: 's', attempts: 0, max_attempts: 5, consumed_at: null, expires_at: new Date(Date.now() + 60000),
            code_hash: crypto.createHash('sha256').update('123456s').digest('hex') }] };
        }
        if (text.includes('FROM user_accounts')) return { rows: [{ id: userId, deleted_at: null, deletion_requested_at: requested, deletion_effective_at: effective }] };
        if (text.includes('deletion_requested_at=$2')) updates.push(text);
        return { rows: [] };
      }),
    };
    const audit = { recordAuditIntent: jest.fn() };
    const service = new ProfileService({ transaction: async (fn: (c: unknown) => unknown) => fn(client) } as never, {} as never, {} as never, {} as never, audit as never, {} as never);
    const result = await service.deleteAccount(userId, { otp: '123456' });
    expect(result.deletionEffectiveAt).toBe(effective.toISOString());
    expect(updates).toHaveLength(0);
    expect(audit.recordAuditIntent).not.toHaveBeenCalled();
  });

  it('counts a failing deletion as skipped, does not throw, and stops when no row progresses', async () => {
    const db = {
      query: jest.fn().mockResolvedValue({ rows: [{ id: userId }] }),
      transaction: jest.fn().mockRejectedValue(new Error('boom')),
    };
    const service = new AccountDeletionService(db as never, {} as never, {} as never);
    await expect(service.runDue(new Date())).resolves.toEqual({ completed: 0, skipped: 1 });
    expect(db.query).toHaveBeenCalledTimes(1);
  });

  it('skips a row another worker holds (SKIP LOCKED returned nothing)', async () => {
    const db = {
      query: jest.fn().mockResolvedValue({ rows: [{ id: userId }] }),
      transaction: jest.fn(async (fn: (c: unknown) => unknown) => fn({ query: async () => ({ rows: [] }) })),
    };
    const service = new AccountDeletionService(db as never, {} as never, {} as never);
    await expect(service.runDue(new Date())).resolves.toEqual({ completed: 0, skipped: 1 });
  });
});
