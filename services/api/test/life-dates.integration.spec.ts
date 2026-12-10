import { createDisposableDatabase, DisposableDatabase, assertDatabaseIsolation } from './helpers/disposable-db';

// LIFE-04 database guard (migration 103): every write path is covered, not only the API.
describe('persons life-date guard (PostgreSQL)', () => {
  let iso: DisposableDatabase; let branch: string;
  beforeAll(async () => {
    iso = await createDisposableDatabase('life_dates'); await assertDatabaseIsolation(iso.client, iso.dbName);
    branch = (await iso.client.query("INSERT INTO branches(code,name_nepali,name_english) VALUES('LIF1','परीक्षण','Fictional life dates') RETURNING id")).rows[0].id;
  }, 90000);
  afterAll(async () => { if (iso) await iso.drop(); });
  const insert = (birth: string | null, death: string | null) => iso.client.query(
    "INSERT INTO persons(branch_id,generation,living_status,birth_date_ad,death_date_ad) VALUES($1,1,$2,$3,$4) RETURNING id",
    [branch, death ? 'DECEASED' : 'LIVING', birth, death]);

  it('accepts sensible and incomplete dates', async () => {
    await insert('1950-02-01', '2020-05-06'); await insert(null, '2020-05-06'); await insert('1950-02-01', null); await insert(null, null);
  });
  it('rejects a death before birth', async () => {
    await expect(insert('1950-02-01', '1949-12-31')).rejects.toThrow('chk_persons_death_after_birth_ad');
  });
  it('rejects future dates on insert and on update, but leaves unrelated updates alone', async () => {
    await expect(insert('2999-01-01', null)).rejects.toThrow('BIRTH_DATE_IN_FUTURE');
    await expect(insert('1950-02-01', '2999-01-01')).rejects.toThrow('DEATH_DATE_IN_FUTURE');
    const id = (await insert('1950-02-01', null)).rows[0].id;
    await expect(iso.client.query("UPDATE persons SET birth_date_ad='2999-01-01' WHERE id=$1", [id])).rejects.toThrow('BIRTH_DATE_IN_FUTURE');
    await iso.client.query("UPDATE persons SET occupation='Fictional farmer' WHERE id=$1", [id]);
  });
});
