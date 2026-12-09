import { ChangeRequestsService } from '../src/modules/change-requests/change-requests.service';
import { DiffService } from '../src/modules/change-requests/diff.service';
import { ChangeRequestType, ChangeRequestStatus, Gender, Role } from '@kashyap/contracts';

describe('ChangeRequestsService (Genealogy Change Governance & Workflow)', () => {
  let changeRequestsService: ChangeRequestsService;
  let mockDb: any;
  let mockPersonRepo: any;
  let mockBranchRepo: any;
  let mockAuditOutboxRepo: any;
  let diffService: DiffService;

  it.each(['PENDING','APPROVED','REJECTED','WITHDRAWN','ESCALATED'])('does not reopen %s through resubmission', async status => {
    const query=jest.fn().mockResolvedValueOnce({rows:[{id:'request',requester_user_id:'owner',status}]});
    mockDb.transaction.mockImplementation((cb:any)=>cb({query}));
    await expect(changeRequestsService.resubmit('request','owner',{proposedChanges:{birthPlace:'Synthetic'}})).rejects.toThrow('Only correction-requested');
    expect(query).toHaveBeenCalledTimes(1);
    expect(mockAuditOutboxRepo.recordAuditIntent).not.toHaveBeenCalled();
  });

  describe.each(['requestCorrection', 'escalate'] as const)('%s terminal-state boundary', operation => {
    it.each(['APPROVED', 'REJECTED', 'WITHDRAWN', 'SUPERSEDED'])('retains %s without transition or audit writes', async status => {
      const query = jest.fn().mockResolvedValue({rows: [{id: 'request', requester_user_id: 'owner', status}]});
      mockDb.transaction.mockImplementation((cb: any) => cb({query}));
      jest.spyOn(changeRequestsService as any, 'validateBranchAuthority').mockResolvedValue(undefined);
      jest.spyOn(changeRequestsService as any, 'validateFamilyRecusal').mockResolvedValue(undefined);
      await expect(changeRequestsService[operation]('request', {id: 'reviewer', roles: [Role.SUPER_ADMIN]} as any, 'Synthetic review notes')).rejects.toThrow('Cannot modify a terminal change request');
      expect(query).toHaveBeenCalledTimes(1);
      expect(mockAuditOutboxRepo.recordAuditIntent).not.toHaveBeenCalled();
    });
  });

  it.each([false, true])('applies requested branch filter while retaining member scope (reviewer=%s)', async reviewer => {
    mockDb.query.mockResolvedValue({ rows: [] });
    const actor = reviewer ? {id: 'reviewer', roles: [Role.SUPER_ADMIN], roleAssignments: []} : {id: 'owner', roles: [Role.REGISTERED_USER], roleAssignments: []};
    await changeRequestsService.listRequests(actor as any, {branchId: '11111111-1111-4111-8111-111111111111', status: ChangeRequestStatus.PENDING});
    const [sql, params] = mockDb.query.mock.calls[0];
    expect(sql).toMatch(/AND p\.branch_id = \$\d+/);
    expect(params).toEqual(reviewer ? ['11111111-1111-4111-8111-111111111111', 'PENDING'] : ['owner', '11111111-1111-4111-8111-111111111111', 'PENDING']);
    if (!reviewer) expect(sql).toMatch(/AND r\.requester_user_id = \$\d+/);
  });

  it('rejects malformed branch selections before database access', async () => {
    await expect(changeRequestsService.listRequests({id: 'owner', roles: [Role.REGISTERED_USER], roleAssignments: []} as any, {branchId: 'not-a-uuid'})).rejects.toThrow('Valid branch ID required');
    expect(mockDb.query).not.toHaveBeenCalled();
  });

  beforeEach(() => {
    diffService = new DiffService();

    mockDb = {
      query: jest.fn(),
      transaction: jest.fn((cb) => cb({
        query: jest.fn(async (sql, params) => {
          if (sql.includes('FROM persons WHERE id = $1')) {
            return {
              rows: [{
                id: params[0],
                version: 1,
                branch_id: 'b-001',
                gender: 'MALE',
                living_status: 'LIVING',
                generation: 4,
              }],
            };
          }
          if (sql.includes('FROM person_names WHERE person_id = $1')) {
            return {
              rows: [
                { language: 'ne', full_name: 'दिनेश अधिकारी' },
                { language: 'en', full_name: 'Dinesh Adhikari' },
              ],
            };
          }
          if (sql.includes('INSERT INTO genealogy_change_requests')) {
            return {
              rows: [{
                id: 'chg_123',
                target_person_id: params[0],
                requester_user_id: params[1],
                type: params[2],
                base_version: params[3],
                version: 1,
                proposed_changes: JSON.parse(params[4]),
                reason: params[6],
                status: 'PENDING',
                resubmission_count: 0,
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
              }],
            };
          }
          if (sql.includes('SELECT * FROM genealogy_change_requests WHERE id = $1 FOR UPDATE')) {
            return {
              rows: [{
                id: params[0],
                target_person_id: 'p-401',
                requester_user_id: 'u-401',
                type: ChangeRequestType.EDIT_PERSON,
                base_version: 1,
                version: 1,
                proposed_changes: { birthPlace: 'पोखरा' },
                reason: 'Correction',
                status: 'PENDING',
                resubmission_count: 0,
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
              }],
            };
          }
          if (sql.includes('UPDATE genealogy_change_requests')) {
            return {
              rows: [{
                id: params[params.length - 1],
                target_person_id: 'p-401',
                requester_user_id: 'u-401',
                type: ChangeRequestType.EDIT_PERSON,
                base_version: 1,
                version: 2,
                status: sql.includes('APPROVED') ? 'APPROVED' : 'REJECTED',
                review_notes: sql.includes('APPROVED') ? 'Verified' : 'Rejected',
                reviewed_by: 'u-admin',
                reviewed_at: new Date().toISOString(),
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
              }],
            };
          }
          return { rows: [] };
        }),
      })),
    };

    mockPersonRepo = {
      findById: jest.fn(async (id) => ({ id, version: 1, branch_id: 'b-001' })),
    };

    mockBranchRepo = {
      findById: jest.fn(async (id) => ({ id, name_nepali: 'कास्की शाखा' })),
    };

    mockAuditOutboxRepo = {
      recordAuditIntent: jest.fn(async () => {}),
    };

    const mockLinkRepo: any = {
      checkWouldCreateCycle: jest.fn(async () => false),
      acquireGraphMutationLock: jest.fn(async () => {}),
    };
    const mockDuplicateService: any = {
      evaluateProposedPerson: jest.fn(async () => []),
      mergePersons: jest.fn(async () => ({})),
    };
    changeRequestsService = new ChangeRequestsService(
      mockDb,
      mockPersonRepo,
      mockBranchRepo,
      mockLinkRepo,
      mockAuditOutboxRepo,
      diffService,
      mockDuplicateService,
    );
  });

  it('should submit a genealogy change request with proposed diffs', async () => {
    const req = await changeRequestsService.submitRequest('u-401', {
      targetPersonId: 'p-401',
      type: ChangeRequestType.EDIT_PERSON,
      proposedChanges: {
        birthPlace: 'कास्कीकोट, पोखरा',
        occupation: 'Software Engineer',
      },
      reason: 'Updating birth place and professional details',
    });

    expect(req).toBeDefined();
    expect(req.status).toBe(ChangeRequestStatus.PENDING);
    expect(req.requesterUserId).toBe('u-401');
    expect(req.proposedChanges.birthPlace).toBe('कास्कीकोट, पोखरा');
    expect(req.visualDiff).toBeDefined();
    expect(req.visualDiff?.fields.length).toBeGreaterThan(0);
  });

  it('should allow branch admin to review and approve change request', async () => {
    const adminUser = {
      id: 'u-admin',
      roles: [Role.BRANCH_ADMIN],
      roleAssignments: [{ role: Role.BRANCH_ADMIN, branchId: 'b-001' }],
    };

    const reviewed = await changeRequestsService.reviewRequest('chg_123', adminUser as any, {
      status: ChangeRequestStatus.APPROVED,
      reviewNotes: 'Verified with family elder',
    });

    expect(reviewed.status).toBe(ChangeRequestStatus.APPROVED);
    expect(reviewed.reviewedByUserId).toBe('u-admin');
  });

  it('should allow branch admin to reject change request with notes', async () => {
    const adminUser = {
      id: 'u-admin',
      roles: [Role.BRANCH_ADMIN],
      roleAssignments: [{ role: Role.BRANCH_ADMIN, branchId: 'b-001' }],
    };

    const reviewed = await changeRequestsService.reviewRequest('chg_123', adminUser as any, {
      status: ChangeRequestStatus.REJECTED,
      reviewNotes: 'Contradicts verified 4-generation lineage',
    });

    expect(reviewed.status).toBe(ChangeRequestStatus.REJECTED);
  });

  describe('missing gender defaults to UNKNOWN without inventing sex (F-1)', () => {
    let evaluateSpy: jest.Mock;
    const reviewer = { id: 'u-admin', roles: [Role.SUPER_ADMIN], roleAssignments: [] };

    beforeEach(() => {
      evaluateSpy = jest.fn(async () => []);
      changeRequestsService = new ChangeRequestsService(
        mockDb,
        mockPersonRepo,
        mockBranchRepo,
        { checkWouldCreateCycle: jest.fn(async () => false) } as never,
        mockAuditOutboxRepo,
        diffService,
        { evaluateProposedPerson: evaluateSpy, mergePersons: jest.fn(async () => ({})) } as never,
      );
    });

    function setupApprovalTx(
      requestType: ChangeRequestType,
      proposedChanges: Record<string, unknown>,
      targetPerson?: { id: string; gender: string },
    ) {
      const insertedGenders: unknown[] = [];
      const query = jest.fn(async (sql: string, params: unknown[] = []) => {
        if (sql.includes('SELECT * FROM genealogy_change_requests WHERE id = $1 FOR UPDATE')) {
          return {
            rows: [{
              id: 'chg_gender_1',
              target_person_id: targetPerson?.id ?? null,
              requester_user_id: 'u-req',
              request_type: requestType,
              base_version: targetPerson ? 1 : 0,
              version: 1,
              proposed_changes: proposedChanges,
              reason: 'Fictional missing gender test',
              status: ChangeRequestStatus.PENDING,
              resubmission_count: 0,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            }],
          };
        }
        if (sql.includes('SELECT * FROM persons WHERE id = $1 FOR UPDATE')) {
          return {
            rows: targetPerson
              ? [{ id: targetPerson.id, branch_id: 'b-001', generation: 3, version: 1, gender: targetPerson.gender }]
              : [],
          };
        }
        if (sql.includes('SELECT branch_id FROM persons WHERE id = $1') || sql.includes('SELECT * FROM persons WHERE id = $1')) {
          return { rows: [{ id: params[0], branch_id: 'b-001' }] };
        }
        if (sql.includes('INSERT INTO persons')) {
          insertedGenders.push(params[0]);
          return { rows: [{ id: 'p-new-1', gender: params[0], branch_id: 'b-001', generation: 3, version: 1 }] };
        }
        if (sql.includes('UPDATE genealogy_change_requests')) {
          return {
            rows: [{
              id: 'chg_gender_1',
              target_person_id: targetPerson?.id ?? null,
              requester_user_id: 'u-req',
              request_type: requestType,
              base_version: targetPerson ? 1 : 0,
              version: 2,
              proposed_changes: proposedChanges,
              reason: 'Fictional missing gender test',
              status: ChangeRequestStatus.APPROVED,
              resubmission_count: 0,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            }],
          };
        }
        return { rows: [] };
      });
      mockDb.transaction.mockImplementation((cb: (client: { query: typeof query }) => unknown) => cb({ query }));
      return insertedGenders;
    }

    it('NEW_PERSON defaults missing gender to UNKNOWN in both duplicate evaluation and insert', async () => {
      const insertedGenders = setupApprovalTx(ChangeRequestType.NEW_PERSON, {
        primaryNameNepali: 'काल्पनिक व्यक्ति',
        primaryNameEnglish: 'Fictional Person',
        branchId: 'b-001',
      });

      await changeRequestsService.reviewRequest('chg_gender_1', reviewer as never, {
        status: ChangeRequestStatus.APPROVED,
        reviewNotes: 'Approved without gender specified',
      });

      expect(evaluateSpy).toHaveBeenCalledWith(
        expect.objectContaining({ gender: Gender.UNKNOWN }),
        undefined,
        expect.anything(),
      );
      expect(insertedGenders).toEqual([Gender.UNKNOWN]);
    });

    it.each([
      [ChangeRequestType.ADD_CHILD, 'MALE'],
      [ChangeRequestType.ADD_PARENT, 'FEMALE'],
      [ChangeRequestType.ADD_SPOUSE, 'MALE'],
      [ChangeRequestType.ADD_SPOUSE, 'FEMALE'],
    ] as const)('%s for %s target defaults missing gender to UNKNOWN without inventing sex', async (type, targetGender) => {
      const insertedGenders = setupApprovalTx(
        type,
        { primaryNameNepali: 'काल्पनिक नातेदार', primaryNameEnglish: 'Fictional Relative' },
        { id: 'p-target-1', gender: targetGender },
      );

      await changeRequestsService.reviewRequest('chg_gender_1', reviewer as never, {
        status: ChangeRequestStatus.APPROVED,
        reviewNotes: 'Approved without gender specified',
      });

      expect(insertedGenders).toEqual([Gender.UNKNOWN]);
    });
  });
});
