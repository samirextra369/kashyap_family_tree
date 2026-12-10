// ============================================================================
// Genealogy & Person Domain Contracts (M3 Production Baseline)
// ============================================================================

import { Gender, LivingStatus, ParentType, SpouseStatus, PrivacyVisibility, DuplicateCandidateStatus } from './enums.js';

export interface PersonNameDto {
  language: 'ne' | 'en';
  firstName: string;
  middleName?: string;
  lastName: string;
  fullName: string;
  isPrimary: boolean;
}

export interface PersonSummaryDto {
  id: string;
  primaryNameNepali: string;
  primaryNameEnglish: string;
  gender: Gender;
  livingStatus: LivingStatus;
  generation: number;
  branchId: string;
  branchName: string;
  birthYearBs?: number;
  birthYearAd?: number;
  deathYearBs?: number;
  avatarUrl?: string;
  isClaimed: boolean;
  claimedByUserId?: string;
  isArchived?: boolean;
  version?: number;
  isMinorProtected?: boolean;
}

export interface PersonDetailDto extends PersonSummaryDto {
  names: PersonNameDto[];
  birthDateBs?: string;
  birthDateAd?: string;
  /** CAL-08: BS date outside BS 2000-2090; stored without an AD date. */
  birthDateBsOnly?: boolean;
  /** e.g. "1985-05-10 BS (BS only)"; absent when an AD date exists or the date is in the table. */
  birthDateLabel?: string;
  birthPlace?: string;
  deathDateBs?: string;
  deathDateAd?: string;
  deathDateBsOnly?: boolean;
  deathDateLabel?: string;
  deathPlace?: string;
  gotra: string;
  kuldevata?: string;
  moolGhar?: string;
  currentAddress?: string;
  biography?: string;
  occupation?: string;
  education?: string;
  privacy: {
    phoneVisibility: PrivacyVisibility;
    addressVisibility: PrivacyVisibility;
    dobVisibility: PrivacyVisibility;
    /** Governs biography, occupation, education and avatar. Optional: older payloads omit it. */
    profileVisibility?: PrivacyVisibility;
  };
  parents: Array<{
    id: string;
    personId: string;
    parentType: ParentType;
    person: PersonSummaryDto;
  }>;
  spouses: Array<{
    id: string;
    spousePersonId: string;
    status: SpouseStatus;
    marriageDateBs?: string;
    person: PersonSummaryDto;
  }>;
  children: Array<{
    id: string;
    personId: string;
    parentType: ParentType;
    person: PersonSummaryDto;
  }>;
  canonicalPersonId?: string; // Populated if this ID was merged
}

export interface TreeNodeDto {
  id: string;
  nameNepali: string;
  nameEnglish: string;
  gender: Gender;
  generation: number;
  livingStatus: LivingStatus;
  isClaimed: boolean;
  avatarUrl?: string;
  spouses: TreeNodeDto[];
  children: TreeNodeDto[];
  ancestors?: TreeNodeDto[];
  hasMoreAncestors: boolean;
  hasMoreDescendants: boolean;
}

export interface TreeQueryDto {
  rootPersonId: string;
  ancestorGenerations?: number; // default 2
  descendantGenerations?: number; // default 2
  includeSpouses?: boolean;
}

export interface CreatePersonDto {
  names: PersonNameDto[];
  gender: Gender;
  livingStatus: LivingStatus;
  branchId: string;
  generation: number;
  birthYearBs?: number;
  birthDateBs?: string;
  birthDateAd?: string;
  birthPlace?: string;
  deathYearBs?: number;
  deathDateBs?: string;
  deathDateAd?: string;
  deathPlace?: string;
  gotra?: string;
  kuldevata?: string;
  moolGhar?: string;
  currentAddress?: string;
  occupation?: string;
  education?: string;
  biography?: string;
  phoneVisibility?: PrivacyVisibility;
  addressVisibility?: PrivacyVisibility;
  dobVisibility?: PrivacyVisibility;
  isMinorProtected?: boolean;
  parentPersonIds?: Array<{ personId: string; parentType: ParentType }>;
  spousePersonIds?: Array<{ personId: string; status: SpouseStatus; marriageDateBs?: string }>;
}

export interface AdminCreatePersonDto extends CreatePersonDto {
  justificationReason: string;
  allowDuplicateOverride?: boolean;
}

export interface AdminUpdatePersonDto {
  names?: PersonNameDto[];
  gender?: Gender;
  livingStatus?: LivingStatus;
  branchId?: string;
  generation?: number;
  birthYearBs?: number;
  birthDateBs?: string;
  birthDateAd?: string;
  birthPlace?: string;
  deathYearBs?: number;
  deathDateBs?: string;
  deathDateAd?: string;
  deathPlace?: string;
  gotra?: string;
  kuldevata?: string;
  moolGhar?: string;
  currentAddress?: string;
  occupation?: string;
  education?: string;
  biography?: string;
  phoneVisibility?: PrivacyVisibility;
  addressVisibility?: PrivacyVisibility;
  dobVisibility?: PrivacyVisibility;
  isMinorProtected?: boolean;
  justificationReason: string;
  version: number;
}

