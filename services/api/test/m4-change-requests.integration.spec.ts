import { Test, TestingModule } from '@nestjs/testing';
import { AppModule } from '../src/app.module';
import { DatabaseService } from '../src/database/database.service';
import { ChangeRequestsService } from '../src/modules/change-requests/change-requests.service';
import { ChangeRequestType, ChangeRequestStatus, Role, ErrorCode } from '@kashyap/contracts';
import { createDisposableDatabase, DisposableDatabase, assertDatabaseIsolation } from './helpers/disposable-db';

describe('Milestone 4: Genealogy Change Requests & Concurrency Isolation Integration', () => {
  let moduleRef: TestingModule;
  let db: DatabaseService;
  let changeRequestsService: ChangeRequestsService;
  let isoDb: DisposableDatabase;

  let testBranchId: string;
  let destBranchId: string;
  let requesterId: string;
  let otherUserId: string;
  let branchAdminId: string;
  let superAdminId: string;
  let personId: string;

  beforeAll(async () => {
    isoDb = await createDisposableDatabase('chg');
    await assertDatabaseIsolation(isoDb.client, isoDb.dbName);
    process.env.DB_NAME = isoDb.dbName;

    moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    const app = moduleRef.createNestApplication();
    await app.init();

    db = moduleRef.get<DatabaseService>(DatabaseService);
    changeRequestsService = moduleRef.get<ChangeRequestsService>(ChangeRequestsService);
    await assertDatabaseIsolation(db, isoDb.dbName);
    console.log(`[DISPOSABLE DB TARGET] Change Requests test verified running exclusively against target: ${isoDb.dbName}`);

    const suffix = Math.floor(100000 + Math.random() * 900000);
    const randPhone = () => '+97798' + Math.floor(10000000 + Math.random() * 90000000);

    const bRes = await db.query(
      "INSERT INTO branches (code, name_nepali, name_english) VALUES ('B-CHG-" + suffix + "', 'तनहुँ परीक्षण शाखा', 'Tanahun Test Branch') RETURNING id",
    );
    testBranchId = bRes.rows[0].id;

    const b2Res = await db.query(
      "INSERT INTO branches (code, name_nepali, name_english) VALUES ('B-DST-" + suffix + "', 'कास्की परीक्षण शाखा', 'Kaski Test Branch') RETURNING id",
    );
    destBranchId = b2Res.rows[0].id;

    const pRes = await db.query(
      'INSERT INTO persons (gender, living_status, branch_id, generation, birth_year_bs, version) VALUES ($1, $2, $3, $4, $5, 1) RETURNING id',
      ['MALE', 'LIVING', testBranchId, 4, 2040],
    );
    personId = pRes.rows[0].id;

    await db.query(
      "INSERT INTO person_names (person_id, first_name, last_name, full_name, language, is_primary) VALUES ($1, 'सुरेश', 'अधिकारी', 'सुरेश अधिकारी', 'ne', TRUE)",
      [personId],
    );
    await db.query(
      "INSERT INTO person_names (person_id, first_name, last_name, full_name, language, is_primary) VALUES ($1, 'Suresh', 'Adhikari', 'Suresh Adhikari', 'en', TRUE)",
      [personId],
    );

    const u1Res = await db.query(
      "INSERT INTO user_accounts (phone_number, is_phone_verified) VALUES ('" + randPhone() + "', TRUE) RETURNING id",
    );
    requesterId = u1Res.rows[0].id;

    const uOtherRes = await db.query(
      "INSERT INTO user_accounts (phone_number, is_phone_verified) VALUES ('" + randPhone() + "', TRUE) RETURNING id",
    );
    otherUserId = uOtherRes.rows[0].id;

    const u2Res = await db.query(
      "INSERT INTO user_accounts (phone_number, is_phone_verified) VALUES ('" + randPhone() + "', TRUE) RETURNING id",
    );
    branchAdminId = u2Res.rows[0].id;
    await db.query(
      'INSERT INTO user_roles (user_id, role, branch_id) VALUES ($1, $2, $3)',
      [branchAdminId, Role.BRANCH_ADMIN, testBranchId],
    );

    const saRes = await db.query(
      "INSERT INTO user_accounts (phone_number, is_phone_verified) VALUES ('" + randPhone() + "', TRUE) RETURNING id",
    );
    superAdminId = saRes.rows[0].id;
    await db.query(
      'INSERT INTO user_roles (user_id, role, branch_id) VALUES ($1, $2, NULL)',
      [superAdminId, Role.SUPER_ADMIN],
    );
  });

  afterAll(async () => {
    if (moduleRef) {
      await moduleRef.close();
    }
    if (isoDb) {
      await isoDb.cleanup();
    }
  });

  it('1. should submit change request with base version, snapshot and visual diff', async () => {
    const req = await changeRequestsService.submitRequest(requesterId, {
      targetPersonId: personId,
      type: ChangeRequestType.EDIT_PERSON,
      proposedChanges: {
        birthDateBs: '2040-05-15',
        occupation: 'Civil Engineer',
      },
      reason: 'Updating verified birth date from family records',
    });

    expect(req.id).toBeDefined();
    expect(req.status).toBe(ChangeRequestStatus.PENDING);
    expect(req.baseVersion).toBe(1);
    expect(req.visualDiff).toBeDefined();
    expect(req.visualDiff?.fields.length).toBeGreaterThan(0);
  });

  it('2. should enforce authorization on getRequestById and listRequests', async () => {
    const req = await changeRequestsService.submitRequest(requesterId, {
      targetPersonId: personId,
      type: ChangeRequestType.EDIT_PERSON,
      proposedChanges: { occupation: 'Data Scientist' },
      reason: 'Privacy and authorization test',
    });

    // Requester can view own request
    const requesterActor = {
      id: requesterId,
      roles: [Role.REGISTERED_USER],
    } as any;
    const selfView = await changeRequestsService.getRequestById(req.id, requesterActor);
    expect(selfView.id).toBe(req.id);

    // Other non-reviewer user cannot view request
    const otherActor = {
      id: otherUserId,
      roles: [Role.REGISTERED_USER],
      roleAssignments: [],
    } as any;
    await expect(
      changeRequestsService.getRequestById(req.id, otherActor),
    ).rejects.toMatchObject({
      response: {
        errorCode: ErrorCode.FORBIDDEN,
      },
    });

    // List requests for member only returns member requests
    const memberList = await changeRequestsService.listRequests(requesterActor);
    expect(memberList.every((r) => r.requesterUserId === requesterId)).toBe(true);
  });

  it('3. should reject self-review of change proposals (recusal requirement)', async () => {
    const req = await changeRequestsService.submitRequest(requesterId, {
      targetPersonId: personId,
      type: ChangeRequestType.EDIT_PERSON,
      proposedChanges: { occupation: 'Doctor' },
      reason: 'Self proposal',
    });

    const requesterAsReviewer = {
      id: requesterId,
      roles: [Role.BRANCH_ADMIN],
      roleAssignments: [{ role: Role.BRANCH_ADMIN, branchId: testBranchId }],
    } as any;

    await expect(
      changeRequestsService.reviewRequest(req.id, requesterAsReviewer, {
        status: ChangeRequestStatus.APPROVED,
        reviewNotes: 'Trying to self approve',
      }),
    ).rejects.toMatchObject({
      response: {
        errorCode: ErrorCode.SELF_ELEVATION_PROHIBITED,
      },
    });
  });

  it('4. should detect stale base version conflict (HTTP 409) and commit CONFLICT_DETECTED state', async () => {
    // 1. Requester submits change request at person version = 1
    const req = await changeRequestsService.submitRequest(requesterId, {
      targetPersonId: personId,
      type: ChangeRequestType.EDIT_PERSON,
      proposedChanges: { occupation: 'Architect' },
      reason: 'Original proposal',
    });
    expect(req.baseVersion).toBe(1);

    // 2. Someone concurrently modifies the person in database, bumping version to 2
    await db.query('UPDATE persons SET version = 2, updated_at = NOW() WHERE id = $1', [personId]);

    // 3. Reviewer attempts to approve stale request -> fails with 409 Conflict
    const adminUser = {
      id: branchAdminId,
      roles: [Role.BRANCH_ADMIN],
      roleAssignments: [{ role: Role.BRANCH_ADMIN, branchId: testBranchId }],
    } as any;

    await expect(
      changeRequestsService.reviewRequest(req.id, adminUser, {
        status: ChangeRequestStatus.APPROVED,
        reviewNotes: 'Approval attempt on stale base version',
      }),
    ).rejects.toMatchObject({
      response: {
        errorCode: ErrorCode.STALE_UPDATE_DETECTED,
      },
    });

    // 4. Assert transaction committed CONFLICT_DETECTED state in database
    const reqRow = await db.query('SELECT status FROM genealogy_change_requests WHERE id = $1', [req.id]);
    expect(reqRow.rows[0].status).toBe('CONFLICT_DETECTED');

    // 5. Assert audit outbox recorded CHANGE_REQUEST_CONFLICT_DETECTED
    const auditRes = await db.query(
      "SELECT * FROM audit_outbox WHERE entity_id = $1 AND action = 'CHANGE_REQUEST_CONFLICT_DETECTED'",
      [req.id],
    );
    expect(auditRes.rows.length).toBe(1);
  });

  it('5. should successfully merge change request on version match and advance person version', async () => {
    // Current person version is 2
    const currentPerson = await db.query('SELECT version FROM persons WHERE id = $1', [personId]);
    const currentVer = currentPerson.rows[0].version;

    // Resubmit or submit fresh request matching current version
    const req = await changeRequestsService.submitRequest(requesterId, {
      targetPersonId: personId,
      type: ChangeRequestType.EDIT_PERSON,
      proposedChanges: {
        primaryNameNepali: 'सुरेश प्रसाद अधिकारी',
        livingStatus: 'LIVING',
        occupation: 'Reviewed civil engineer',
        birthPlace: 'Fictional Pokhara birthplace',
      },
      reason: 'Adding middle name Prasad',
    });
    expect(req.baseVersion).toBe(currentVer);

    const adminUser = {
      id: branchAdminId,
      roles: [Role.BRANCH_ADMIN],
      roleAssignments: [{ role: Role.BRANCH_ADMIN, branchId: testBranchId }],
    } as any;

    const merged = await changeRequestsService.reviewRequest(req.id, adminUser, {
      status: ChangeRequestStatus.APPROVED,
      reviewNotes: 'Approved after verification',
    });

    expect(merged.status).toBe(ChangeRequestStatus.APPROVED);

    // Verify person version advanced
    const updatedPerson = await db.query('SELECT version FROM persons WHERE id = $1', [personId]);
    expect(updatedPerson.rows[0].version).toBe(currentVer + 1);
    const details = await db.query('SELECT occupation, birth_place FROM persons WHERE id = $1', [personId]);
    expect(details.rows[0]).toEqual({ occupation: 'Reviewed civil engineer', birth_place: 'Fictional Pokhara birthplace' });

    // Verify names updated
    const names = await db.query("SELECT full_name FROM person_names WHERE person_id = $1 AND language = 'ne'", [personId]);
    expect(names.rows[0].full_name).toBe('सुरेश प्रसाद अधिकारी');
  });

  it('6. should handle ADD_CHILD change request creation and merge', async () => {
    const req = await changeRequestsService.submitRequest(requesterId, {
      targetPersonId: personId,
      type: ChangeRequestType.ADD_CHILD,
      proposedChanges: {
        gender: 'MALE',
        livingStatus: 'LIVING',
        primaryNameNepali: 'रोहित अधिकारी',
        primaryNameEnglish: 'Rohit Adhikari',
      },
      reason: 'Adding newborn child',
    });

    const adminUser = {
      id: branchAdminId,
      roles: [Role.BRANCH_ADMIN],
      roleAssignments: [{ role: Role.BRANCH_ADMIN, branchId: testBranchId }],
    } as any;

    const approved = await changeRequestsService.reviewRequest(req.id, adminUser, {
      status: ChangeRequestStatus.APPROVED,
      reviewNotes: 'Child verified from birth registration',
    });

    expect(approved.status).toBe(ChangeRequestStatus.APPROVED);

    // Verify child was created and parent_link established
    const links = await db.query('SELECT * FROM parent_links WHERE parent_id = $1', [personId]);
    expect(links.rows.length).toBeGreaterThanOrEqual(1);
    const childId = links.rows[0].child_id;

    const childNames = await db.query('SELECT full_name FROM person_names WHERE person_id = $1', [childId]);
    expect(childNames.rows.some((n: any) => n.full_name === 'रोहित अधिकारी')).toBe(true);
  });

  it('7. should handle BRANCH_TRANSFER with dual-branch authority requirement', async () => {
    const req = await changeRequestsService.submitRequest(requesterId, {
      targetPersonId: personId,
      type: ChangeRequestType.BRANCH_TRANSFER,
      proposedChanges: {
        destinationBranchId: destBranchId,
      },
      reason: 'Permanent migration to Kaski branch',
    });

    // Single branch admin (source branch only) fails dual authority check
    const singleBranchAdmin = {
      id: branchAdminId,
      roles: [Role.BRANCH_ADMIN],
      roleAssignments: [{ role: Role.BRANCH_ADMIN, branchId: testBranchId }],
    } as any;

    await expect(
      changeRequestsService.reviewRequest(req.id, singleBranchAdmin, {
        status: ChangeRequestStatus.APPROVED,
        reviewNotes: 'Trying to approve transfer without destination authority',
      }),
    ).rejects.toMatchObject({
      response: {
        errorCode: ErrorCode.BRANCH_MISMATCH,
      },
    });

    // Super Admin has universal branch authority and succeeds
    const superAdminUser = {
      id: superAdminId,
      roles: [Role.SUPER_ADMIN],
      roleAssignments: [],
    } as any;

    const approved = await changeRequestsService.reviewRequest(req.id, superAdminUser, {
      status: ChangeRequestStatus.APPROVED,
      reviewNotes: 'Transfer approved by Super Admin',
    });

    expect(approved.status).toBe(ChangeRequestStatus.APPROVED);

    // Verify target person branch_id was updated to destination branch
    const pRes = await db.query('SELECT branch_id FROM persons WHERE id = $1', [personId]);
    expect(pRes.rows[0].branch_id).toBe(destBranchId);
  });
  it('8. should approve ADD_SPOUSE request and establish verified confidence and provenance in spouse_links', async () => {
    const spouseNameNe = 'सुनिता अधिकारी';
    const spouseNameEn = 'Sunita Adhikari';

    const req = await changeRequestsService.submitRequest(requesterId, {
      targetPersonId: personId,
      type: ChangeRequestType.ADD_SPOUSE,
      proposedChanges: {
        primaryNameNepali: spouseNameNe,
        primaryNameEnglish: spouseNameEn,
        gender: 'FEMALE',
        marriageDateBs: '2060-02-10',
      },
      reason: 'Adding verified spouse with citizenship certificate',
    });

    const adminActor = {
      id: superAdminId,
      roles: [Role.SUPER_ADMIN],
      roleAssignments: [{ role: Role.SUPER_ADMIN, branchId: null }],
    } as any;

    const approvalResult = await changeRequestsService.reviewRequest(req.id, adminActor, {
      status: ChangeRequestStatus.APPROVED,
      reviewNotes: 'Marriage certificate verified by central authority',
    });

    expect(approvalResult.status).toBe(ChangeRequestStatus.APPROVED);

    // Verify spouse_links entry in database has explicit VERIFIED confidence and provenance
    const spouseRes = await db.query(
      'SELECT confidence, provenance, status FROM spouse_links WHERE person_id = $1',
      [personId],
    );

    expect(spouseRes.rows.length).toBeGreaterThan(0);
    const link = spouseRes.rows[0];
    expect(link.confidence).toBe('VERIFIED');
    expect(link.provenance).toBeDefined();
    expect(link.provenance.changeRequestId).toBe(req.id);
    expect(link.provenance.approvedBy).toBe(superAdminId);
  });
  it('corrects a spouse proposal without changing genealogy until independent approval', async () => {
    const target = (await db.query(
      "INSERT INTO persons (gender,living_status,branch_id,generation,version) VALUES ('OTHER','LIVING',$1,3,1) RETURNING *",
      [testBranchId],
    )).rows[0];
    const reviewer = {id: superAdminId, roles: [Role.SUPER_ADMIN], roleAssignments: []} as any;
    const original = {primaryNameNepali: 'काल्पनिक नाम', primaryNameEnglish: 'Fictional original',
      gender: 'OTHER', livingStatus: 'DECEASED', evidenceNotes: 'Retain fictional evidence note'};
    const request = await changeRequestsService.submitRequest(requesterId, {
      targetPersonId: target.id, type: ChangeRequestType.ADD_SPOUSE,
      proposedChanges: original, reason: 'Fictional spouse correction lifecycle',
    });
    await changeRequestsService.requestCorrection(request.id, reviewer, 'Correct the fictional spelling');
    const corrected = {...original, primaryNameNepali: 'काल्पनिक सच्याइएको नाम', primaryNameEnglish: 'Fictional corrected', gender: 'FEMALE'};
    await expect(changeRequestsService.resubmit(request.id, otherUserId, {
      proposedChanges: corrected, reason: 'Foreign account correction',
    })).rejects.toThrow('Only the requester');
    const pending = await changeRequestsService.resubmit(request.id, requesterId, {
      proposedChanges: corrected, reason: 'Corrected fictional spelling',
    });
    expect(pending.status).toBe(ChangeRequestStatus.PENDING);
    expect((await db.query('SELECT proposed_changes FROM genealogy_change_requests WHERE id=$1', [request.id])).rows[0].proposed_changes).toEqual(corrected);
    expect((await db.query('SELECT * FROM persons WHERE id=$1', [target.id])).rows[0]).toEqual(target);
    expect((await db.query('SELECT * FROM spouse_links WHERE person_id=$1 OR spouse_id=$1', [target.id])).rows).toEqual([]);
    const approved = await changeRequestsService.reviewRequest(request.id, reviewer, {
      status: ChangeRequestStatus.APPROVED, reviewNotes: 'Independent fictional verification',
    });
    expect(approved.status).toBe(ChangeRequestStatus.APPROVED);
    const links = (await db.query('SELECT spouse_id,confidence,provenance FROM spouse_links WHERE person_id=$1', [target.id])).rows;
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({confidence: 'VERIFIED', provenance: {changeRequestId: request.id, approvedBy: superAdminId}});
    expect((await db.query('SELECT gender,living_status FROM persons WHERE id=$1', [links[0].spouse_id])).rows[0]).toEqual({gender: 'FEMALE', living_status: 'DECEASED'});
    expect((await db.query("SELECT full_name FROM person_names WHERE person_id=$1 AND language='en'", [links[0].spouse_id])).rows[0].full_name).toBe('Fictional corrected');
    await expect(changeRequestsService.resubmit(request.id, requesterId, {proposedChanges: original})).rejects.toThrow('Only correction-requested');
  });

  it('corrects a biological parent proposal without changing genealogy before independent approval', async () => {
    const target = (await db.query(
      "INSERT INTO persons (gender,living_status,branch_id,generation,version) VALUES ('OTHER','LIVING',$1,3,1) RETURNING *", [testBranchId],
    )).rows[0];
    const reviewer = {id: superAdminId, roles: [Role.SUPER_ADMIN], roleAssignments: []} as any;
    const original = {primaryNameNepali: 'काल्पनिक अभिभावक', primaryNameEnglish: 'Fictional parent original',
      gender: 'MALE', livingStatus: 'DECEASED', evidenceNotes: 'Retain fictional parent evidence'};
    const request = await changeRequestsService.submitRequest(requesterId, {
      targetPersonId: target.id, type: ChangeRequestType.ADD_PARENT,
      proposedChanges: original, reason: 'Fictional biological parent correction lifecycle',
    });
    await changeRequestsService.requestCorrection(request.id, reviewer, 'Correct the fictional parent spelling');
    const corrected = {...original, primaryNameNepali: 'सच्याइएको काल्पनिक अभिभावक', primaryNameEnglish: 'Fictional parent corrected', gender: 'UNKNOWN'};
    await expect(changeRequestsService.resubmit(request.id, otherUserId, {proposedChanges: corrected})).rejects.toThrow('Only the requester');
    expect((await changeRequestsService.resubmit(request.id, requesterId, {proposedChanges: corrected})).status).toBe(ChangeRequestStatus.PENDING);
    expect((await db.query('SELECT proposed_changes FROM genealogy_change_requests WHERE id=$1', [request.id])).rows[0].proposed_changes).toEqual(corrected);
    expect((await db.query('SELECT * FROM persons WHERE id=$1', [target.id])).rows[0]).toEqual(target);
    expect((await db.query('SELECT * FROM parent_links WHERE child_id=$1', [target.id])).rows).toEqual([]);
    expect((await changeRequestsService.reviewRequest(request.id, reviewer, {status: ChangeRequestStatus.APPROVED,
      reviewNotes: 'Independent fictional biological-parent verification'})).status).toBe(ChangeRequestStatus.APPROVED);
    const links = (await db.query('SELECT parent_id,parent_type,confidence FROM parent_links WHERE child_id=$1', [target.id])).rows;
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({parent_type: 'BIOLOGICAL', confidence: 'VERIFIED'});
    expect((await db.query('SELECT gender,living_status FROM persons WHERE id=$1', [links[0].parent_id])).rows[0]).toEqual({gender: 'UNKNOWN', living_status: 'DECEASED'});
    expect((await db.query("SELECT full_name FROM person_names WHERE person_id=$1 AND language='en'", [links[0].parent_id])).rows[0].full_name).toBe('Fictional parent corrected');
    await expect(changeRequestsService.resubmit(request.id, requesterId, {proposedChanges: original})).rejects.toThrow('Only correction-requested');
  });

  it.each([
    [ChangeRequestType.ADD_PARENT, 'parentPersonId'],
    [ChangeRequestType.ADD_SPOUSE, 'spousePersonId'],
  ] as const)('links a selected existing person only after independent cross-branch approval: %s', async (type, key) => {
    const target = (await db.query(
      "INSERT INTO persons(gender,living_status,branch_id,generation,version) VALUES('OTHER','LIVING',$1,3,1) RETURNING *", [testBranchId],
    )).rows[0];
    const relative = (await db.query(
      "INSERT INTO persons(gender,living_status,branch_id,generation,version) VALUES('UNKNOWN','UNKNOWN',$1,2,1) RETURNING *", [destBranchId],
    )).rows[0];
    const global = {id: superAdminId, roles: [Role.SUPER_ADMIN], roleAssignments: []} as any;
    const branch = {id: branchAdminId, roles: [Role.BRANCH_ADMIN],
      roleAssignments: [{role: Role.BRANCH_ADMIN, branchId: testBranchId}]} as any;
    const proposed = {[key]: relative.id};
    const req = await changeRequestsService.submitRequest(requesterId, {
      targetPersonId: target.id, type, proposedChanges: proposed, reason: 'Synthetic existing-person relationship',
    });
    const parent = type === ChangeRequestType.ADD_PARENT;
    const graph = async () => (await db.query(parent
      ? 'SELECT * FROM parent_links WHERE child_id=$1'
      : 'SELECT * FROM spouse_links WHERE person_id=$1 OR spouse_id=$1', [target.id])).rows;
    expect(await graph()).toEqual([]);
    await changeRequestsService.requestCorrection(req.id, global, 'Clarify the synthetic relationship reason');
    await changeRequestsService.resubmit(req.id, requesterId, {
      proposedChanges: proposed, reason: 'Clarified relationship to the same selected person',
    });
    expect((await db.query('SELECT proposed_changes FROM genealogy_change_requests WHERE id=$1', [req.id])).rows[0].proposed_changes).toEqual(proposed);
    expect(await graph()).toEqual([]);
    await expect(changeRequestsService.reviewRequest(req.id,
      {...global, id: requesterId}, {status: ChangeRequestStatus.APPROVED, reviewNotes: 'Unauthorized self review'})).rejects.toThrow('own change proposals');
    await expect(changeRequestsService.reviewRequest(req.id, branch,
      {status: ChangeRequestStatus.APPROVED, reviewNotes: 'Single branch review'})).rejects.toThrow(/both branches/);
    expect(await graph()).toEqual([]);
    expect((await db.query('SELECT * FROM persons WHERE id=$1', [target.id])).rows[0]).toEqual(target);
    expect((await db.query('SELECT * FROM persons WHERE id=$1', [relative.id])).rows[0]).toEqual(relative);
    const before = Number((await db.query('SELECT count(*) FROM persons')).rows[0].count);
    expect((await changeRequestsService.reviewRequest(req.id, global, {
      status: ChangeRequestStatus.APPROVED, reviewNotes: 'Independent synthetic cross-branch verification',
    })).status).toBe(ChangeRequestStatus.APPROVED);
    expect(Number((await db.query('SELECT count(*) FROM persons')).rows[0].count)).toBe(before);
    expect((await db.query('SELECT * FROM persons WHERE id=$1', [relative.id])).rows[0]).toEqual(relative);
    const links = await graph();
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject(parent
      ? {parent_id: relative.id, child_id: target.id, parent_type: 'BIOLOGICAL', confidence: 'VERIFIED', created_by: superAdminId}
      : {person_id: target.id, spouse_id: relative.id, confidence: 'VERIFIED', provenance: {changeRequestId: req.id, approvedBy: superAdminId}});
  });

  it('retains terminal decisions on resubmission and permits only owned requested corrections/conflicts', async()=>{
    for(const status of ['PENDING','APPROVED','REJECTED','ESCALATED']) {
      const req=await changeRequestsService.submitRequest(requesterId,{targetPersonId:personId,type:ChangeRequestType.EDIT_PERSON,proposedChanges:{birthPlace:'Synthetic place'},reason:'Synthetic state guard regression'});
      await db.query('UPDATE genealogy_change_requests SET status=$2 WHERE id=$1',[req.id,status]);
      const before=(await db.query('SELECT status,version,resubmission_count FROM genealogy_change_requests WHERE id=$1',[req.id])).rows[0];
      await expect(changeRequestsService.resubmit(req.id,requesterId,{proposedChanges:{birthPlace:'Should not apply'}})).rejects.toThrow('Only correction-requested');
      expect((await db.query('SELECT status,version,resubmission_count FROM genealogy_change_requests WHERE id=$1',[req.id])).rows[0]).toEqual(before);
    }
    const req=await changeRequestsService.submitRequest(requesterId,{targetPersonId:personId,type:ChangeRequestType.EDIT_PERSON,proposedChanges:{birthPlace:'Synthetic original'},reason:'Synthetic correction regression'});
    await db.query("UPDATE genealogy_change_requests SET status='CORRECTION_REQUESTED' WHERE id=$1",[req.id]);
    await expect(changeRequestsService.resubmit(req.id,otherUserId,{proposedChanges:{birthPlace:'Foreign'}})).rejects.toThrow('Only the requester');
    const saved=await changeRequestsService.resubmit(req.id,requesterId,{proposedChanges:{birthPlace:'Synthetic corrected'},reason:'Requested correction'});
    expect(saved.status).toBe('PENDING');expect(saved.resubmissionCount).toBe(1);
  });

  it('retains terminal decisions when reviewers request corrections or escalate', async () => {
    const reviewer = {id: superAdminId, roles: [Role.SUPER_ADMIN], roleAssignments: []} as any;
    for (const status of ['APPROVED', 'REJECTED', 'WITHDRAWN', 'SUPERSEDED']) {
      const req = await changeRequestsService.submitRequest(requesterId, {
        targetPersonId: personId, type: ChangeRequestType.EDIT_PERSON,
        proposedChanges: {birthPlace: 'Synthetic unchanged place'}, reason: 'Terminal transition regression',
      });
      await db.query('UPDATE genealogy_change_requests SET status=$2 WHERE id=$1', [req.id, status]);
      const before = (await db.query('SELECT * FROM genealogy_change_requests WHERE id=$1', [req.id])).rows[0];
      const transitions = (await db.query('SELECT * FROM workflow_state_transitions WHERE entity_id=$1 ORDER BY id', [req.id])).rows;
      for (const operation of ['requestCorrection', 'escalate'] as const) {
        await expect(changeRequestsService[operation](req.id, reviewer, 'Must not reopen')).rejects.toThrow('Cannot modify a terminal change request');
      }
      expect((await db.query('SELECT * FROM genealogy_change_requests WHERE id=$1', [req.id])).rows[0]).toEqual(before);
      expect((await db.query('SELECT * FROM workflow_state_transitions WHERE entity_id=$1 ORDER BY id', [req.id])).rows).toEqual(transitions);
    }
  });

  it('applies branch filters together with requester ownership and reviewer branch isolation', async () => {
    // Earlier branch-transfer acceptance intentionally moves the shared person.
    // This regression owns both branch fixtures and must not depend on test order.
    const selectedPerson = (await db.query(
      "INSERT INTO persons (gender, living_status, branch_id, generation, version) VALUES ('OTHER', 'LIVING', $1, 2, 1) RETURNING id",
      [testBranchId],
    )).rows[0].id;
    const otherPerson = (await db.query(
      "INSERT INTO persons (gender, living_status, branch_id, generation, version) VALUES ('OTHER', 'LIVING', $1, 2, 1) RETURNING id",
      [destBranchId],
    )).rows[0].id;
    const own = await changeRequestsService.submitRequest(requesterId, {targetPersonId: selectedPerson, type: ChangeRequestType.EDIT_PERSON, proposedChanges: {occupation: 'Synthetic filtered'}, reason: 'Branch filter regression'});
    const otherBranch = await changeRequestsService.submitRequest(requesterId, {targetPersonId: otherPerson, type: ChangeRequestType.EDIT_PERSON, proposedChanges: {occupation: 'Synthetic other branch'}, reason: 'Branch filter regression'});
    const foreign = await changeRequestsService.submitRequest(otherUserId, {targetPersonId: selectedPerson, type: ChangeRequestType.EDIT_PERSON, proposedChanges: {occupation: 'Synthetic other requester'}, reason: 'Branch filter regression'});
    const global = {id: superAdminId, roles: [Role.SUPER_ADMIN], roleAssignments: []} as any;
    const member = {id: requesterId, roles: [Role.REGISTERED_USER], roleAssignments: []} as any;
    const branchReviewer = {id: branchAdminId, roles: [Role.BRANCH_ADMIN], roleAssignments: [{role: Role.BRANCH_ADMIN, branchId: testBranchId}]} as any;
    const globalRows = await changeRequestsService.listRequests(global, {branchId: testBranchId});
    expect(globalRows.map(r => r.id)).toEqual(expect.arrayContaining([own.id, foreign.id]));
    expect(globalRows.map(r => r.id)).not.toContain(otherBranch.id);
    const memberRows = await changeRequestsService.listRequests(member, {branchId: testBranchId});
    expect(memberRows.map(r => r.id)).toContain(own.id);
    expect(memberRows.map(r => r.id)).not.toContain(foreign.id);
    expect(memberRows.map(r => r.id)).not.toContain(otherBranch.id);
    expect((await changeRequestsService.listRequests(branchReviewer, {branchId: destBranchId})).map(r => r.id)).not.toContain(otherBranch.id);
  });

  it('defaults missing gender to UNKNOWN without penalising female duplicates or inventing spouse sex (F-1)', async () => {
    const femaleRes = await db.query<{ id: string }>(
      `INSERT INTO persons (gender, living_status, branch_id, generation, birth_year_bs, version)
       VALUES ('FEMALE', 'LIVING', $1, 4, 2042, 1) RETURNING id`,
      [testBranchId],
    );
    const femaleId = femaleRes.rows[0].id;
    await db.query(
      `INSERT INTO person_names (person_id, first_name, last_name, full_name, language, is_primary)
       VALUES ($1, 'कमला', 'अधिकारी', 'कमला अधिकारी', 'ne', TRUE),
              ($1, 'Kamala', 'Adhikari', 'Kamala Adhikari', 'en', TRUE)`,
      [femaleId],
    );

    const reviewer = { id: superAdminId, roles: [Role.SUPER_ADMIN], roleAssignments: [] } as any;

    // 1. NEW_PERSON without gender must NOT default to MALE (which triggers E3-1 sexMismatch -0.40 against FEMALE).
    const dupReq = await changeRequestsService.submitRequest(requesterId, {
      type: ChangeRequestType.NEW_PERSON,
      proposedChanges: {
        primaryNameNepali: 'कमला अधिकारी',
        primaryNameEnglish: 'Kamala Adhikari',
        branchId: testBranchId,
        birthYearBs: 2042,
      },
      reason: 'Fictional duplicate detection without gender specified',
    });
    await expect(
      changeRequestsService.reviewRequest(dupReq.id, reviewer, {
        status: ChangeRequestStatus.APPROVED,
        reviewNotes: 'Should hit duplicate stop without sex penalty',
      }),
    ).rejects.toMatchObject({ response: { errorCode: ErrorCode.DUPLICATE_CANDIDATE_DETECTED } });

    // 2. NEW_PERSON with no duplicate and missing gender records UNKNOWN.
    const newReq = await changeRequestsService.submitRequest(requesterId, {
      type: ChangeRequestType.NEW_PERSON,
      proposedChanges: {
        primaryNameNepali: 'निर्मला अधिकारी',
        primaryNameEnglish: 'Nirmala Adhikari',
        branchId: testBranchId,
        birthYearBs: 2048,
      },
      reason: 'Fictional person without gender',
    });
    await changeRequestsService.reviewRequest(newReq.id, reviewer, {
      status: ChangeRequestStatus.APPROVED,
      reviewNotes: 'Approved without gender',
    });
    const newPersonRow = await db.query<{ gender: string }>(
      `SELECT p.gender FROM persons p JOIN person_names pn ON pn.person_id = p.id
       WHERE pn.full_name = 'Nirmala Adhikari'`,
    );
    expect(newPersonRow.rows[0]?.gender).toBe('UNKNOWN');

    // 3. ADD_SPOUSE, ADD_CHILD, ADD_PARENT without gender record UNKNOWN (never invented).
    const spouseReq = await changeRequestsService.submitRequest(requesterId, {
      targetPersonId: femaleId,
      type: ChangeRequestType.ADD_SPOUSE,
      proposedChanges: {
        primaryNameNepali: 'अज्ञात जीवनसाथी',
        primaryNameEnglish: 'Fictional Spouse UnknownGender',
      },
      reason: 'Spouse without gender specified',
    });
    await changeRequestsService.reviewRequest(spouseReq.id, reviewer, {
      status: ChangeRequestStatus.APPROVED,
      reviewNotes: 'Approved spouse without gender',
    });
    const spouseRow = await db.query<{ gender: string }>(
      `SELECT p.gender FROM spouse_links s JOIN persons p ON p.id = s.spouse_id WHERE s.person_id = $1`,
      [femaleId],
    );
    expect(spouseRow.rows[0]?.gender).toBe('UNKNOWN');

    const childReq = await changeRequestsService.submitRequest(requesterId, {
      targetPersonId: femaleId,
      type: ChangeRequestType.ADD_CHILD,
      proposedChanges: {
        primaryNameNepali: 'अज्ञात सन्तान',
        primaryNameEnglish: 'Fictional Child UnknownGender',
      },
      reason: 'Child without gender specified',
    });
    await changeRequestsService.reviewRequest(childReq.id, reviewer, {
      status: ChangeRequestStatus.APPROVED,
      reviewNotes: 'Approved child without gender',
    });
    const childRow = await db.query<{ gender: string }>(
      `SELECT p.gender FROM parent_links pl JOIN persons p ON p.id = pl.child_id WHERE pl.parent_id = $1`,
      [femaleId],
    );
    expect(childRow.rows[0]?.gender).toBe('UNKNOWN');

    const parentReq = await changeRequestsService.submitRequest(requesterId, {
      targetPersonId: femaleId,
      type: ChangeRequestType.ADD_PARENT,
      proposedChanges: {
        primaryNameNepali: 'अज्ञात अभिभावक',
        primaryNameEnglish: 'Fictional Parent UnknownGender',
      },
      reason: 'Parent without gender specified',
    });
    await changeRequestsService.reviewRequest(parentReq.id, reviewer, {
      status: ChangeRequestStatus.APPROVED,
      reviewNotes: 'Approved parent without gender',
    });
    const parentRow = await db.query<{ gender: string }>(
      `SELECT p.gender FROM parent_links pl JOIN persons p ON p.id = pl.parent_id WHERE pl.child_id = $1`,
      [femaleId],
    );
    expect(parentRow.rows[0]?.gender).toBe('UNKNOWN');
  });

});
