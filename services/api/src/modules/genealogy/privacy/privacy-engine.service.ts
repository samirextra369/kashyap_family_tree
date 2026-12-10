import { Injectable } from '@nestjs/common';
import {
  Role,
  PrivacyVisibility,
  PersonDetailDto,
  PersonSummaryDto,
  PersonSearchItemDto,
  TreeNodeDto,
  LivingStatus,
  DuplicateDetectionSignals,
} from '@kashyap/contracts';
import {
  getCurrentBsDate as getCalBsDate,
  NPT_OFFSET_MS,
  isValidBsDate,
  isSupportedBsYear,
  BsDate,
} from '@kashyap/localization';

export interface RoleAssignment {
  role: Role;
  branchId?: string | null;
}

export interface ViewerContext {
  userId?: string;
  personId?: string;
  roles: Role[];
  roleAssignments?: RoleAssignment[];
  branchId?: string;
  branchIds?: string[];
  isVerifiedMember?: boolean;
  /** Server-populated from current VERIFIED database links for this request. */
  verifiedFamilyPersonIds?: ReadonlySet<string>;
  /**
   * Server-populated per request (PRF-04): live kinship distances from the viewer's Person over verified
   * links, already bounded by `relativesMaxDistance`. Absent means distance infinity (fail closed).
   */
  kinshipDistances?: ReadonlyMap<string, number>;
  relativesMaxDistance?: number;
}

/** Exact age in whole years on today's date in Nepal, or null when the AD date is missing or invalid. */
function exactAdAge(raw: string | Date | null | undefined, now: Date): number | null {
  let y: number, m: number, d: number;
  if (raw instanceof Date) {
    if (isNaN(raw.getTime())) return null;
    y = raw.getFullYear(); m = raw.getMonth() + 1; d = raw.getDate();
  } else if (typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.trim())) {
    [y, m, d] = raw.trim().split('-').map(Number);
    const check = new Date(Date.UTC(y, m - 1, d));
    if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) return null;
  } else {
    return null;
  }
  const today = new Date(now.getTime() + NPT_OFFSET_MS);
  const ty = today.getUTCFullYear(), tm = today.getUTCMonth() + 1, td = today.getUTCDate();
  if (y > ty || (y === ty && (m > tm || (m === tm && d > td)))) return null; // future DOB: not trusted
  let age = ty - y;
  if (tm < m || (tm === m && td < d)) age--;
  return age;
}

@Injectable()
export class PrivacyEngineService {
  /**
   * Computes the current Bikram Sambat (BS) date based on Nepal Standard Time (UTC+5:45).
   * Returns null if out of supported range (BS 2000..2090), preventing false approximations.
   */
  public getCurrentBsDate(now: Date = new Date()): BsDate | null {
    return getCalBsDate(now);
  }

  public getCurrentBsYear(now: Date = new Date()): number | null {
    const bs = this.getCurrentBsDate(now);
    return bs ? bs.year : null;
  }

  /**
   * PRF-04: true when the viewer's Person is the target or is within `relativesMaxDistance` of it.
   * Without a populated context (unlinked viewer, or a caller that did not load distances) it is false.
   */
  public isRelativeOf(viewer: ViewerContext | undefined, targetPersonId: string | undefined): boolean {
    if (!viewer?.personId || !targetPersonId || viewer.relativesMaxDistance === undefined) return false;
    if (viewer.personId === targetPersonId) return true;
    const distance = viewer.kinshipDistances?.get(targetPersonId);
    return distance !== undefined && distance <= viewer.relativesMaxDistance;
  }

  /**
   * Evaluates if viewer has full administrative access within this person's branch scope.
   * Strict authorization: Super/Central Admins have global access; Branch Admins/Verifiers
   * have access strictly within their assigned branchIds.
   * A user with mixed roles (e.g. admin of branch A, but member of branch B) receives
   * administrative authority ONLY within branch A.
   */
  public isAuthorizedAdmin(viewer?: ViewerContext, personBranchId?: string): boolean {
    if (!viewer || !viewer.roles || viewer.roles.length === 0) return false;
    if (viewer.roles.includes(Role.SUPER_ADMIN) || viewer.roles.includes(Role.CENTRAL_ADMIN)) {
      return true;
    }

    // Authoritative roleAssignments check
    if (viewer.roleAssignments !== undefined) {
      if (
        viewer.roleAssignments.some(
          (a) => a.role === Role.SUPER_ADMIN || a.role === Role.CENTRAL_ADMIN,
        )
      ) {
        return true;
      }
      if (!personBranchId) return false;
      return viewer.roleAssignments.some(
        (a) =>
          (a.role === Role.BRANCH_ADMIN || a.role === Role.BRANCH_VERIFIER) &&
          a.branchId === personBranchId,
      );
    }

    if (viewer.roles.includes(Role.BRANCH_ADMIN) || viewer.roles.includes(Role.BRANCH_VERIFIER)) {
      if (!personBranchId) return false;
      if (viewer.branchId && viewer.branchId === personBranchId) return true;
      if (viewer.branchIds && viewer.branchIds.includes(personBranchId)) return true;
      return false;
    }
    return false;
  }

