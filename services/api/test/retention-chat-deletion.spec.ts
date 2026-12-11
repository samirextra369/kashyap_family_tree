import { RetentionService } from '../src/modules/retention';
import { CHAT_DELETION_KEYS, CHAT_ELIGIBLE, CHAT_HELD } from '../src/modules/retention/retention.chat-deletion';

const make = (purgeEnabled: boolean) => {
  const query = jest.fn(async (sql: string, _p?: unknown[]) => (/count\(\*\)/.test(sql) ? { rows: [{ n: '2' }] } : { rows: [], rowCount: 0 }));
  const db = { query, transaction: async (cb: any) => cb({ query }), getIsMemoryDb: () => false } as any;
  return { query, svc: new RetentionService(db, { retention: { purgeEnabled } } as any) };
};

describe('R1-11 chat deletion retention (MSG-08)', () => {
  it('dry run reports counts and writes nothing to chat tables', async () => {
    const { svc, query } = make(false);
    const counts = await svc.dryRun(new Date('2026-12-01T00:00:00Z'));
    for (const k of CHAT_DELETION_KEYS) expect(counts[k]).toBe(2);
    const sqls = query.mock.calls.map((c) => String(c[0]));
    expect(sqls.filter((s) => /^\s*(DELETE|UPDATE)\b/i.test(s))).toEqual([]);
  });

  it('eligibility needs both sides deleted or a group closed 90 days ago, and honours holds', () => {
    expect(CHAT_ELIGIBLE).toMatch(/conversation_deleted_at/);
    expect(CHAT_ELIGIBLE).toMatch(/interval '90 days'/);
    expect(CHAT_ELIGIBLE).toMatch(/NOT \(\s*EXISTS \(SELECT 1 FROM chat_message_reports/);
    expect(CHAT_HELD).toMatch(/r\.status = 'OPEN'/);
    expect(CHAT_HELD).toMatch(/LEGAL_HOLD/);
  });

  it('purge with nothing eligible deletes nothing', async () => {
    const { svc, query } = make(true);
    const counts = await svc.purge();
    expect(counts.chat_conversations_deleted).toBe(0);
    expect(query.mock.calls.map((c) => String(c[0])).filter((s) => /DELETE FROM chat_(messages|conversations|message_|calls|call_)/.test(s))).toEqual([]);
  });
});
