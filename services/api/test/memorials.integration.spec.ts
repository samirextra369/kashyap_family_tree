import { Test, TestingModule } from '@nestjs/testing';
import { AppModule } from '../src/app.module';
import { DatabaseService } from '../src/database/database.service';
import { ChangeRequestsService } from '../src/modules/change-requests/change-requests.service';
import { MemorialService } from '../src/modules/genealogy/memorial.service';
import { ChangeRequestStatus, ChangeRequestType, ErrorCode, Role } from '@kashyap/contracts';
import { createDisposableDatabase, DisposableDatabase, assertDatabaseIsolation } from './helpers/disposable-db';

// LIFE-03: governed memorial proposals. Fictional data only; the Tithi text is whatever the member typed.
describe('LIFE-03 memorial profiles (PostgreSQL)', () => {
  let moduleRef: TestingModule; let db: DatabaseService; let iso: DisposableDatabase;
  let cr: ChangeRequestsService; let memorials: MemorialService;
  let branchId: string; let submitter: string; let reviewer: any; let otherReviewer: any; let plainUser: any;
  const TITHI = { text: 'Example Tithi (fictional)', source: 'FAMILY_KNOWLEDGE' };
  const phone = () => '+97798' + Math.floor(10000000 + Math.random() * 90000000);

  const user = async (roles: Role[], br: string | null) => {
    const id = (await db.query('INSERT INTO user_accounts (phone_number, is_phone_verified) VALUES ($1, TRUE) RETURNING id', [phone()])).rows[0].id;
    for (const role of roles) await db.query('INSERT INTO user_roles (user_id, role, branch_id) VALUES ($1,$2,$3)', [id, role, br]);
    return { id, phoneNumber: '', roles, branchIds: br ? [br] : [], roleAssignments: roles.map((role) => ({ role, branchId: br })), sessionId: 's' };
  };
  const person = async (extra: { birth?: string; vis?: string } = {}) => {
    const id = (await db.query(
      "INSERT INTO persons (gender, living_status, branch_id, generation, birth_date_ad, profile_visibility, version) VALUES ('MALE','LIVING',$1,3,$2,$3,1) RETURNING id",
      [branchId, extra.birth ?? null, extra.vis ?? 'PUBLIC'])).rows[0].id;
    await db.query("INSERT INTO person_names (person_id, first_name, last_name, full_name, language, is_primary) VALUES ($1,'Fictional','Ancestor','Fictional Ancestor','en',TRUE)", [id]);
    return id as string;
  };
  const submit = (targetPersonId: string | undefined, proposedChanges: Record<string, unknown>) =>
    cr.submitRequest(submitter, { targetPersonId, type: ChangeRequestType.MEMORIAL, proposedChanges, reason: 'Fictional family record' });
  const approve = (id: string, by = reviewer) => cr.reviewRequest(id, by, { status: ChangeRequestStatus.APPROVED, reviewNotes: 'ok' });
  const viewer = (u: any) => ({ userId: u.id, roles: u.roles, roleAssignments: u.roleAssignments, branchIds: u.branchIds, isVerifiedMember: false });

  beforeAll(async () => {
    iso = await createDisposableDatabase('memorial'); await assertDatabaseIsolation(iso.client, iso.dbName);
    process.env.DB_NAME = iso.dbName;
    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    await moduleRef.createNestApplication().init();
    db = moduleRef.get(DatabaseService); cr = moduleRef.get(ChangeRequestsService); memorials = moduleRef.get(MemorialService, { strict: false });
    branchId = (await db.query("INSERT INTO branches (code, name_nepali, name_english) VALUES ('B-MEM1','परीक्षण','Memorial Test Branch') RETURNING id")).rows[0].id;
    submitter = (await user([Role.REGISTERED_USER], null)).id;
    reviewer = await user([Role.BRANCH_ADMIN], branchId);
    otherReviewer = await user([Role.BRANCH_VERIFIER], branchId);
    plainUser = await user([Role.REGISTERED_USER], null);
  }, 120000);
  afterAll(async () => { if (moduleRef) await moduleRef.close(); if (iso) await iso.cleanup(); });

  it('submit -> approve by another reviewer -> memorial visible; Tithi unverified until a reviewer verifies it', async () => {
    const pid = await person({ birth: '1930-01-02' });
    const req = await submit(pid, { deathDateAd: '2001-05-06', deathTithi: TITHI, biography: 'Fictional biography.' });
    expect(req.status).toBe(ChangeRequestStatus.PENDING);
    await expect(memorials.getMemorial(pid, viewer(plainUser))).rejects.toThrow('Memorial not found');

    await approve(req.id);
    const p = (await db.query('SELECT living_status, death_date_ad FROM persons WHERE id=$1', [pid])).rows[0];
    expect(p.living_status).toBe('DECEASED');
    const m = await memorials.getMemorial(pid, viewer(plainUser));
    expect(m.deathDateAd).toBe('2001-05-06');
    expect(m.deathTithi).toMatchObject({ text: TITHI.text, source: 'FAMILY_KNOWLEDGE', verified: false, verifiedAt: null });
    expect(m.biography).toBe('Fictional biography.');

    await expect(memorials.verifyDeathTithi(pid, { id: submitter, roles: [Role.BRANCH_ADMIN], roleAssignments: [{ role: Role.BRANCH_ADMIN, branchId }] })).rejects.toThrow('submitter');
    await memorials.verifyDeathTithi(pid, otherReviewer);
    const after = await memorials.getMemorial(pid, viewer(plainUser));
    expect(after.deathTithi).toMatchObject({ text: TITHI.text, verified: true });
    const audits = await db.query("SELECT action FROM audit_outbox WHERE entity_type='PERSON_MEMORIAL'");
    expect(audits.rows.map((r: any) => r.action).sort()).toEqual(expect.arrayContaining(['MEMORIAL_CREATED', 'MEMORIAL_TITHI_VERIFIED']));
  });

  it('refuses self-approval by the submitter', async () => {
    const pid = await person();
    const req = await submit(pid, { deathTithi: TITHI });
    const asSubmitter = { ...reviewer, id: submitter, roles: [Role.BRANCH_ADMIN] };
    await expect(approve(req.id, asSubmitter)).rejects.toThrow('own change proposals');
    expect((await db.query('SELECT 1 FROM person_memorials WHERE person_id=$1', [pid])).rowCount).toBe(0);
  });

  it('refuses death before birth and future death dates at submission', async () => {
    const pid = await person({ birth: '1950-06-01' });
    await expect(submit(pid, { deathDateAd: '1949-01-01' })).rejects.toMatchObject({ response: { errorCode: 'DEATH_BEFORE_BIRTH' } });
    await expect(submit(pid, { deathDateAd: '2999-01-01' })).rejects.toMatchObject({ response: { errorCode: 'DEATH_DATE_IN_FUTURE' } });
  });

  it('refuses BS fields and a redacted person', async () => {
    const pid = await person();
    await expect(submit(pid, { deathDateBs: '2058-01-01' })).rejects.toThrow('not accepted');
    const redacted = await person();
    await db.query('UPDATE persons SET privacy_redacted_at = now() WHERE id=$1', [redacted]);
    await expect(submit(redacted, { deathTithi: TITHI })).rejects.toMatchObject({ response: { errorCode: 'PERSON_PRIVACY_REDACTED' } });
    await expect(memorials.getMemorial(redacted, viewer(plainUser))).rejects.toThrow('Memorial not found');
  });

  it('refuses a duplicate memorial, at submission and for a second pending request', async () => {
    const pid = await person();
    const first = await submit(pid, { deathTithi: TITHI });
    const second = await submit(pid, { deathTithi: TITHI });
    await approve(first.id);
    await expect(submit(pid, { deathTithi: TITHI })).rejects.toMatchObject({ response: { errorCode: 'MEMORIAL_ALREADY_EXISTS' } });
    // the first approval bumped the person version, so the second is refused as stale (409) before it can duplicate
    await expect(approve(second.id)).rejects.toMatchObject({ status: 409 });
    expect((await db.query('SELECT 1 FROM person_memorials WHERE person_id=$1', [pid])).rowCount).toBe(1);
  });

  it('creates a new person after search; a matching person blocks it unless the submitter confirms', async () => {
    const newPerson = { primaryNameEnglish: 'Zzquux Fictional', branchId, gender: 'FEMALE', generation: 2 };
    const req = await submit(undefined, { newPerson, deathTithi: TITHI });
    await approve(req.id);
    const created = (await db.query("SELECT p.id, p.living_status FROM persons p JOIN person_names n ON n.person_id=p.id WHERE n.full_name='Zzquux Fictional'")).rows;
    expect(created).toHaveLength(1);
    expect(created[0].living_status).toBe('DECEASED');
    expect((await memorials.getMemorial(created[0].id, viewer(reviewer))).deathTithi?.verified).toBe(false);
    await expect(submit(undefined, { newPerson, deathTithi: TITHI })).rejects.toMatchObject({ response: { errorCode: ErrorCode.DUPLICATE_CANDIDATE_DETECTED } });
    await submit(undefined, { newPerson, confirmNotDuplicate: true, deathTithi: TITHI });
  });

  it('a viewer without visibility of the person is refused', async () => {
    const pid = await person({ vis: 'PRIVATE' });
    const req = await submit(pid, { deathTithi: TITHI });
    await approve(req.id);
    await expect(memorials.getMemorial(pid, viewer(plainUser))).rejects.toMatchObject({ status: 403 });
    await expect(memorials.getMemorial('00000000-0000-4000-8000-000000000000', viewer(plainUser))).rejects.toMatchObject({ status: 404 });
  });
});
