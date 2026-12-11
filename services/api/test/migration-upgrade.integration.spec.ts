import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { Client } from 'pg';
import { createDisposableDatabase, DisposableDatabase } from './helpers/disposable-db';
import { DatabaseService } from '../src/database/database.service';
import { MigrationService } from '../src/database/migration.service';

/**
 * D-1: the staging upgrade from the released r0-rc1 schema (migrations up to 096) to the current
 * branch, the rollback of every newer down migration, and re-running the migrator.
 * Fictional data only. Each test group uses its own disposable database.
 */
const MIGRATIONS_DIR = path.resolve(__dirname, '../../../database/migrations');
const R0_RC1_LEVEL = '096';

const allUpFiles = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql') && !f.endsWith('.down.sql')).sort();
const versionOf = (f: string) => f.split('_')[0];
const newerUpFiles = allUpFiles.filter((f) => versionOf(f) > R0_RC1_LEVEL);
const newerVersionsNewestFirst = newerUpFiles.map(versionOf).sort().reverse();
const downFileFor = (version: string) => {
  const file = fs.readdirSync(MIGRATIONS_DIR).find((f) => f.startsWith(`${version}_`) && f.endsWith('.down.sql'));
  if (!file) throw new Error(`No down migration for ${version}`);
  return file;
};
const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

const ID = {
  userA: '10000000-0000-4000-8000-000000000001',
  userB: '10000000-0000-4000-8000-000000000002',
  userC: '10000000-0000-4000-8000-000000000003',
  pGrand: '20000000-0000-4000-8000-000000000001',
  pParent: '20000000-0000-4000-8000-000000000002',
  pChild: '20000000-0000-4000-8000-000000000003',
  pLegacyBadDates: '20000000-0000-4000-8000-000000000004',
  pLegacyFuture: '20000000-0000-4000-8000-000000000005',
  conv: '30000000-0000-4000-8000-000000000001',
  msg: '30000000-0000-4000-8000-000000000002',
  post: '40000000-0000-4000-8000-000000000001',
  comment: '40000000-0000-4000-8000-000000000002',
};

/** Row counts of the seeded tables, used to prove nothing was lost or duplicated. */
const SEEDED_TABLES = [
  'user_accounts', 'user_sessions', 'persons', 'person_names', 'parent_links', 'profile_claims',
  'genealogy_change_requests', 'community_posts', 'community_comments', 'community_reports',
  'community_comment_reports', 'notification_dispatches', 'notification_preferences',
  'access_invites', 'link_requests', 'chat_conversations', 'chat_messages', 'chat_message_reports',
];