  /**
   * Determines if a person record is a protected minor (< 18) or has unconfirmed/uncertain age (PRIV-FR-003, Policy Sec 6.1)
   * Implements approved age/calendar model:
   * - If exact birth_date_bs (YYYY-MM-DD) is available, calculates exact age to the current day.
   * - If only birth_year_bs is available, difference <= 18 is treated restrictively as minor/uncertain.
   * - A living person without an established birth year/date is treated with restrictive minor protection defaults.
   */
  public isMinorOrUncertainAge(person: {
    is_minor_protected?: boolean;
    isMinorProtected?: boolean;
    birth_year_bs?: number;
    birthYearBs?: number;
    birth_date_bs?: string;
    birthDateBs?: string;
    /** Exact AD date of birth (DATE column: a 'YYYY-MM-DD' string or a node-pg local-midnight Date). */
    birth_date_ad?: string | Date | null;
    birthDateAd?: string | Date | null;
    living_status?: LivingStatus;
    livingStatus?: LivingStatus;
  }, now: Date = new Date()): boolean {
    const isProtected = Boolean(person.is_minor_protected || person.isMinorProtected);
    if (isProtected) return true;

    const status = person.living_status || person.livingStatus || LivingStatus.LIVING;
    if (status === LivingStatus.DECEASED) return false;

    const birthDateStr = person.birth_date_bs || person.birthDateBs;
    const currentBs = this.getCurrentBsDate(now);

    // An exact AD date of birth decides when no exact BS date exists. Members who join through
    // mutual-consent linking have an AD DOB but no BS year while BS conversion is gated (D-04);
    // without this they were all treated as minors and blocked from chat.
    if (!(birthDateStr && typeof birthDateStr === 'string')) {
      const adAge = exactAdAge(person.birth_date_ad ?? person.birthDateAd, now);
      if (adAge !== null) return adAge < 18;
    }

    if (!currentBs) {
      // If current BS date cannot be resolved (unsupported range or invalid date),
      // treat living person restrictively as uncertain age / protected minor without throwing.
      return true;
    }

    if (birthDateStr && typeof birthDateStr === 'string') {
      const parts = birthDateStr.trim().split('-');
      if (parts.length === 3) {
        const bYear = parseInt(parts[0], 10);
        const bMonth = parseInt(parts[1], 10);
        const bDay = parseInt(parts[2], 10);
        if (!isNaN(bYear) && !isNaN(bMonth) && !isNaN(bDay)) {
          // If date is invalid or unsupported, treat restrictively as uncertain/minor
          if (!isValidBsDate(bYear, bMonth, bDay)) {
            return true;
          }
          let exactAge = currentBs.year - bYear;
          if (currentBs.month < bMonth || (currentBs.month === bMonth && currentBs.day < bDay)) {
            exactAge--;
          }
          return exactAge < 18;
        }
      }
    }

    const birthYear = person.birth_year_bs || person.birthYearBs;
    if (!birthYear) {
      // Living person with unknown birth year: apply restrictive minor protection default (Policy Sec 6.1)
      return true;
    }

    if (!isSupportedBsYear(birthYear)) {
      // Unsupported birth year: treat restrictively as uncertain
      return true;
    }

    const yearDiff = currentBs.year - birthYear;
    // When exact month/day is unknown, yearDiff <= 18 represents an uncertain boundary (could be 17)
    // Policy requires treating uncertain boundaries restrictively
    return yearDiff <= 18;
  }

