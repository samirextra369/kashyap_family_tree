import { RetentionService } from '../src/modules/retention';
import { GAP_COUNT_SQL, GAP_KEYS, REMOVED_POST_ELIGIBLE } from '../src/modules/retention/retention.gaps';
import { CHAT_DELETION_KEYS } from '../src/modules/retention/retention.chat-deletion';
import { EVIDENCE_COUNT_SQL, EVIDENCE_KEYS } from '../src/modules/retention/retention.evidence';
import { RETENTION_CATEGORIES } from '../src/modules/retention/retention.categories';

const make = (purgeEnabled: boolean, rowCount = 0) => {
  const query = jest.fn(async (sql: string, _p?: unknown[]) => (/count\(\*\)/.test(sql) ? { rows: [{ n: '3' }] } : { rows: [], rowCount }));
  const db = { query, transaction: async (cb: any) => cb({ query }), getIsMemoryDb: () => false } as any;
  return { query, svc: new RetentionService(db, { retention: { purgeEnabled } } as any) };
};

describe('RetentionService (R1-2)', () => {
  it('dry run (default) only counts and records; never deletes or updates', async () => {
    const { svc, query } = make(false);
    const counts = await svc.tick(new Date('2026-12-01T00:00:00Z'));
    expect(Object.keys(counts)).toEqual([...RETENTION_CATEGORIES.map((c) => c.key), ...GAP_KEYS, ...CHAT_DELETION_KEYS, ...EVIDENCE_KEYS]);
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
    const writes = query.mock.calls.map((c) => String(c[0])).filter((s) => /^\s*(DELETE|UPDATE)\b/i.test(s) && !/chat_attachment_uploads/.test(s));
    expect(writes).toHaveLength(RETENTION_CATEGORIES.length);
    for (const w of writes) expect(w).toMatch(/LIMIT \$2 FOR UPDATE SKIP LOCKED/);
  });

  it('caps batches per category', async () => {
    const { svc, query } = make(true, 500);
    await svc.purge();
    const writes = query.mock.calls.filter((c) => /^\s*(DELETE|UPDATE)\b/i.test(String(c[0])) && !/chat_attachment_uploads/.test(String(c[0])));
    expect(writes).toHaveLength(RETENTION_CATEGORIES.length * 10);
  });

  it('never targets genealogy, audit or other out-of-schedule tables', () => {
    const forbidden = /^(persons|person_names|parent_links|spouse_links|audit_outbox|audit_logs|user_accounts)$/;
    for (const c of RETENTION_CATEGORIES) expect(c.table).not.toMatch(forbidden);
  });

  describe('R1-9 gap categories', () => {
    it('dry run issues only SELECT/INSERT retention_runs for the gap categories', async () => {
      const { svc, query } = make(false);
      const counts = await svc.dryRun(new Date('2026-12-01T00:00:00Z'));
      for (const k of GAP_KEYS) expect(counts[k]).toBe(3);
      const sqls = query.mock.calls.map((c) => String(c[0]));
      expect(sqls.filter((s) => /community_posts|chat_attachment_uploads|media_assets|media_deletion_queue/.test(s) && /^\s*(DELETE|UPDATE|INSERT)\b/i.test(s))).toEqual([]);
    });

    it('post eligibility holds open cases, recent moderation evidence and legal-hold media, and never targets genealogy/audit', () => {
      for (const t of ['community_reports', 'community_post_appeals', 'community_escalations', 'community_moderation_decisions', 'community_comment_reports', 'LEGAL_HOLD']) {
        expect(REMOVED_POST_ELIGIBLE).toContain(t);
      }
      expect(REMOVED_POST_ELIGIBLE).toContain("interval '180 days'");
      const all = Object.values(GAP_COUNT_SQL).join(' ');
      expect(all).not.toMatch(/persons|parent_links|spouse_links|audit_outbox/);
    });

    it('purge deletes post dependents inside a transaction and queues media instead of deleting bytes', async () => {
      const calls: string[] = [];
      const query = jest.fn(async (sql: string) => {
        calls.push(sql);
        if (/count\(\*\)/.test(sql)) return { rows: [{ n: '0' }] };
        if (/SELECT p\.id FROM community_posts p/.test(sql)) return { rows: [{ id: '00000000-0000-4000-8000-000000000001' }], rowCount: 1 };
        if (/SELECT x AS a/.test(sql)) return { rows: [{ a: '00000000-0000-4000-8000-000000000002' }] };
        if (/UPDATE media_assets/.test(sql)) return { rows: [{ id: '00000000-0000-4000-8000-000000000002', storage_path: 'p/x' }], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      });
      const db = { query, transaction: async (cb: any) => cb({ query }), getIsMemoryDb: () => false } as any;
      const svc = new RetentionService(db, { retention: { purgeEnabled: true } } as any);
      const counts = await svc.purge();
      expect(counts.removed_community_posts).toBe(1);
      const q = calls.join('\n');
      expect(q).toMatch(/INSERT INTO media_deletion_queue/);
      expect(q).toMatch(/DELETE FROM community_posts WHERE id = \$1/);
      expect(q.indexOf('DELETE FROM community_moderation_decisions')).toBeLessThan(q.indexOf('DELETE FROM community_posts WHERE id'));
      expect(q.indexOf('DELETE FROM community_post_appeals')).toBeLessThan(q.indexOf('DELETE FROM community_moderation_decisions'));
    });
  });
});

describe('R1-10 evidence retention SQL shape', () => {
  it('counts only; keeps legal hold, open disputes and undecided requests out; purge never deletes rows', async () => {
    expect(EVIDENCE_COUNT_SQL).toMatch(/^WITH ev AS/);
    expect(EVIDENCE_COUNT_SQL).toMatch(/retention_status = 'ACTIVE'/);
    expect(EVIDENCE_COUNT_SQL).toMatch(/interval '2 years'/);
    expect(EVIDENCE_COUNT_SQL).toMatch(/claim_disputes/);
    expect(EVIDENCE_COUNT_SQL).not.toMatch(/\b(DELETE|UPDATE)\b/);
    const { svc, query } = make(true, 0);
    await svc.purge(new Date('2026-12-01T00:00:00Z'));
    const sqls = query.mock.calls.map((c) => String(c[0]));
    expect(sqls.some((s) => /DELETE FROM (claim_evidence_attachments|change_request_evidence_attachments|media_assets)/.test(s))).toBe(false);
  });
});