async function seed(client: Client, opts: { legacyOnlyRows: boolean }): Promise<void> {
  await client.query(
    `INSERT INTO user_accounts (id, phone_number, is_active) VALUES
       ($1, '+9779800000001', TRUE), ($2, '+9779800000002', TRUE), ($3, '+9779800000003', TRUE)`,
    [ID.userA, ID.userB, ID.userC],
  );
  await client.query(
    `INSERT INTO persons (id, generation, gender, living_status, birth_year_bs, birth_date_ad, death_date_ad) VALUES
       ($1, 1, 'MALE', 'DECEASED', 2000, '1943-05-01', '2015-03-01'),
       ($2, 2, 'FEMALE', 'LIVING', 2030, '1973-09-10', NULL),
       ($3, 3, 'MALE', 'LIVING', 2060, '2003-01-15', NULL)`,
    [ID.pGrand, ID.pParent, ID.pChild],
  );
  if (opts.legacyOnlyRows) {
    // Rows that were valid before 103 but would violate its rules: the upgrade must keep them
    // (the new date constraint is NOT VALID and the future-date trigger is not retroactive).
    await client.query(
      `INSERT INTO persons (id, generation, gender, living_status, birth_date_ad, death_date_ad) VALUES
         ($1, 2, 'MALE', 'DECEASED', '1980-06-01', '1970-01-01'),
         ($2, 3, 'FEMALE', 'LIVING', '2099-01-01', NULL)`,
      [ID.pLegacyBadDates, ID.pLegacyFuture],
    );
  }
  await client.query(
    `INSERT INTO person_names (person_id, language, first_name, last_name, full_name) VALUES
       ($1, 'en', 'Test', 'Grandfather', 'Test Grandfather'),
       ($2, 'en', 'Test', 'Parent', 'Test Parent'),
       ($3, 'en', 'Test', 'Child', 'Test Child')`,
    [ID.pGrand, ID.pParent, ID.pChild],
  );
  await client.query(
    `INSERT INTO parent_links (parent_id, child_id) VALUES ($1, $2), ($2, $3)`,
    [ID.pGrand, ID.pParent, ID.pChild],
  );
  await client.query(
    `INSERT INTO user_sessions (user_id, refresh_token_hash, device_platform, expires_at)
     VALUES ($1, 'fictional-hash-1', 'android', NOW() + INTERVAL '30 days')`,
    [ID.userA],
  );
  await client.query(
    `INSERT INTO profile_claims (target_person_id, claimant_user_id, relationship_description, statement_of_truth)
     VALUES ($1, $2, 'I am this person', TRUE)`,
    [ID.pChild, ID.userB],
  );
  await client.query(
    `INSERT INTO genealogy_change_requests (requester_user_id, request_type, proposed_changes, reason)
     VALUES ($1, 'UPDATE_PERSON', '{"occupation":"farmer"}'::jsonb, 'Fictional correction')`,
    [ID.userA],
  );
  await client.query(`INSERT INTO community_posts (id, author_user_id, content) VALUES ($1, $2, 'Hello family')`, [ID.post, ID.userA]);
  await client.query(`INSERT INTO community_comments (id, post_id, author_user_id, content) VALUES ($1, $2, $3, 'Welcome')`, [ID.comment, ID.post, ID.userB]);
  await client.query(`INSERT INTO community_reports (post_id, reporter_user_id, reason) VALUES ($1, $2, 'Fictional report reason')`, [ID.post, ID.userC]);
  await client.query(
    `INSERT INTO community_comment_reports (comment_id, reporter_user_id, category, reason) VALUES ($1, $2, 'SPAM', 'Fictional spam report')`,
    [ID.comment, ID.userC],
  );
  await client.query(
    `INSERT INTO notification_dispatches (recipient_user_id, channel, event_type, payload)
     VALUES ($1, 'PUSH', 'TEST_EVENT', '{"k":"v"}'::jsonb)`,
    [ID.userA],
  );
  await client.query(`INSERT INTO notification_preferences (user_id) VALUES ($1)`, [ID.userA]);
  await client.query(
    `INSERT INTO access_invites (destination_hash, destination_hint, channel, expires_at, issuer_kind, issuer_account_id)
     VALUES ($1, 'f***@example.test', 'email', NOW() + INTERVAL '7 days', 'member', $2)`,
    ['a'.repeat(64), ID.userA],
  );
  await client.query(
    `INSERT INTO link_requests (parent_person_id, parent_account_id, proposer_account_id, proposer_relation, child_person_id, expires_at)
     VALUES ($1, $2, $3, 'PARENT_OF_ME', $4, NOW() + INTERVAL '7 days')`,
    [ID.pParent, ID.userA, ID.userB, ID.pChild],
  );
  await client.query(`INSERT INTO chat_conversations (id, type) VALUES ($1, 'DIRECT')`, [ID.conv]).catch(async () => {
    await client.query(`INSERT INTO chat_conversations (id) VALUES ($1)`, [ID.conv]);
  });
  await client.query(`INSERT INTO chat_messages (id, conversation_id, sender_id, message_text) VALUES ($1, $2, $3, 'Namaste')`, [ID.msg, ID.conv, ID.userA]);
  await client.query(`INSERT INTO chat_message_reports (message_id, reporter_id, reason) VALUES ($1, $2, 'Fictional chat report')`, [ID.msg, ID.userB]);
}