  /**
   * Applies privacy filtering and explicit field projection to PersonDetailDto
   * Removes unconditional admin bypass so user-level PRIVATE fields and minor protections are respected.
   */
  public filterPersonDetail(detail: PersonDetailDto, viewer?: ViewerContext): PersonDetailDto {
    return this.dropRedactedBsOnly(detail, this.projectPersonDetail(detail, viewer));
  }

  /** CAL-08: a BS-only label must never outlive a redacted birth or death date. */
  private dropRedactedBsOnly(detail: PersonDetailDto, filtered: PersonDetailDto): PersonDetailDto {
    if (filtered.birthDateBs !== detail.birthDateBs) {
      filtered.birthDateBsOnly = undefined;
      filtered.birthDateLabel = undefined;
    }
    if (filtered.deathDateBs !== detail.deathDateBs) {
      filtered.deathDateBsOnly = undefined;
      filtered.deathDateLabel = undefined;
    }
    return filtered;
  }

  private projectPersonDetail(detail: PersonDetailDto, viewer?: ViewerContext): PersonDetailDto {
    const isAdmin = this.isAuthorizedAdmin(viewer, detail.branchId);
    const isMinor = this.isMinorOrUncertainAge(detail);
    const isDeceased = detail.livingStatus === LivingStatus.DECEASED;
    const isVerified = Boolean(viewer?.isVerifiedMember || viewer?.roles.includes(Role.VERIFIED_MEMBER));
    const isSelf = Boolean(viewer?.userId && detail.claimedByUserId && viewer.userId === detail.claimedByUserId);

    // Explicit projection copy
    const filtered: PersonDetailDto = {
      id: detail.id,
      primaryNameNepali: detail.primaryNameNepali,
      primaryNameEnglish: detail.primaryNameEnglish,
      gender: detail.gender,
      livingStatus: detail.livingStatus,
      generation: detail.generation,
      branchId: detail.branchId,
      branchName: detail.branchName,
      birthYearBs: detail.birthYearBs,
      birthYearAd: detail.birthYearAd,
      birthDateBs: detail.birthDateBs,
      birthDateAd: detail.birthDateAd,
      birthDateBsOnly: detail.birthDateBsOnly,
      birthDateLabel: detail.birthDateLabel,
      birthPlace: detail.birthPlace,
      deathYearBs: detail.deathYearBs,
      deathDateBs: detail.deathDateBs,
      deathDateAd: detail.deathDateAd,
      deathDateBsOnly: detail.deathDateBsOnly,
      deathDateLabel: detail.deathDateLabel,
      deathPlace: detail.deathPlace,
      gotra: detail.gotra,
      kuldevata: detail.kuldevata,
      moolGhar: detail.moolGhar,
      currentAddress: detail.currentAddress,
      biography: detail.biography,
      occupation: detail.occupation,
      education: detail.education,
      avatarUrl: detail.avatarUrl,
      isClaimed: detail.isClaimed,
      claimedByUserId: isAdmin || isSelf ? detail.claimedByUserId : undefined, // Protect user account ID
      isArchived: detail.isArchived,
      version: detail.version,
      isMinorProtected: isMinor,
      canonicalPersonId: detail.canonicalPersonId,
      privacy: { ...detail.privacy },
      names: (detail.names || []).map((n) => ({
        language: n.language,
        firstName: n.firstName,
        middleName: n.middleName,
        lastName: n.lastName,
        fullName: n.fullName,
        isPrimary: n.isPrimary,
      })),
      parents: (detail.parents || []).map((p) => ({
        id: p.id,
        personId: p.personId,
        parentType: p.parentType,
        person: this.filterPersonSummary(p.person, viewer),
      })),
      spouses: (detail.spouses || []).map((s) => ({
        id: s.id,
        spousePersonId: s.spousePersonId,
        status: s.status,
        marriageDateBs: isMinor || (!isAdmin && !isVerified) ? undefined : s.marriageDateBs,
        person: this.filterPersonSummary(s.person, viewer),
      })),
      children: (detail.children || []).map((c) => ({
        id: c.id,
        personId: c.personId,
        parentType: c.parentType,
        person: this.filterPersonSummary(c.person, viewer),
      })),
    };

    if (isSelf) {
      return filtered;
    }

    // Minor / Uncertain Age Protection (PRIV-FR-003, Policy Sec 6.1):
    if (isMinor) {
      if (!isAdmin && !isSelf) {
        filtered.currentAddress = undefined;
        filtered.birthPlace = undefined;
        filtered.moolGhar = undefined;
        filtered.occupation = undefined;
        filtered.education = undefined;
        filtered.avatarUrl = undefined;
        // Show only birth year, redact exact dates
        if (filtered.birthDateBs) filtered.birthDateBs = filtered.birthYearBs ? `${filtered.birthYearBs} B.S.` : undefined;
        if (filtered.birthDateAd) filtered.birthDateAd = undefined;
      }
      // Apply field-level PRIVATE restrictions to minors/uncertain-age records as well (even for administrators):
      if (!isSelf) {
        if (detail.privacy?.addressVisibility === PrivacyVisibility.PRIVATE) {
          filtered.currentAddress = undefined;
        }
        if (detail.privacy?.dobVisibility === PrivacyVisibility.PRIVATE) {
          filtered.birthDateBs = filtered.birthYearBs ? `${filtered.birthYearBs} B.S.` : undefined;
          filtered.birthDateAd = undefined;
        }
      }
      return filtered;
    }

    // RELATIVES level (PRF-04, AC-PRF-04-1): a field the viewer may not see is OMITTED (key absent), never
    // null or "hidden". Applies to living and deceased adults; minors were handled above.
    const isImmediateFamilyViewer = Boolean(viewer?.personId && viewer.verifiedFamilyPersonIds?.has(detail.id));
    if (!isAdmin && !isImmediateFamilyViewer && !this.isRelativeOf(viewer, detail.id)) {
      if (detail.privacy?.profileVisibility === PrivacyVisibility.RELATIVES) {
        filtered.biography = undefined;
        filtered.occupation = undefined;
        filtered.education = undefined;
        filtered.avatarUrl = undefined;
      }
      if (detail.privacy?.addressVisibility === PrivacyVisibility.RELATIVES) {
        filtered.currentAddress = undefined;
      }
      if (detail.privacy?.dobVisibility === PrivacyVisibility.RELATIVES) {
        filtered.birthDateBs = filtered.birthYearBs ? `${filtered.birthYearBs} B.S.` : undefined;
        filtered.birthDateAd = undefined;
      }
    }

    // Adult Living Person Visibility Rules (PRIV-FR-001, PRIV-FR-002):
    if (!isDeceased) {
      const isImmediateFamily = isSelf || Boolean(
        viewer?.personId && viewer.verifiedFamilyPersonIds?.has(detail.id),
      );

      // Address visibility:
      // - PRIVATE: strictly isSelf
      // - IMMEDIATE_FAMILY: isSelf, isImmediateFamily, or authorized admin
      // - VERIFIED_COMMUNITY: verified member or authorized admin
      // - Unverified guest: ALWAYS redacted when IMMEDIATE_FAMILY, VERIFIED_COMMUNITY, or PRIVATE
      const addrVis = detail.privacy?.addressVisibility;
      if (
        addrVis === PrivacyVisibility.PRIVATE ||
        (addrVis === PrivacyVisibility.IMMEDIATE_FAMILY && !isSelf && !isImmediateFamily && !isAdmin) ||
        (addrVis === PrivacyVisibility.VERIFIED_COMMUNITY && !isVerified && !isAdmin) ||
        (!isVerified && !isAdmin)
      ) {
        filtered.currentAddress = undefined;
      }

      // DOB visibility:
      // - PRIVATE: strictly isSelf
      // - IMMEDIATE_FAMILY: isSelf, isImmediateFamily, or authorized admin
      // - VERIFIED_COMMUNITY: isSelf, verified member, or authorized admin
      // - Unverified guest: exact dates redacted, year only
      const dobVis = detail.privacy?.dobVisibility;
      if (
        dobVis === PrivacyVisibility.PRIVATE ||
        (dobVis === PrivacyVisibility.IMMEDIATE_FAMILY && !isSelf && !isImmediateFamily && !isAdmin) ||
        (dobVis === PrivacyVisibility.VERIFIED_COMMUNITY && !isVerified && !isAdmin) ||
        (!isVerified && !isAdmin)
      ) {
        filtered.birthDateBs = filtered.birthYearBs ? `${filtered.birthYearBs} B.S.` : undefined;
        filtered.birthDateAd = undefined;
      }

      // Profile visibility (separate from dobVisibility):
      const profVis = detail.privacy?.profileVisibility || PrivacyVisibility.PUBLIC;
      if (
        (profVis === PrivacyVisibility.PRIVATE && !isSelf && !isAdmin) ||
        (profVis === PrivacyVisibility.IMMEDIATE_FAMILY && !isSelf && !isImmediateFamily && !isAdmin)
      ) {
        filtered.biography = undefined;
        filtered.occupation = undefined;
        filtered.education = undefined;
        filtered.avatarUrl = undefined;
        filtered.currentAddress = undefined;
        filtered.birthDateBs = filtered.birthYearBs ? `${filtered.birthYearBs} B.S.` : undefined;
        filtered.birthDateAd = undefined;
      }
    }

    return filtered;
  }