export interface AdminArchivePersonDto {
  reason: string;
}

export interface AddParentLinkDto {
  parentId: string;
  childId: string;
  parentType?: ParentType;
  justificationReason?: string;
}

export interface RemoveParentLinkDto {
  parentId: string;
  childId: string;
  justificationReason?: string;
}

export interface AddSpouseLinkDto {
  personId: string;
  spouseId: string;
  status?: SpouseStatus;
  marriageDateBs?: string;
  justificationReason?: string;
}

export interface RemoveSpouseLinkDto {
  personId: string;
  spouseId: string;
  justificationReason?: string;
}

export interface PersonSearchQueryDto {
  query?: string;
  branchId?: string;
  generation?: number;
  livingStatus?: LivingStatus;
  gender?: Gender;
  moolGhar?: string;
  includeArchived?: boolean;
  page?: number;
  limit?: number;
  cursor?: string;
}

export interface PersonSearchItemDto {
  id: string;
  primaryNameNepali: string;
  primaryNameEnglish: string;
  gender: Gender;
  livingStatus: LivingStatus;
  generation: number;
  branchId: string;
  branchName: string;
  birthYearBs?: number;
  deathYearBs?: number;
  moolGhar?: string;
  isClaimed: boolean;
  similarityScore?: number;
  version: number;
}

export interface PersonSearchResponseDto {
  items: PersonSearchItemDto[];
  total: number;
  page: number;
  limit: number;
  hasMore: boolean;
}

export interface EvaluatePersonDto {
  names: PersonNameDto[];
  gender?: Gender;
  livingStatus?: LivingStatus;
  branchId?: string;
  generation?: number;
  birthYearBs?: number;
  birthPlace?: string;
  parentPersonIds?: Array<{ personId: string; parentType: ParentType }>;
  spousePersonIds?: Array<{ personId: string; status: SpouseStatus }>;
  /** Matching v1 (doc 15): given names of the proposed Person's parents, as typed. Never a link. */
  fatherNameHint?: string;
  motherNameHint?: string;
  /** `self_registration` excludes deceased candidates. Default `proposal`. */
  matchIntent?: 'self_registration' | 'proposal';
}

export interface DuplicateDetectionSignals {
  nameSimilarity: number;
  matchingNames: string[];
  birthYearDiff?: number;
  sameBranch: boolean;
  sharedParentsCount: number;
  reasons: string[];
  /** Matching v1 signals (doc 15 section 6). Optional so stored v0 signals still parse. */
  givenSimilarity?: number;
  familySimilarity?: number;
  sexMismatch?: boolean;
}

export interface DuplicateCandidateDto {
  id: string;
  personAId: string;
  personBId: string;
  personA: PersonSummaryDto;
  personB: PersonSummaryDto;
  confidenceScore: number;
  detectionSignals: DuplicateDetectionSignals;
  status: DuplicateCandidateStatus;
  reviewNotes?: string;
  reviewedBy?: string;
  reviewedAt?: string;
  createdAt: string;
}

export interface DuplicateCandidateQueryDto {
  status?: DuplicateCandidateStatus;
  branchId?: string;
  page?: number;
  limit?: number;
}

export interface DuplicateCompareDto {
  candidateId?: string;
  personA: PersonDetailDto;
  personB: PersonDetailDto;
  confidenceScore: number;
  detectionSignals: DuplicateDetectionSignals;
  fieldDifferences: Array<{
    field: string;
    labelNepali: string;
    labelEnglish: string;
    valueA: any;
    valueB: any;
    hasConflict: boolean;
  }>;
  sharedRelationships: {
    parents: Array<{ idA?: string; idB?: string; person: PersonSummaryDto; matched: boolean }>;
    spouses: Array<{ idA?: string; idB?: string; person: PersonSummaryDto; matched: boolean }>;
    children: Array<{ idA?: string; idB?: string; person: PersonSummaryDto; matched: boolean }>;
  };
}

export interface ResolveDuplicateCandidateDto {
  status: DuplicateCandidateStatus.NOT_A_DUPLICATE | DuplicateCandidateStatus.CONFIRMED_DUPLICATE;
  notes?: string;
}

export interface MergePersonsDto {
  survivingPersonId: string;
  mergedPersonId: string;
  fieldResolutions?: Record<string, any>;
  justificationReason: string;
  survivingPersonVersion?: number;
  mergedPersonVersion?: number;
}

export interface MergeResultDto {
  canonicalPersonId: string;
  mergedPersonId: string;
  migratedParentLinksCount: number;
  migratedChildLinksCount: number;
  migratedSpouseLinksCount: number;
  migratedClaimsCount: number;
  migratedRequestsCount: number;
  executedAt: string;
}

export interface GenealogyExportQueryDto {
  branchId?: string;
  generationStart?: number;
  generationEnd?: number;
  format?: 'json' | 'csv';
}

export interface GenealogyExportDto {
  exportedAt: string;
  exportedBy: string;
  viewerRole: string;
  branchId?: string;
  totalRecords: number;
  persons: any[];
  parentLinks: any[];
  spouseLinks: any[];
}