async function counts(client: Client): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const t of SEEDED_TABLES) {
    const r = await client.query(`SELECT COUNT(*)::int AS n FROM ${t}`);
    out[t] = r.rows[0].n;
  }
  return out;
}

/** Stable description of the schema: tables, columns, constraints, indexes, triggers, functions. */
async function schemaFingerprint(client: Client): Promise<string[]> {
  const lines: string[] = [];
  const cols = await client.query(
    `SELECT table_name, column_name, data_type, character_maximum_length, is_nullable, column_default
       FROM information_schema.columns WHERE table_schema = 'public' ORDER BY 1, 2`,
  );
  for (const c of cols.rows) lines.push(`col ${c.table_name}.${c.column_name} ${c.data_type}/${c.character_maximum_length} null=${c.is_nullable} def=${c.column_default}`);
  const cons = await client.query(
    `SELECT conrelid::regclass::text AS t, conname, pg_get_constraintdef(oid) AS d, convalidated
       FROM pg_constraint WHERE connamespace = 'public'::regnamespace ORDER BY 1, 2`,
  );
  for (const c of cons.rows) lines.push(`con ${c.t} ${c.conname} ${c.d} validated=${c.convalidated}`);
  const idx = await client.query(`SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY 1, 2`);
  for (const i of idx.rows) lines.push(`idx ${i.tablename} ${i.indexname} ${i.indexdef}`);
  const trg = await client.query(
    `SELECT tgrelid::regclass::text AS t, tgname FROM pg_trigger WHERE NOT tgisinternal AND tgrelid::regclass::text NOT LIKE 'pg_%' ORDER BY 1, 2`,
  );
  for (const t of trg.rows) lines.push(`trg ${t.t} ${t.tgname}`);
  const fn = await client.query(`SELECT proname FROM pg_proc WHERE pronamespace = 'public'::regnamespace ORDER BY 1`);
  for (const f of fn.rows) lines.push(`fn ${f.proname}`);
  return lines;
}

async function runMigrator(databaseUrlDb: DisposableDatabase): Promise<void> {
  const previousPoolMax = process.env.DB_POOL_MAX;
  process.env.DB_POOL_MAX = '4';
  process.env.DB_NAME = databaseUrlDb.dbName;
  process.env.DATABASE_URL = databaseUrlDb.databaseUrl;
  const dbService = new DatabaseService();
  try {
    await dbService.onModuleInit();
    await new MigrationService(dbService).runMigrations();
  } finally {
    await dbService.onModuleDestroy();
    if (previousPoolMax === undefined) delete process.env.DB_POOL_MAX; else process.env.DB_POOL_MAX = previousPoolMax;
  }
}

async function assertEveryVersionRecordedOnce(client: Client): Promise<void> {
  const rows = await client.query(`SELECT version, name, checksum FROM schema_migrations ORDER BY version`);
  expect(rows.rows.map((r) => r.name)).toEqual(allUpFiles);
  expect(new Set(rows.rows.map((r) => r.version)).size).toBe(rows.rows.length);
  for (const r of rows.rows) {
    expect(r.checksum).toBe(sha(fs.readFileSync(path.join(MIGRATIONS_DIR, r.name), 'utf8')));
  }
}

