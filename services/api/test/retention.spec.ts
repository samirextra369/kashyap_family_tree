import { RetentionService } from '../src/modules/retention';
import { RETENTION_CATEGORIES } from '../src/modules/retention/retention.categories';

const make = (purgeEnabled: boolean, rowCount = 0) => {
  const query = jest.fn(async (sql: string, _p?: unknown[]) => (/count\(\*\)/.test(sql) ? { rows: [{ n: '3' }] } : { rows: [], rowCount }));
  const db = { query, getIsMemoryDb: () => false } as any;
  return { query, svc: new RetentionService(db, { retention: { purgeEnabled } } as any) };
};

describe('RetentionService (R1-2)', () => {
  it('dry run (default) only counts and records; never deletes or updates', async () => {
    const { svc, query } = make(false);
    const counts = await svc.tick(new Date('2026-12-01T00:00:00Z'));
    expect(Object.keys(counts)).toEqual(RETENTION_CATEGORIES.map((c) => c.key));
    expect(Object.values(counts).every((n) => n === 3)).toBe(true);
    const sqls = query.mock.calls.map((c) => String(c[0]));
    expect(sqls.some((s) => /^\s*(DELETE|UPDATE)\b/i.test(s))).toBe(false);
    expect(sqls.some((s) => /INSERT INTO retention_runs/.test(s))).toBe(true);
    expect(query.mock.calls.find((c) => /INSERT INTO retention_runs/.test(String(c[0])))![1]![0]).toBe('dry_run');
  });

  it('enabled run uses bounded SKIP LOCKED batches and stops on a short batch', async () => {
    const { svc, query } = make(true, 7);
    const counts = await svc.tick();
    expect(counts.sessions).toBe(7);
    const writes = query.mock.calls.map((c) => String(c[0])).filter((s) => /^\s*(DELETE|UPDATE)\b/i.test(s));
    expect(writes).toHaveLength(RETENTION_CATEGORIES.length);
    for (const w of writes) expect(w).toMatch(/LIMIT \$2 FOR UPDATE SKIP LOCKED/);
  });

  it('caps batches per category', async () => {
    const { svc, query } = make(true, 500);
    await svc.purge();
    const writes = query.mock.calls.filter((c) => /^\s*(DELETE|UPDATE)\b/i.test(String(c[0])));
    expect(writes).toHaveLength(RETENTION_CATEGORIES.length * 10);
  });

  it('never targets genealogy, audit or other out-of-schedule tables', () => {
    const forbidden = /^(persons|person_names|parent_links|spouse_links|audit_outbox|audit_logs|user_accounts)$/;
    for (const c of RETENTION_CATEGORIES) expect(c.table).not.toMatch(forbidden);
  });
});
