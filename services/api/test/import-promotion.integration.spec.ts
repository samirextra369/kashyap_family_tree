import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as request from 'supertest';
import { randomUUID } from 'crypto';
import { Role } from '@kashyap/contracts';
import { AppModule } from '../src/app.module';
import { DatabaseService } from '../src/database/database.service';
import { UserRepository } from '../src/database/repositories/user.repository';
import { SessionRepository } from '../src/database/repositories/session.repository';
import { GenealogyImportService } from '../src/modules/genealogy-import/genealogy-import.service';
import { APP_CONFIG, AppConfig, loadAppConfig } from '../src/platform/config/app-config';
import { getJwtSecret, JWT_ALGORITHM, JWT_AUDIENCE, JWT_ISSUER } from '../src/modules/auth/auth.constants';
import { createDisposableDatabase, DisposableDatabase, assertDatabaseIsolation } from './helpers/disposable-db';

// R1-3 (GEN-14, RG-03): dual-approved promotion of a validated import batch, and per-batch rollback. Fictional data only.
describe('Genealogy import promotion and rollback (real PostgreSQL/HTTP)', () => {
  let iso: DisposableDatabase, app: INestApplication, db: DatabaseService, imports: GenealogyImportService;
  let config: AppConfig, branchId: string, targetId: string, batch: { id: string; sourceHash: string };
  let admin: Fixture, steward: Fixture, member: Fixture;
  interface Fixture { id: string; token: string }
  const base = '/admin/genealogy-imports';
  const auth = (u: Fixture) => ({ Authorization: `Bearer ${u.token}` });
  const post = (path: string, u: Fixture, body: object) => request(app.getHttpServer()).post(`${base}/${batch.id}/${path}`).set(auth(u)).send(body);
  const hashBody = () => ({ sourceHash: batch.sourceHash });
  const names = { target: 'काल्पनिक लक्ष्य', child1: 'काल्पनिक सन्तान एक', child2: 'काल्पनिक सन्तान दुई' };
  const person = (sourceId: string, nameNepali: string, generation: number, extra: object = {}) =>
    ({ sourceId, nameNepali, gender: 'UNKNOWN', livingStatus: 'LIVING', generation, sourceRef: 'SRC-1', consent: 'GRANTED', verification: 'VERIFIED', visibility: 'PRIVATE', ...extra });
  const link = (sourceId: string, parentSourceId: string, childSourceId: string) =>
    ({ sourceId, parentSourceId, childSourceId, type: 'BIOLOGICAL', sourceRef: 'SRC-1', verification: 'VERIFIED' });
  const count = async (sql: string, params: unknown[] = []) => Number((await db.query(sql, params)).rows[0].count);
  const importedPersons = () => count("SELECT count(*) FROM persons WHERE created_via='import'");
  const graphVersion = async () => Number((await db.query('SELECT graph_version FROM graph_state')).rows[0].graph_version);

  beforeAll(async () => {
    iso = await createDisposableDatabase('import_promotion');
    await assertDatabaseIsolation(iso.client, iso.dbName);
    config = { ...loadAppConfig({ NODE_ENV: 'test' } as NodeJS.ProcessEnv), importPromotion: { enabled: false } };
    const module = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(APP_CONFIG).useValue(config).compile();
    app = module.createNestApplication();
    await app.init();
    db = module.get(DatabaseService);
    imports = module.get(GenealogyImportService);
    await assertDatabaseIsolation(db, iso.dbName);
    const users = module.get(UserRepository);
    const fixture = async (phone: string, roles: Array<[Role, string | null]>): Promise<Fixture> => {
      const u = await users.findOrCreateByPhone(phone);
      await users.setPhoneVerified(u.id, true);
      for (const [role, branch] of roles) await users.assignRole(u.id, role, branch);
      const session = await module.get(SessionRepository).createSession({ userId: u.id, refreshTokenHash: randomUUID(), devicePlatform: 'WEB', ipAddress: '127.0.0.1', userAgent: 'import-promotion', expiresAt: new Date(Date.now() + 3600000) });
      const token = module.get(JwtService).sign({ sub: u.id, sid: session.id, tokenType: 'access' }, { secret: getJwtSecret(), issuer: JWT_ISSUER, audience: JWT_AUDIENCE, algorithm: JWT_ALGORITHM });
      return { id: u.id, token };
    };
    branchId = (await db.query("INSERT INTO branches(code,name_nepali,name_english) VALUES('PROMO_TEST','काल्पनिक शाखा','Fictional promotion branch') RETURNING id")).rows[0].id;
    admin = await fixture('+9779847556701', [[Role.SUPER_ADMIN, null]]);
    // The steward also holds Super Admin so that self-approval can be attempted.
    steward = await fixture('+9779847556702', [[Role.BRANCH_ADMIN, branchId], [Role.SUPER_ADMIN, null]]);
    member = await fixture('+9779847556703', [[Role.VERIFIED_MEMBER, null]]);
    targetId = (await db.query('INSERT INTO persons(branch_id,generation,gender,living_status) VALUES($1,1,$2,$3) RETURNING id', [branchId, 'UNKNOWN', 'LIVING'])).rows[0].id;
    await db.query("INSERT INTO person_names(person_id,language,first_name,last_name,full_name) VALUES($1,'ne',$2,'',$2)", [targetId, names.target]);
    const staged = await imports.stage(admin.id, {
      schemaVersion: 1, datasetKey: 'FICTIONAL_PROMOTION', branchId, sourceDescription: 'Fictional controlled promotion fixture only',
      persons: [person('P0', names.target, 1, { targetPersonId: targetId }), person('P1', names.child1, 2, { nameEnglish: 'Fictional Child One' }), person('P2', names.child2, 2)],
      parentLinks: [link('E1', 'P0', 'P1'), link('E2', 'P0', 'P2')],
    });
    batch = { id: staged.id, sourceHash: staged.sourceHash };
  }, 90000);
  afterAll(async () => { if (app) await app.close(); if (iso) await iso.drop(); });

  it('is refused everywhere while IMPORT_PROMOTION_ENABLED is off (default)', async () => {
    expect(loadAppConfig({ NODE_ENV: 'test' } as NodeJS.ProcessEnv).importPromotion.enabled).toBe(false);
    const attempts = [post('promotion/review', steward, hashBody()), post('promotion/approve', admin, hashBody()), post('promote', admin, hashBody()),
      post('rollback', admin, { ...hashBody(), reason: 'Fictional rollback reason' }), request(app.getHttpServer()).get(`${base}/${batch.id}/promotion`).set(auth(admin))];
    for (const r of await Promise.all(attempts)) { expect(r.status).toBe(403); expect(r.body.message).toBe('Import promotion is not available'); }
    expect(await importedPersons()).toBe(0);
    config.importPromotion = { enabled: true };
  });

  it('refuses review while the latest validation is missing or failed', async () => {
    await post('promotion/review', steward, hashBody()).expect(409);
    const run = await imports.dryRun(admin.id, batch.id, { ...hashBody(), requestKey: randomUUID(), reason: 'Fictional validation before review' });
    expect(run.report).toMatchObject({ validationPassed: true, mappedTargets: 1, unmappedPersons: 2, promotionAllowed: false });
  });

  it('enforces dual approval with separate people and the steward role', async () => {
    await post('promotion/review', member, hashBody()).expect(403);
    await post('promotion/review', admin, hashBody()).expect(403); // Super Admin alone is not the steward
    await post('promotion/approve', admin, hashBody()).expect(409); // nothing reviewed yet
    const reviewed = await post('promotion/review', steward, hashBody()).expect(201);
    expect(reviewed.body).toMatchObject({ state: 'STEWARD_REVIEWED', promotionAllowed: false, stewardId: steward.id });
    await post('promote', admin, hashBody()).expect(409); // not approved
    const self = await post('promotion/approve', steward, hashBody()).expect(403);
    expect(self.body.message).toBe('A different person must approve this batch');
    await post('promotion/approve', member, hashBody()).expect(403);
    await post('promotion/approve', admin, { sourceHash: '0'.repeat(64) }).expect(409);
    const approved = await post('promotion/approve', admin, hashBody()).expect(201);
    expect(approved.body).toMatchObject({ state: 'APPROVED', promotionAllowed: true, approverId: admin.id });
    expect(await importedPersons()).toBe(0);
  });

  it('a newer validation run makes the approval stale', async () => {
    await imports.dryRun(admin.id, batch.id, { ...hashBody(), requestKey: randomUUID(), reason: 'Fictional newer validation run' });
    await post('promote', admin, hashBody()).expect(409);
    const status = await request(app.getHttpServer()).get(`${base}/${batch.id}/promotion`).set(auth(admin)).expect(200);
    expect(status.body.promotionAllowed).toBe(false);
    await post('promotion/review', steward, hashBody()).expect(201);
    await post('promotion/approve', admin, hashBody()).expect(201);
  });

  it('promotion is one transaction: a failure part-way leaves nothing behind', async () => {
    await db.query(`CREATE FUNCTION fail_import_edge() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'forced fictional failure'; END $$`);
    await db.query('CREATE TRIGGER trg_fail_import_edge BEFORE INSERT ON parent_links FOR EACH ROW EXECUTE FUNCTION fail_import_edge()');
    try {
      await post('promote', admin, hashBody()).expect(500);
    } finally {
      await db.query('DROP TRIGGER trg_fail_import_edge ON parent_links');
      await db.query('DROP FUNCTION fail_import_edge()');
    }
    expect(await importedPersons()).toBe(0);
    expect(await count('SELECT count(*) FROM person_names')).toBe(1);
    expect(await count('SELECT count(*) FROM parent_links')).toBe(0);
    expect(await count('SELECT count(*) FROM genealogy_import_entities')).toBe(0);
    expect((await db.query('SELECT state FROM genealogy_import_promotions')).rows[0].state).toBe('APPROVED');
  });

  it('promotes the validated graph with import provenance, private visibility and an id mapping', async () => {
    const targetBefore = (await db.query('SELECT * FROM persons WHERE id=$1', [targetId])).rows[0];
    const result = await post('promote', admin, hashBody()).expect(201);
    expect(result.body).toMatchObject({ state: 'PROMOTED', createdPersons: 2, mappedTargets: 1, createdParentLinks: 2 });
    const imported = (await db.query("SELECT * FROM persons WHERE created_via='import' ORDER BY generation,id")).rows;
    expect(imported).toHaveLength(2);
    for (const p of imported) {
      expect(p).toMatchObject({ branch_id: branchId, generation: 2, profile_visibility: 'PRIVATE', phone_visibility: 'PRIVATE', address_visibility: 'PRIVATE', dob_visibility: 'PRIVATE', is_claimed: false, claimed_user_id: null, is_archived: false, created_by: admin.id });
    }
    const edges = (await db.query('SELECT parent_id,child_id,trust,confidence FROM parent_links')).rows;
    expect(edges).toHaveLength(2);
    for (const e of edges) expect(e).toMatchObject({ parent_id: targetId, trust: 'import', confidence: 'VERIFIED' });
    const stored = (await db.query("SELECT full_name,language FROM person_names WHERE person_id=ANY($1::uuid[]) ORDER BY full_name", [imported.map(p => p.id)])).rows.map(r => r.full_name);
    expect(stored).toEqual(expect.arrayContaining([names.child1, 'Fictional Child One', names.child2]));
    expect(await count("SELECT count(*) FROM genealogy_import_entities WHERE batch_id=$1 AND created", [batch.id])).toBe(4);
    expect(await count("SELECT count(*) FROM genealogy_import_entities WHERE batch_id=$1 AND NOT created AND entity_id=$2 AND source_id='P0'", [batch.id, targetId])).toBe(1);
    const targetAfter = (await db.query('SELECT * FROM persons WHERE id=$1', [targetId])).rows[0];
    expect(targetAfter).toEqual(targetBefore); // an explicit mapping never modifies the existing person
    const audits = (await db.query("SELECT action,new_value FROM audit_outbox WHERE action LIKE 'GENEALOGY_IMPORT_PROMOT%'")).rows;
    expect(audits.map(a => a.action)).toContain('GENEALOGY_IMPORT_PROMOTED');
    const audited = JSON.stringify(audits);
    for (const n of Object.values(names)) expect(audited).not.toContain(n);
    const status = await request(app.getHttpServer()).get(`${base}/${batch.id}/promotion`).set(auth(admin)).expect(200);
    expect(status.body).toMatchObject({ state: 'PROMOTED', promotionAllowed: false });
    expect(new Date(status.body.rollbackDeadline).getTime()).toBeGreaterThan(Date.now() + 29 * 86400000);
  });

  it('rejects a second promotion and any restart of the workflow', async () => {
    const again = await post('promote', admin, hashBody()).expect(409);
    expect(again.body.message).toBe('Batch has already been promoted');
    await post('promotion/review', steward, hashBody()).expect(409);
    await post('promotion/approve', admin, hashBody()).expect(409);
    expect(await importedPersons()).toBe(2);
    expect(await count('SELECT count(*) FROM parent_links')).toBe(2);
  });

  it('refuses rollback for non-Super-Admins and after the 30-day window', async () => {
    await post('rollback', member, { ...hashBody(), reason: 'Fictional rollback reason' }).expect(403);
    await post('rollback', admin, { ...hashBody(), reason: 'short' }).expect(400);
    await db.query("UPDATE genealogy_import_promotions SET rollback_deadline=clock_timestamp()-interval '1 second'");
    await post('rollback', admin, { ...hashBody(), reason: 'Fictional rollback reason' }).expect(409);
    await db.query("UPDATE genealogy_import_promotions SET rollback_deadline=clock_timestamp()+interval '1 day'");
    expect(await importedPersons()).toBe(2);
  });

  it('refuses rollback with counts only once later data depends on an imported person', async () => {
    const child = (await db.query("SELECT id FROM persons WHERE created_via='import' ORDER BY id LIMIT 1")).rows[0].id;
    await db.query('UPDATE persons SET is_claimed=TRUE,claimed_user_id=$2 WHERE id=$1', [child, member.id]);
    await db.query("INSERT INTO profile_claims(target_person_id,claimant_user_id,relationship_description) VALUES($1,$2,'Fictional claim')", [child, member.id]);
    const later = (await db.query('INSERT INTO persons(branch_id,generation) VALUES($1,3) RETURNING id', [branchId])).rows[0].id;
    await db.query("INSERT INTO parent_links(parent_id,child_id,trust) VALUES($1,$2,'verifier')", [child, later]);
    const refused = await post('rollback', admin, { ...hashBody(), reason: 'Fictional rollback reason' }).expect(409);
    expect(refused.body.blockers).toEqual({ claimedPersons: 1, profileClaims: 1, linkInvitations: 0, linkRequests: 0, laterEdges: 1, eventReferences: 0, follows: 0 });
    expect(JSON.stringify(refused.body)).not.toContain(child);
    expect(await count('SELECT count(*) FROM parent_links')).toBe(3);
    expect(await count('SELECT count(*) FROM persons WHERE is_archived')).toBe(0);
    expect((await db.query('SELECT state FROM genealogy_import_promotions')).rows[0].state).toBe('PROMOTED');
    await db.query('DELETE FROM parent_links WHERE child_id=$1', [later]);
    await db.query('DELETE FROM persons WHERE id=$1', [later]);
    await db.query('DELETE FROM profile_claims WHERE target_person_id=$1', [child]);
    await db.query('UPDATE persons SET is_claimed=FALSE,claimed_user_id=NULL WHERE id=$1', [child]);
  });

  it('rolls back exactly the batch rows through the edge cascade and keeps the mapped target', async () => {
    const targetBefore = (await db.query('SELECT * FROM persons WHERE id=$1', [targetId])).rows[0];
    const versionBefore = await graphVersion();
    const result = await post('rollback', admin, { ...hashBody(), reason: 'Fictional rollback reason' }).expect(201);
    expect(result.body).toMatchObject({ state: 'ROLLED_BACK', archivedPersons: 2, removedParentLinks: 2, removedSpouseLinks: 0 });
    expect(await count('SELECT count(*) FROM parent_links')).toBe(0);
    expect(await count("SELECT count(*) FROM persons WHERE created_via='import' AND is_archived AND archive_reason='GENEALOGY_IMPORT_ROLLBACK'")).toBe(2);
    expect(await count('SELECT count(*) FROM persons')).toBe(3); // target + two archived imported rows; nothing hard-deleted
    expect((await db.query('SELECT * FROM persons WHERE id=$1', [targetId])).rows[0]).toEqual(targetBefore);
    expect(await graphVersion()).toBeGreaterThan(versionBefore); // E3-6 cascade fired (edge deletes and person archives)
    expect((await db.query('SELECT state FROM genealogy_import_promotions')).rows[0].state).toBe('ROLLED_BACK');
    expect((await db.query("SELECT action FROM audit_outbox WHERE action='GENEALOGY_IMPORT_ROLLED_BACK'")).rows).toHaveLength(1);
    await post('promote', admin, hashBody()).expect(409);
    await post('rollback', admin, { ...hashBody(), reason: 'Fictional rollback reason' }).expect(409);
  });

  it('turning the switch off refuses further workflow calls', async () => {
    config.importPromotion = { enabled: false };
    await post('promote', admin, hashBody()).expect(403);
    await request(app.getHttpServer()).get(`${base}/${batch.id}/promotion`).set(auth(admin)).expect(403);
  });
});
