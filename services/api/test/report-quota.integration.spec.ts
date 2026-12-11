import { createDisposableDatabase, DisposableDatabase, assertDatabaseIsolation } from './helpers/disposable-db';
import { assertReportQuota, REPORT_QUOTA_PER_HOUR } from '../src/common/abuse/report-quota';

// MSG-07: report quota per member per hour, across report kinds, independent of IP.
describe('report quota (PostgreSQL)', () => {
  let iso: DisposableDatabase; let busy: string; let other: string;
  const user = async (phone: string) => (await iso.client.query(
    'INSERT INTO user_accounts(phone_number,is_phone_verified) VALUES($1,true) RETURNING id', [phone])).rows[0].id as string;
  beforeAll(async () => {
    iso = await createDisposableDatabase('report_quota'); await assertDatabaseIsolation(iso.client, iso.dbName);
    busy = await user('+9779847888801'); other = await user('+9779847888802');
    for (let i = 0; i < REPORT_QUOTA_PER_HOUR; i++) {
      const post = (await iso.client.query("INSERT INTO community_posts(author_user_id,content,title) VALUES($1,'Fictional post','Fictional') RETURNING id", [other])).rows[0].id;
      await iso.client.query("INSERT INTO community_reports(post_id,reporter_user_id,reason) VALUES($1,$2,'Fictional reason')", [post, busy]);
    }
  }, 90000);
  afterAll(async () => { if (iso) await iso.drop(); });
  const inTx = async (fn: () => Promise<void>) => { await iso.client.query('BEGIN'); try { await fn(); } finally { await iso.client.query('ROLLBACK'); } };

  it('refuses the next report once the hourly quota is used, without affecting other members', async () => {
    await inTx(async () => { await expect(assertReportQuota(iso.client, busy)).rejects.toMatchObject({ status: 429 }); });
    await inTx(async () => { await expect(assertReportQuota(iso.client, other)).resolves.toBeUndefined(); });
  });

  it('only counts the last hour', async () => {
    await iso.client.query("UPDATE community_reports SET created_at = now() - interval '2 hours' WHERE reporter_user_id=$1", [busy]);
    await inTx(async () => { await expect(assertReportQuota(iso.client, busy)).resolves.toBeUndefined(); });
  });
});
