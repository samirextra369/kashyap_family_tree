/**
 * Profile-visibility predicate shared by Person search and duplicate/match candidate lookup, so a hidden
 * Person is never returned (or scored) for a viewer who could not search for it. Extracted unchanged from
 * PersonRepository.searchPersons (E3-1); SQL uses the alias `p` for `persons`.
 */
export interface PersonVisibilityViewer {
  userId?: string;
  personId?: string;
  roles?: string[];
  roleAssignments?: Array<{ role: string; branchId?: string | null }>;
  branchIds?: string[];
  isVerifiedMember?: boolean;
}

export function appendPersonVisibilityConditions(
  viewer: PersonVisibilityViewer | undefined,
  params: unknown[],
  conditions: string[],
  options: { includeArchived?: boolean } = {},
): void {
  const isSuperAdmin = viewer?.roles?.some((r) => r === 'SUPER_ADMIN' || r === 'CENTRAL_ADMIN');
  let branchAdminBranches: string[] = [];

  if (viewer?.roleAssignments && viewer.roleAssignments.length > 0) {
    // Authoritative roleAssignments present: strictly determine admin branches from assignments
    branchAdminBranches = viewer.roleAssignments
      .filter((ra) => (ra.role === 'BRANCH_ADMIN' || ra.role === 'BRANCH_VERIFIER') && ra.branchId)
      .map((ra) => ra.branchId as string);
  } else if (viewer?.branchIds && (viewer.roles?.includes('BRANCH_ADMIN') || viewer.roles?.includes('BRANCH_VERIFIER'))) {
    // Fallback only when roleAssignments is absent
    branchAdminBranches = [...viewer.branchIds];
  }

  if (isSuperAdmin && options.includeArchived) {
    // Super admin can search archived records when explicitly requested
  } else if (branchAdminBranches.length > 0 && options.includeArchived) {
    params.push(branchAdminBranches);
    conditions.push(`(p.is_archived = FALSE OR (p.is_archived = TRUE AND p.branch_id = ANY($${params.length})))`);
  } else {
    // Regular users and guests only see active records
    conditions.push('p.is_archived = FALSE');
  }

  // Unauthenticated guest: strictly ONLY sees PUBLIC profiles
  // Authenticated member: sees PUBLIC, VERIFIED_COMMUNITY, their own claimed record, or branch admin scope;
  // IMMEDIATE_FAMILY requires a verified family relation
  if (isSuperAdmin) return;
  if (viewer?.userId) {
    const isVerified = Boolean(viewer.isVerifiedMember || viewer.roles?.includes('VERIFIED_MEMBER') || viewer.roles?.includes('SUPER_ADMIN'));
    // RELATIVES lists the record for verified members (field-level distance gating is in the privacy engine).
    const allowedVisibilities = isVerified ? "('PUBLIC', 'VERIFIED_COMMUNITY', 'RELATIVES')" : "('PUBLIC')";
    params.push(viewer.userId);
    const uParam = params.length;

    let immFamilyCond = '';
    if (viewer.personId) {
      params.push(viewer.personId);
      const pParam = params.length;
      immFamilyCond = ` OR (p.profile_visibility IN ('IMMEDIATE_FAMILY', 'RELATIVES') AND (p.id = $${pParam} OR p.id IN (SELECT spouse_id FROM spouse_links WHERE person_id = $${pParam} AND (status IS NULL OR status <> 'CANCELLED') AND confidence = 'VERIFIED' UNION SELECT person_id FROM spouse_links WHERE spouse_id = $${pParam} AND (status IS NULL OR status <> 'CANCELLED') AND confidence = 'VERIFIED' UNION SELECT parent_id FROM parent_links WHERE child_id = $${pParam} AND confidence = 'VERIFIED' UNION SELECT child_id FROM parent_links WHERE parent_id = $${pParam} AND confidence = 'VERIFIED')))`;
    }

    if (branchAdminBranches.length > 0) {
      params.push(branchAdminBranches);
      const bParam = params.length;
      conditions.push(`(p.profile_visibility IN ${allowedVisibilities} OR p.claimed_user_id = $${uParam} OR p.branch_id = ANY($${bParam})${immFamilyCond})`);
    } else {
      conditions.push(`(p.profile_visibility IN ${allowedVisibilities} OR p.claimed_user_id = $${uParam}${immFamilyCond})`);
    }
  } else {
    conditions.push(`p.profile_visibility = 'PUBLIC'`);
  }
}