  /**
   * Applies privacy filtering and explicit projection to PersonSummaryDto
   */
  public filterPersonSummary(summary: PersonSummaryDto, viewer?: ViewerContext): PersonSummaryDto {
    const isAdmin = this.isAuthorizedAdmin(viewer, summary.branchId);
    const isMinor = this.isMinorOrUncertainAge(summary);
    const isSelf = Boolean(viewer?.userId && summary.claimedByUserId && viewer.userId === summary.claimedByUserId);

    return {
      id: summary.id,
      primaryNameNepali: summary.primaryNameNepali,
      primaryNameEnglish: summary.primaryNameEnglish,
      gender: summary.gender,
      livingStatus: summary.livingStatus,
      generation: summary.generation,
      branchId: summary.branchId,
      branchName: summary.branchName,
      birthYearBs: summary.birthYearBs,
      birthYearAd: summary.birthYearAd,
      deathYearBs: summary.deathYearBs,
      avatarUrl: isMinor && !isAdmin ? undefined : summary.avatarUrl,
      isClaimed: summary.isClaimed,
      claimedByUserId: isAdmin || isSelf ? summary.claimedByUserId : undefined,
      isArchived: summary.isArchived,
      version: summary.version,
      isMinorProtected: isMinor,
    };
  }

  /**
   * Applies privacy filtering and explicit projection to PersonSearchItemDto
   */
  public filterSearchItem(item: PersonSearchItemDto, viewer?: ViewerContext): PersonSearchItemDto {
    const isAdmin = this.isAuthorizedAdmin(viewer, item.branchId);
    const isMinor = this.isMinorOrUncertainAge(item);

    return {
      id: item.id,
      primaryNameNepali: item.primaryNameNepali,
      primaryNameEnglish: item.primaryNameEnglish,
      gender: item.gender,
      livingStatus: item.livingStatus,
      generation: item.generation,
      branchId: item.branchId,
      branchName: item.branchName,
      birthYearBs: item.birthYearBs,
      deathYearBs: item.deathYearBs,
      moolGhar: isMinor && !isAdmin ? undefined : item.moolGhar,
      isClaimed: item.isClaimed,
      similarityScore: item.similarityScore,
      version: item.version,
    };
  }