describe('Staging upgrade r0-rc1 (096) to current, down migrations, idempotence (D-1)', () => {
  it('has newer migrations to prove, each with a down file', () => {
    expect(newerUpFiles.length).toBeGreaterThan(0);
    for (const v of newerVersionsNewestFirst) expect(downFileFor(v)).toBeTruthy();
  });

  describe('1. upgrade path 096 -> current via MigrationService', () => {
    let db: DisposableDatabase;
    let before: Record<string, number>;

    beforeAll(async () => {
      db = await createDisposableDatabase('d1_up', R0_RC1_LEVEL);
      await seed(db.client, { legacyOnlyRows: true });
      before = await counts(db.client);
    }, 180000);
    afterAll(async () => { if (db) await db.drop(); }, 60000);

    it('starts at exactly the r0-rc1 level', async () => {
      const max = await db.client.query(`SELECT MAX(version) AS v, COUNT(*)::int AS n FROM schema_migrations`);
      expect(max.rows[0].v).toBe(R0_RC1_LEVEL);
      expect(await db.client.query(`SELECT to_regclass('public.person_removal_requests') AS t`)).toMatchObject({ rows: [{ t: null }] });
    });

    it('applies every newer migration, records each exactly once, and keeps seeded rows', async () => {
      await runMigrator(db);
      await assertEveryVersionRecordedOnce(db.client);
      expect(await counts(db.client)).toEqual(before);
    }, 180000);

    it('keeps legacy persons that the new date rules would reject (constraint is NOT VALID, trigger not retroactive)', async () => {
      const r = await db.client.query(`SELECT id, birth_date_ad::text AS b, death_date_ad::text AS d FROM persons WHERE id = ANY($1) ORDER BY id`, [[ID.pLegacyBadDates, ID.pLegacyFuture]]);
      expect(r.rows).toEqual([
        { id: ID.pLegacyBadDates, b: '1980-06-01', d: '1970-01-01' },
        { id: ID.pLegacyFuture, b: '2099-01-01', d: null },
      ]);
      const con = await db.client.query(`SELECT convalidated FROM pg_constraint WHERE conname = 'chk_persons_death_after_birth_ad'`);
      expect(con.rows[0].convalidated).toBe(false);
      // The new rules do apply to new data.
      await expect(db.client.query(
        `INSERT INTO persons (generation, gender, living_status, birth_date_ad, death_date_ad) VALUES (3, 'MALE', 'DECEASED', '2000-01-01', '1999-01-01')`,
      )).rejects.toThrow();
      await expect(db.client.query(
        `INSERT INTO persons (generation, gender, living_status, birth_date_ad) VALUES (3, 'MALE', 'LIVING', '2999-01-01')`,
      )).rejects.toThrow(/BIRTH_DATE_IN_FUTURE/);
    });

    it('keeps seeded values and gives new columns safe defaults', async () => {
      const person = await db.client.query(`SELECT birth_year_bs, birth_date_ad::text AS b, privacy_redacted_at FROM persons WHERE id = $1`, [ID.pParent]);
      expect(person.rows[0]).toEqual({ birth_year_bs: 2030, b: '1973-09-10', privacy_redacted_at: null });
      const name = await db.client.query(`SELECT full_name FROM person_names WHERE person_id = $1`, [ID.pChild]);
      expect(name.rows[0].full_name).toBe('Test Child');
      const prefs = await db.client.query(`SELECT birthdays_enabled FROM notification_preferences WHERE user_id = $1`, [ID.userA]);
      expect(prefs.rows[0].birthdays_enabled).toBe(true);
      const acct = await db.client.query(`SELECT deletion_requested_at, deletion_effective_at FROM user_accounts WHERE id = $1`, [ID.userA]);
      expect(acct.rows[0]).toEqual({ deletion_requested_at: null, deletion_effective_at: null });
      const invite = await db.client.query(`SELECT destination_hash, destination_purged_at FROM access_invites`);
      expect(invite.rows[0].destination_hash).toBe('a'.repeat(64));
      expect(invite.rows[0].destination_purged_at).toBeNull();
      const reports = await db.client.query(
        `SELECT (SELECT reporter_user_id FROM community_reports LIMIT 1) AS cr,
                (SELECT reporter_user_id FROM community_comment_reports LIMIT 1) AS ccr,
                (SELECT reporter_id FROM chat_message_reports LIMIT 1) AS mr`,
      );
      expect(reports.rows[0]).toEqual({ cr: ID.userC, ccr: ID.userC, mr: ID.userB });
      const dispatch = await db.client.query(`SELECT device_app_state, device_opened_at FROM notification_dispatches`);
      expect(dispatch.rows[0]).toEqual({ device_app_state: null, device_opened_at: null });
      for (const table of ['profile_claims', 'genealogy_change_requests', 'link_requests']) {
        const r = await db.client.query(`SELECT personal_data_redacted_at FROM ${table}`);
        expect(r.rows[0].personal_data_redacted_at).toBeNull();
      }
    });

    it('3. a second run on the up-to-date database is a no-op', async () => {
      const first = await db.client.query(`SELECT version, applied_at, checksum FROM schema_migrations ORDER BY version`);
      const schemaBefore = await schemaFingerprint(db.client);
      await runMigrator(db);
      await runMigrator(db);
      const second = await db.client.query(`SELECT version, applied_at, checksum FROM schema_migrations ORDER BY version`);
      expect(second.rows).toEqual(first.rows);
      expect(await schemaFingerprint(db.client)).toEqual(schemaBefore);
      expect(await counts(db.client)).toEqual(before);
    }, 120000);
  });

  describe('2. down path: newest down to 097, then re-apply', () => {
    let db: DisposableDatabase;
    let reference: DisposableDatabase;
    let before: Record<string, number>;

    beforeAll(async () => {
      db = await createDisposableDatabase('d1_down');
      reference = await createDisposableDatabase('d1_ref', R0_RC1_LEVEL);
      await seed(db.client, { legacyOnlyRows: false });
      before = await counts(db.client);
    }, 240000);
    afterAll(async () => {
      if (db) await db.drop();
      if (reference) await reference.drop();
    }, 60000);

    it('rolls back every newer migration one by one, restoring the 096 schema and keeping seeded rows', async () => {
      const fullSchema = await schemaFingerprint(db.client);
      // Data that exists only after the newer migrations. Down 098 is documented as lossy for it (reporter-less reports are deleted to restore NOT NULL).
      await db.client.query(`INSERT INTO chat_message_reports (message_id, reporter_id, reason) VALUES ($1, NULL, 'Purged reporter')`, [ID.msg]);

      for (const version of newerVersionsNewestFirst) {
        const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, downFileFor(version)), 'utf8');
        await db.client.query('BEGIN');
        try {
          await db.client.query(sql);
          await db.client.query(`DELETE FROM schema_migrations WHERE version = $1`, [version]);
          await db.client.query('COMMIT');
        } catch (error) {
          await db.client.query('ROLLBACK');
          throw new Error(`Down migration ${downFileFor(version)} failed: ${(error as Error).message}`);
        }
      }

      const max = await db.client.query(`SELECT MAX(version) AS v FROM schema_migrations`);
      expect(max.rows[0].v).toBe(R0_RC1_LEVEL);
      // Seeded rows survive; only the reporter-less report added above was dropped by down 098 (lossy by design).
      expect(await counts(db.client)).toEqual(before);

      const rolledBack = await schemaFingerprint(db.client);
      const expected = await schemaFingerprint(reference.client);
      expect(rolledBack.filter((l) => !expected.includes(l))).toEqual([]);
      expect(expected.filter((l) => !rolledBack.includes(l))).toEqual([]);
      expect(fullSchema).not.toEqual(rolledBack);
    }, 240000);

    it('re-applies the up migrations through MigrationService after the rollback', async () => {
      await runMigrator(db);
      await assertEveryVersionRecordedOnce(db.client);
      expect(await counts(db.client)).toEqual(before);
      const person = await db.client.query(`SELECT birth_date_ad::text AS b FROM persons WHERE id = $1`, [ID.pParent]);
      expect(person.rows[0].b).toBe('1973-09-10');
    }, 180000);
  });
});