export interface FamilySuggestionItemDto {
  id: string;
  displayName: string;
  generation: number;
  branchId?: string;
  branchName?: string;
}

export interface FamilySuggestionsResponseDto {
  items: FamilySuggestionItemDto[];
  message?: string;
}

export type LinkRequestStatus =
  | 'proposed'
  | 'half_accepted'
  | 'committing'
  | 'committed'
  | 'needs_review'
  | 'declined'
  | 'withdrawn'
  | 'expired'
  | 'reverted';

export type LinkRequestRelation = 'PARENT_OF_ME' | 'CHILD_OF_ME';

export interface CreateLinkRequestDto {
  targetPersonId: string;
  relation: LinkRequestRelation;
  parentRole?: ParentType;
}

export interface LinkRequestDto {
  id: string;
  kind: 'parent_child';
  parentPersonId: string;
  childPersonId: string | null;
  childAccountId: string | null;
  proposerAccountId: string;
  proposerRelation: LinkRequestRelation;
  parentRole: ParentType;
  viewerSide: 'parent' | 'child';
  status: LinkRequestStatus;
  parentAcceptedAt: string | null;
  childAcceptedAt: string | null;
  expiresAt: string;
  committedEdgeId: string | null;
  createdPersonId: string | null;
  reviewReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface LinkRequestListResponseDto {
  incoming: LinkRequestDto[];
  outgoing: LinkRequestDto[];
}

export interface LinkReviewCandidateDto {
  personId: string;
  displayName: string;
  birthYearBs?: number;
  birthYearAd?: number;
  score: number;
  signals: Record<string, unknown>;
}

export type LinkSampleStatus = 'pending' | 'kept' | 'reverted' | 'escalated';

export type LinkSampleDecision = 'keep' | 'approve' | 'revert';

export interface LinkSampleQueueItemDto {
  id: string;
  linkRequestId: string;
  branchId: string | null;
  sampleRate: number;
  sampleReason: string;
  status: LinkSampleStatus;
  reviewDeadlineAt: string;
  escalatedAt: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  decisionReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface LinkSampleQueueListResponseDto {
  items: LinkSampleQueueItemDto[];
}

export interface LinkSampleEscalatedCountDto {
  count: number;
  escalatedCount: number;
  pendingCount: number;
  generatedAt: string;
}

export interface LinkSamplePersonFactsDto {
  personId: string;
  displayName: string;
  branchId: string | null;
  generation: number;
  gender: Gender | string;
  livingStatus: LivingStatus | string;
  birthYearBs: number | null;
  birthYearAd: number | null;
  birthSource: 'verified' | 'self_reported' | null;
  createdVia: string | null;
  nameSource: 'verified' | 'self_reported' | null;
  isClaimed: boolean;
  isArchived: boolean;
}

export interface LinkSampleSelfReportedMarkersDto {
  isNewcomerCommit: boolean;
  personCreatedVia: string | null;
  birthSource: 'verified' | 'self_reported' | null;
  nameSource: 'verified' | 'self_reported' | null;
  claimVia: string | null;
  edgeTrust: string | null;
}

export interface LinkSampleDetailDto extends LinkSampleQueueItemDto {
  proposerRelation: LinkRequestRelation;
  parentRole: ParentType;
  parentAcceptedAt: string | null;
  childAcceptedAt: string | null;
  committedEdgeId: string | null;
  createdPersonId: string | null;
  reviewReason: string | null;
  edge: {
    id: string;
    parentId: string;
    childId: string;
    parentType: ParentType;
    confidence: string;
    trust: string;
    createdAt: string;
  } | null;
  parent: LinkSamplePersonFactsDto;
  child: LinkSamplePersonFactsDto;
  selfReportedMarkers: LinkSampleSelfReportedMarkersDto;
  duplicateCandidates: LinkReviewCandidateDto[];
}

export interface DecideLinkSampleDto {
  decision: LinkSampleDecision;
  reason?: string;
}

export interface DecideLinkSampleResponseDto {
  sample: LinkSampleQueueItemDto;
  linkRequestStatus: LinkRequestStatus;
  edgeArchived: boolean;
  personArchived: boolean;
  claimRevoked: boolean;
  verifiedRoleRemoved: boolean;
}

/**
 * KIN-04 (REL-FR-008/009): neutral relation steps only. Never a kinship term: clients may label a path later
 * from an approved dataset. A step reads "from the previous person, the next person is their <kind>".
 */
export type KinshipPathStepKind = 'parent' | 'child' | 'spouse';

/** A visible Person on the path (id only) or a neutral placeholder with no id and no name. */
export type KinshipPathNodeDto = { personId: string } | { hidden: true };

export interface KinshipPathDto {
  nodes: KinshipPathNodeDto[];
  /** steps.length === nodes.length - 1; steps[i] relates nodes[i] to nodes[i + 1]. */
  steps: KinshipPathStepKind[];
  hops: number;
}

export interface KinshipPathResponseDto {
  path: KinshipPathDto;
  /** Present only for an authorised admin who asked for `alternates=true`. */
  alternates?: KinshipPathDto[];
}