  /**
   * Filters tree nodes recursively for viewer privacy
   */
  public filterTreeNode(node: TreeNodeDto, viewer?: ViewerContext): TreeNodeDto {
    const isVisible = this.isRecordVisible({
      id: node.id,
      is_archived: (node as any).isArchived,
      profile_visibility: (node as any).profileVisibility,
      claimed_user_id: (node as any).claimedByUserId,
      branch_id: (node as any).branchId,
    }, viewer);

    const isMinor = this.isMinorOrUncertainAge({
      isMinorProtected: false,
      livingStatus: node.livingStatus,
    });
    const isAdmin = this.isAuthorizedAdmin(viewer);

    const filteredSpouses = (node.spouses || [])
      .filter((s) => this.isRecordVisible({ id: s.id, is_archived: (s as any).isArchived, profile_visibility: (s as any).profileVisibility, claimed_user_id: (s as any).claimedByUserId, branch_id: (s as any).branchId }, viewer))
      .map((s) => this.filterTreeNode(s, viewer));

    const filteredChildren = (node.children || [])
      .filter((c) => this.isRecordVisible({ id: c.id, is_archived: (c as any).isArchived, profile_visibility: (c as any).profileVisibility, claimed_user_id: (c as any).claimedByUserId, branch_id: (c as any).branchId }, viewer))
      .map((c) => this.filterTreeNode(c, viewer));

    const filteredAncestors = (node.ancestors || [])
      .filter((a) => this.isRecordVisible({ id: a.id, is_archived: (a as any).isArchived, profile_visibility: (a as any).profileVisibility, claimed_user_id: (a as any).claimedByUserId, branch_id: (a as any).branchId }, viewer))
      .map((a) => this.filterTreeNode(a, viewer));

    if (!isVisible && !isAdmin) {
      return {
        id: node.id,
        nameNepali: 'गोप्य सदस्य',
        nameEnglish: 'Private Member',
        gender: node.gender,
        generation: node.generation,
        livingStatus: node.livingStatus,
        isClaimed: false,
        avatarUrl: undefined,
        spouses: [],
        children: [],
        ancestors: [],
        hasMoreAncestors: false,
        hasMoreDescendants: false,
      };
    }

    return {
      id: node.id,
      nameNepali: node.nameNepali,
      nameEnglish: node.nameEnglish,
      gender: node.gender,
      generation: node.generation,
      livingStatus: node.livingStatus,
      isClaimed: node.isClaimed,
      avatarUrl: isMinor && !isAdmin ? undefined : node.avatarUrl,
      spouses: filteredSpouses,
      children: filteredChildren,
      ancestors: filteredAncestors,
      hasMoreAncestors: node.hasMoreAncestors,
      hasMoreDescendants: node.hasMoreDescendants,
    };
  }

