import { DatabaseService } from '../src/database/database.service';
import { MigrationService } from '../src/database/migration.service';
import { PersonRepository } from '../src/database/repositories/person.repository';
import { DuplicateRepository } from '../src/database/repositories/duplicate.repository';
import { BranchRepository } from '../src/database/repositories/branch.repository';
import { BootstrapService } from '../src/database/bootstrap.service';
import { UserRepository } from '../src/database/repositories/user.repository';
import { NameKeyBackfillService } from '../src/database/name-key-backfill.service';
import { createDisposableDatabase, DisposableDatabase, assertDatabaseIsolation } from './helpers/disposable-db';

// E3-1 / GEN-08 / SRCH-01: Matching v1 against real PostgreSQL (migration 084, keys on write, batched backfill,
// cross-script candidate lookup, viewer visibility before scoring). All names are fictional.
describe('Matching v1 (doc 15) against Postgres', () => {
  let db: DatabaseService;
  let personRepo: PersonRepository;
  let duplicateRepo: DuplicateRepository;
  let backfill: NameKeyBackfillService;
  let isoDb: DisposableDatabase;
  let branchId: string;

  beforeAll(async () => {
    isoDb = await createDisposableDatabase('match_v1');
    await assertDatabaseIsolation(isoDb.client, isoDb.dbName);
    process.env.USE_REAL_POSTGRES = 'true';
    delete process.env.USE_PG_MEM;
    process.env.DB_HOST = process.env.DB_HOST || '127.0.0.1';
    process.env.DB_PORT = process.env.DB_PORT || '5434';
    process.env.DB_NAME = isoDb.dbName;
    db = new DatabaseService();
    await db.onModuleInit();
    await new MigrationService(db).onModuleInit();
    personRepo = new PersonRepository(db);
    duplicateRepo = new DuplicateRepository(db);
    backfill = new NameKeyBackfillService(db);
    const branchRepo = new BranchRepository(db);
    await new BootstrapService(new UserRepository(db), branchRepo).onModuleInit();
    branchId = (await branchRepo.findAll())[0].id;
  }, 60000);

  afterAll(async () => {
    if (db) await db.onModuleDestroy();
    if (isoDb) await isoDb.drop();
  });

  const name = (fullName: string, language: 'ne' | 'en', isPrimary: boolean) => {
    const parts = fullName.split(' ');
    return { language, first_name: parts[0], last_name: parts[parts.length - 1], full_name: fullName, is_primary: isPrimary };
  };

  async function person(
    names: Array<ReturnType<typeof name>>,
    data: Record<string, unknown> = {},
  ): Promise<string> {
    const created = await personRepo.createPerson({ branch_id: branchId, generation: 4, ...data } as never, names as never);
    return created.id;
  }

  async function keysOf(personId: string) {
    const res = await db.query<{ full_name: string; name_key: string | null; phonetic_key: string | null; name_key_version: string | null }>(
      'SELECT full_name, name_key, phonetic_key, name_key_version FROM person_names WHERE person_id = $1 ORDER BY full_name',
      [personId],
    );
    return res.rows;
  }

  it('migration 084 adds the key columns and trigram indexes', async () => {
    const cols = await db.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'person_names' AND column_name IN ('name_key','phonetic_key','name_key_version')`,
    );
    expect(cols.rows.map((r) => r.column_name).sort()).toEqual(['name_key', 'name_key_version', 'phonetic_key']);
    const idx = await db.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE tablename = 'person_names' AND indexname IN ('idx_person_names_name_key_trgm','idx_person_names_phonetic_key_trgm')`,
    );
    expect(idx.rows).toHaveLength(2);
  });

  it('new Persons get name_key and phonetic_key on write; the source name is untouched', async () => {
    const id = await person([name('राम प्रसाद अधिकारी', 'ne', true), name('Ram Prasad Adhikary', 'en', false)]);
    const rows = await keysOf(id);
    expect(rows).toEqual(
      expect.arrayContaining([
        { full_name: 'राम प्रसाद अधिकारी', name_key: 'ram prasad adhikari', phonetic_key: 'ram prasad adikari', name_key_version: 'translit.v1' },
        { full_name: 'Ram Prasad Adhikary', name_key: 'ram prasad adhikary', phonetic_key: 'ram prasad adikari', name_key_version: 'translit.v1' },
      ]),
    );
  });

  it('updating a Person replaces names with fresh keys', async () => {
    const id = await person([name('Hari Adhikari', 'en', true)]);
    await personRepo.updatePerson(id, {}, [name('Shyam Adhikari', 'en', true)] as never);
    const rows = await keysOf(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ full_name: 'Shyam Adhikari', name_key: 'syam adhikari', name_key_version: 'translit.v1' });
  });

  it('backfill is batched, idempotent, and also fixes stale versions', async () => {
    const id = await person([name('Sita Adhikari', 'en', true)]);
    // Rows written by code that does not compute keys (other modules) and a row from an older translit version.
    const unkeyed = await db.query<{ id: string }>(
      `INSERT INTO person_names (person_id, language, first_name, last_name, full_name, is_primary)
       VALUES ($1, 'ne', 'सीता', 'अधिकारी', 'सीता अधिकारी', FALSE) RETURNING id`,
      [id],
    );
    const stale = await db.query<{ id: string }>(
      `INSERT INTO person_names (person_id, language, first_name, last_name, full_name, is_primary, name_key, phonetic_key, name_key_version)
       VALUES ($1, 'en', 'Gita', 'Adhikari', 'Gita Adhikari', FALSE, 'old', 'old', 'translit.v0') RETURNING id`,
      [id],
    );
    const pending = async () =>
      Number((await db.query<{ n: string }>(`SELECT count(*) AS n FROM person_names WHERE name_key_version IS DISTINCT FROM 'translit.v1'`)).rows[0].n);
    const before = await pending();
    expect(before).toBeGreaterThanOrEqual(2);

    expect(await backfill.backfillBatch(1)).toBe(1); // bounded batch
    expect(await pending()).toBe(before - 1);

    await backfill.backfillAll(1);
    expect(await pending()).toBe(0);
    expect(await backfill.backfillBatch(10)).toBe(0); // idempotent: nothing left to do
    expect(await backfill.backfillAll()).toBe(0);

    const fixed = await db.query<{ full_name: string; name_key: string; phonetic_key: string; name_key_version: string }>(
      'SELECT full_name, name_key, phonetic_key, name_key_version FROM person_names WHERE id = ANY($1::uuid[]) ORDER BY full_name',
      [[unkeyed.rows[0].id, stale.rows[0].id]],
    );
    expect(fixed.rows).toEqual([
      { full_name: 'Gita Adhikari', name_key: 'gita adhikari', phonetic_key: 'git adikari', name_key_version: 'translit.v1' },
      { full_name: 'सीता अधिकारी', name_key: 'sita adhikari', phonetic_key: 'sit adikari', name_key_version: 'translit.v1' },
    ]);
  });

  it('a person_names row written without keys gets them after one periodic tick (F-1)', async () => {
    const id = await person([name('Bishnu Adhikari', 'en', true)]);
    const inserted = await db.query<{ id: string }>(
      `INSERT INTO person_names (person_id, language, first_name, last_name, full_name, is_primary)
       VALUES ($1, 'ne', 'विष्णु', 'अधिकारी', 'विष्णु अधिकारी', FALSE) RETURNING id`,
      [id],
    );
    const before = await db.query<{ name_key: string | null; phonetic_key: string | null; name_key_version: string | null }>(
      'SELECT name_key, phonetic_key, name_key_version FROM person_names WHERE id = $1',
      [inserted.rows[0].id],
    );
    expect(before.rows[0]).toEqual({ name_key: null, phonetic_key: null, name_key_version: null });

    const updated = await backfill.tick();
    expect(updated).toBe(1);

    const after = await db.query<{ name_key: string | null; phonetic_key: string | null; name_key_version: string | null }>(
      'SELECT name_key, phonetic_key, name_key_version FROM person_names WHERE id = $1',
      [inserted.rows[0].id],
    );
    expect(after.rows[0]).toEqual({
      name_key: 'bisnu adhikari',
      phonetic_key: 'bisnu adikari',
      name_key_version: 'translit.v1',
    });
    expect(await backfill.tick()).toBe(0);
  });

  it('M-01: a Devanagari query with a BS year finds the Latin record with an AD date (old scorer: similarity 0)', async () => {
    const id = await person([name('Ram Prasad Adhikari', 'en', true)], { birth_date_ad: '1985-06-15', gender: 'MALE' });
    const matches = await duplicateRepo.findPotentialDuplicateMatches('राम प्रसाद अधिकारी', branchId, 2042, undefined, undefined, { gender: 'MALE' });
    const hit = matches.find((m) => m.person_id === id);
    expect(hit).toBeDefined();
    expect(hit!.score).toBeGreaterThanOrEqual(0.8);
    expect(hit!.signals.birthYearDiff).toBe(0);
  });

  it('M-04: a same-name grandfather is reported as weak, never strong', async () => {
    const id = await person([name('Dhan Bahadur Adhikari', 'en', true)], { birth_date_ad: '1955-01-01', gender: 'MALE' });
    const matches = await duplicateRepo.findPotentialDuplicateMatches('Dhan Bahadur Adhikari', branchId, undefined, undefined, undefined, { birthYearAd: 1985 });
    const hit = matches.find((m) => m.person_id === id)!;
    expect(hit.score).toBeGreaterThanOrEqual(0.55);
    expect(hit.score).toBeLessThan(0.7);
  });

  it('M-06: a recorded-sex mismatch caps the score', async () => {
    const id = await person([name('Nira Adhikari', 'en', true)], { gender: 'MALE' });
    const matches = await duplicateRepo.findPotentialDuplicateMatches('Nira Adhikari', branchId, undefined, undefined, undefined, { gender: 'FEMALE' });
    expect(matches.find((m) => m.person_id === id)).toBeUndefined(); // 0.30 is below the report threshold
  });

  it('M-05: a verified parent matching the father hint separates two same-name cousins', async () => {
    const father = await person([name('Bhakta Adhikari', 'en', true)], { gender: 'MALE' });
    const otherFather = await person([name('Gopal Adhikari', 'en', true)], { gender: 'MALE' });
    const cousinA = await person([name('Binod Adhikari', 'en', true)], { gender: 'MALE' });
    const cousinB = await person([name('Binod Adhikari', 'en', true)], { gender: 'MALE' });
    await db.query(`INSERT INTO parent_links (parent_id, child_id) VALUES ($1, $2), ($3, $4)`, [father, cousinA, otherFather, cousinB]);
    // A parent edge that is not VERIFIED must not count.
    const pendingFather = await person([name('Bhakta Adhikari', 'en', true)], { gender: 'MALE' });
    const cousinC = await person([name('Binod Adhikari', 'en', true)], { gender: 'MALE' });
    await db.query(`INSERT INTO parent_links (parent_id, child_id, confidence) VALUES ($1, $2, 'UNVERIFIED')`, [pendingFather, cousinC]);

    const matches = await duplicateRepo.findPotentialDuplicateMatches('Binod Adhikari', undefined, undefined, undefined, undefined, { fatherNameHint: 'Bhakta' });
    const score = (id: string) => matches.find((m) => m.person_id === id)!.score;
    expect(score(cousinA)).toBeGreaterThanOrEqual(0.8);
    expect(score(cousinB)).toBeLessThan(0.8);
    expect(score(cousinC)).toBeLessThan(0.8);
    expect(matches.find((m) => m.person_id === cousinA)!.signals.sharedParentsCount).toBe(1);
  });

  it('an unkeyed row is still found through the source-name fallback until the backfill runs', async () => {
    const id = await person([name('Lalita Adhikari', 'en', true)]);
    await db.query(`UPDATE person_names SET name_key = NULL, phonetic_key = NULL, name_key_version = NULL WHERE person_id = $1`, [id]);
    const matches = await duplicateRepo.findPotentialDuplicateMatches('Lalita Adhikari', branchId);
    expect(matches.some((m) => m.person_id === id)).toBe(true);
  });

  describe('visibility before scoring', () => {
    it('never returns or scores a Person the viewer could not search for; system scope still sees it', async () => {
      const visible = await person([name('Mukunda Adhikari', 'en', true)], { profile_visibility: 'PUBLIC' });
      const hidden = await person([name('Mukunda Adhikari', 'en', true)], { profile_visibility: 'IMMEDIATE_FAMILY' });
      const archived = await person([name('Mukunda Adhikari', 'en', true)], { profile_visibility: 'PUBLIC', is_archived: true });

      const guest = await duplicateRepo.findPotentialDuplicateMatches('Mukunda Adhikari', undefined, undefined, undefined, undefined, { viewer: {} });
      expect(guest.map((m) => m.person_id)).toEqual([visible]);

      const member = await duplicateRepo.findPotentialDuplicateMatches('Mukunda Adhikari', undefined, undefined, undefined, undefined, {
        viewer: { userId: '00000000-0000-4000-8000-000000000001', roles: ['VERIFIED_MEMBER'], isVerifiedMember: true },
      });
      expect(member.map((m) => m.person_id)).toEqual([visible]); // IMMEDIATE_FAMILY needs a verified edge

      const system = await duplicateRepo.findPotentialDuplicateMatches('Mukunda Adhikari');
      expect(system.map((m) => m.person_id).sort()).toEqual([visible, hidden].sort());
      expect(system.map((m) => m.person_id)).not.toContain(archived);
    });

    it('a hidden parent cannot be probed through the parent hint', async () => {
      const hiddenFather = await person([name('Rudra Adhikari', 'en', true)], { gender: 'MALE', profile_visibility: 'IMMEDIATE_FAMILY' });
      const child = await person([name('Pramod Adhikari', 'en', true)], { gender: 'MALE', profile_visibility: 'PUBLIC' });
      await db.query(`INSERT INTO parent_links (parent_id, child_id) VALUES ($1, $2)`, [hiddenFather, child]);

      const asGuest = await duplicateRepo.findPotentialDuplicateMatches('Pramod Adhikari', undefined, undefined, undefined, undefined, {
        viewer: {},
        fatherNameHint: 'Rudra',
      });
      expect(asGuest.find((m) => m.person_id === child)!.signals.sharedParentsCount).toBe(0);

      const asSystem = await duplicateRepo.findPotentialDuplicateMatches('Pramod Adhikari', undefined, undefined, undefined, undefined, { fatherNameHint: 'Rudra' });
      expect(asSystem.find((m) => m.person_id === child)!.signals.sharedParentsCount).toBe(1);
    });
  });
});