  /**
   * Sanitizes duplicate detection signals to protect privacy of sensitive candidate details
   */
  public filterDuplicateSignals(signals: DuplicateDetectionSignals, _viewer?: ViewerContext): DuplicateDetectionSignals {
    return {
      nameSimilarity: signals.nameSimilarity,
      matchingNames: signals.matchingNames || [],
      birthYearDiff: signals.birthYearDiff,
      sameBranch: signals.sameBranch,
      sharedParentsCount: signals.sharedParentsCount,
      reasons: signals.reasons || [],
    };
  }

  /**
   * Evaluates if a record is visible to the given viewer context
   */
  public isRecordVisible(
    record: {
      is_archived?: boolean;
      isArchived?: boolean;
      branch_id?: string;
      branchId?: string;
      living_status?: LivingStatus;
      livingStatus?: LivingStatus;
      profile_visibility?: PrivacyVisibility;
      profileVisibility?: PrivacyVisibility;
      claimed_user_id?: string;
      claimedByUserId?: string;
      id?: string;
      parents?: any[];
      children?: any[];
      spouses?: any[];
    },
    viewer?: ViewerContext,
  ): boolean {
    const isArchived = Boolean(record.is_archived || record.isArchived);
    const branchId = record.branch_id || record.branchId;
    if (isArchived) {
      return this.isAuthorizedAdmin(viewer, branchId);
    }

    const profileVis = record.profile_visibility || record.profileVisibility || PrivacyVisibility.PUBLIC;
    if (profileVis === PrivacyVisibility.PUBLIC) {
      return true;
    }

    const isAdmin = this.isAuthorizedAdmin(viewer, branchId);
    if (isAdmin) return true;

    const claimedUser = record.claimed_user_id || record.claimedByUserId;
    const isSelf = Boolean(
      (viewer?.userId && claimedUser && viewer.userId === claimedUser) ||
      (viewer?.personId && record.id && viewer.personId === record.id)
    );
    if (isSelf) return true;

    if (profileVis === PrivacyVisibility.PRIVATE) {
      return false;
    }

    if (profileVis === PrivacyVisibility.IMMEDIATE_FAMILY) {
      return Boolean(viewer?.personId && record.id && viewer.verifiedFamilyPersonIds?.has(record.id));
    }

    if (profileVis === PrivacyVisibility.VERIFIED_COMMUNITY) {
      return Boolean(viewer?.isVerifiedMember || viewer?.roles?.includes(Role.VERIFIED_MEMBER));
    }

    if (profileVis === PrivacyVisibility.RELATIVES) {
      // The record is listed for verified members and immediate family. RELATIVES-level FIELDS are gated by
      // kinship distance in projectPersonDetail. Record visibility never depends on distance, so SQL search
      // (person-visibility.ts) and every other list agree without a graph walk.
      return Boolean(
        viewer?.isVerifiedMember || viewer?.roles?.includes(Role.VERIFIED_MEMBER) ||
        (viewer?.personId && record.id && viewer.verifiedFamilyPersonIds?.has(record.id)),
      );
    }

    return true;
  }
}
