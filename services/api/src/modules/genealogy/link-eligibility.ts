export type ClearMatchFailureReason =
  | 'MATCH_SCORE_BELOW_THRESHOLD'
  | 'MISSING_DAY_PRECISION_DOB'
  | 'AGE_GAP_OUT_OF_RANGE'
  | 'SAME_SEX_PARENT_EXISTS'
  | 'TOO_MANY_PARENTS'
  | 'OPEN_CONFLICT'
  | 'BRANCH_NOT_ENABLED'
  | 'CYCLE_DETECTED';

export interface ExistingVerifiedParent {
  personId: string;
  sex: string;
  parentType: string;
}

export interface ClearMatchEvaluationInput {
  matchScore: number;
  parentMatchSignals: number;
  autoProposeThreshold: number;
  parentDobAd: string | null;
  childDobAd: string | null;
  parentSex: string | null | undefined;
  parentRole?: 'BIOLOGICAL' | 'ADOPTIVE';
  existingVerifiedParents: ExistingVerifiedParent[];
  hasOpenConflict: boolean;
  wouldCycle?: boolean;
  parentBranchId: string | null | undefined;
  childBranchId?: string | null | undefined;
  mutualConsentBranches: 'ALL' | ReadonlySet<string>;
}

export interface ClearMatchEvaluationResult {
  eligible: boolean;
  routeToReview: boolean;
  reason: ClearMatchFailureReason | null;
}

const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

/** Validates that a string is a real Gregorian YYYY-MM-DD calendar date. */
export function isValidIsoAdDate(value: string | null | undefined): value is string {
  if (!value || !ISO_DATE_REGEX.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/**
 * G-13 rule 2 (02 §4.3): parent is 15-60 years older than the child, using day-precision AD DOBs on both sides.
 * Lexicographic comparison of YYYY-MM-DD cutoffs handles Feb 29 identically to minor-policy.ts.
 */
export function isParentAgeGapValid(parentDobAd: string | null | undefined, childDobAd: string | null | undefined): boolean {
  if (!isValidIsoAdDate(parentDobAd) || !isValidIsoAdDate(childDobAd)) {
    return false;
  }
  const childYear = Number(childDobAd.slice(0, 4));
  const childMmDd = childDobAd.slice(4);
  if (childYear < 61) return false;

  const min15Cutoff = `${String(childYear - 15).padStart(4, '0')}${childMmDd}`;
  const max60Cutoff = `${String(childYear - 60).padStart(4, '0')}${childMmDd}`;
  return parentDobAd <= min15Cutoff && parentDobAd >= max60Cutoff;
}

/** Checks G-13 rules 2-5 + cycle invariant (re-run at propose and commit time). */
export function evaluateMutualConsentInvariants(
  input: Omit<ClearMatchEvaluationInput, 'matchScore' | 'parentMatchSignals' | 'autoProposeThreshold'>,
): ClearMatchEvaluationResult {
  if (!isValidIsoAdDate(input.parentDobAd) || !isValidIsoAdDate(input.childDobAd)) {
    return { eligible: false, routeToReview: true, reason: 'MISSING_DAY_PRECISION_DOB' };
  }
  if (!isParentAgeGapValid(input.parentDobAd, input.childDobAd)) {
    return { eligible: false, routeToReview: true, reason: 'AGE_GAP_OUT_OF_RANGE' };
  }
  if (input.wouldCycle) {
    return { eligible: false, routeToReview: true, reason: 'CYCLE_DETECTED' };
  }

  const normalizedSex = input.parentSex ?? 'UNKNOWN';
  if (
    (normalizedSex === 'MALE' || normalizedSex === 'FEMALE') &&
    input.existingVerifiedParents.some((p) => p.sex === normalizedSex)
  ) {
    return { eligible: false, routeToReview: true, reason: 'SAME_SEX_PARENT_EXISTS' };
  }

  const bioCount = input.existingVerifiedParents.filter((p) => p.parentType === 'BIOLOGICAL').length;
  if ((input.parentRole ?? 'BIOLOGICAL') === 'BIOLOGICAL' ? bioCount >= 2 : input.existingVerifiedParents.length >= 2) {
    return { eligible: false, routeToReview: true, reason: 'TOO_MANY_PARENTS' };
  }
  if (input.existingVerifiedParents.length >= 2) {
    return { eligible: false, routeToReview: true, reason: 'TOO_MANY_PARENTS' };
  }

  if (input.hasOpenConflict) {
    return { eligible: false, routeToReview: true, reason: 'OPEN_CONFLICT' };
  }

  if (input.mutualConsentBranches !== 'ALL') {
    const parentAllowed = Boolean(input.parentBranchId && input.mutualConsentBranches.has(input.parentBranchId));
    const childAllowed =
      input.childBranchId === undefined
        ? parentAllowed
        : Boolean(input.childBranchId && input.mutualConsentBranches.has(input.childBranchId));
    if (!parentAllowed || !childAllowed) {
      return { eligible: false, routeToReview: true, reason: 'BRANCH_NOT_ENABLED' };
    }
  }

  return { eligible: true, routeToReview: false, reason: null };
}

/**
 * Full G-13 check (02 §4.3 rules 1-5) for whether Find-my-family may offer a mutual-consent proposal.
 * Any failure keeps mutual consent off and routes to verifier review.
 */
export function evaluateClearParentChildMatch(input: ClearMatchEvaluationInput): ClearMatchEvaluationResult {
  if (input.matchScore < input.autoProposeThreshold || input.parentMatchSignals <= 0) {
    return { eligible: false, routeToReview: true, reason: 'MATCH_SCORE_BELOW_THRESHOLD' };
  }
  return evaluateMutualConsentInvariants(input);
}

/** Extracts a day-precision AD birth date from an account's unlinked_profile JSONB or linked Person. */
export function extractAccountAdDob(
  unlinkedProfile: unknown,
  personBirthDateAd?: string | null,
): string | null {
  if (isValidIsoAdDate(personBirthDateAd)) {
    return personBirthDateAd;
  }
  let parsed = unlinkedProfile;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed) as unknown;
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const pp = (parsed as { personalProfile?: unknown }).personalProfile;
  if (!pp || typeof pp !== 'object') return null;
  const bd = (pp as { birthDate?: { calendar?: unknown; value?: unknown } }).birthDate;
  if (bd && bd.calendar === 'AD' && typeof bd.value === 'string' && isValidIsoAdDate(bd.value)) {
    return bd.value;
  }
  return null;
}

/** Splits a full name into first/middle/last tokens for person_names insertion. */
export function splitFullNameParts(fullName: string): {
  firstName: string;
  middleName: string | null;
  lastName: string;
  fullName: string;
} {
  const normalized = fullName.trim().replace(/\s+/g, ' ');
  const tokens = normalized.split(' ').filter(Boolean);
  if (tokens.length === 0) {
    return { firstName: 'Unknown', middleName: null, lastName: 'Unknown', fullName: 'Unknown' };
  }
  if (tokens.length === 1) {
    return { firstName: tokens[0], middleName: null, lastName: tokens[0], fullName: normalized };
  }
  if (tokens.length === 2) {
    return { firstName: tokens[0], middleName: null, lastName: tokens[1], fullName: normalized };
  }
  return {
    firstName: tokens[0],
    middleName: tokens.slice(1, -1).join(' '),
    lastName: tokens[tokens.length - 1],
    fullName: normalized,
  };
}

export interface LinkSampleSelectionInput {
  gaSamplingEnabled: boolean;
  matchScore: number | null | undefined;
  autoProposeThreshold: number;
  parentBranchId: string | null | undefined;
  childBranchId: string | null | undefined;
  parentAccountCreatedAt: Date | string | null | undefined;
  childAccountCreatedAt: Date | string | null | undefined;
  now: Date;
  randomRoll: number;
}

export type LinkSampleReason =
  | 'pilot_100_percent'
  | 'ga_score_near_threshold'
  | 'ga_cross_branch_parent'
  | 'ga_new_account_parent'
  | 'ga_new_account_child'
  | 'ga_random_20_percent';

export interface LinkSampleSelectionResult {
  sampled: boolean;
  sampleRate: number;
  sampleReason: LinkSampleReason | null;
}

const ACCOUNT_NEW_WINDOW_MS = 30 * 86_400_000;
const GA_RANDOM_SAMPLE_RATE = 0.2;

function isAccountUnder30Days(createdAt: Date | string | null | undefined, now: Date): boolean {
  if (!createdAt) return false;
  const createdMs = new Date(createdAt).getTime();
  if (!Number.isFinite(createdMs)) return false;
  return now.getTime() - createdMs < ACCOUNT_NEW_WINDOW_MS;
}

/**
 * Post-hoc sample selector (02 §4.3, AC-GEN-06-8):
 * - Pilot (default): 100% sampled.
 * - GA: 20% random, plus 100% when score is within 0.1 of autoProposeThreshold,
 *   parent is in another branch, or either account is under 30 days old.
 */
export function selectLinkSample(input: LinkSampleSelectionInput): LinkSampleSelectionResult {
  if (!input.gaSamplingEnabled) {
    return { sampled: true, sampleRate: 1, sampleReason: 'pilot_100_percent' };
  }

  if (
    input.matchScore !== null &&
    input.matchScore !== undefined &&
    Number.isFinite(input.matchScore) &&
    Math.abs(input.matchScore - input.autoProposeThreshold) <= 0.1 + 1e-9
  ) {
    return { sampled: true, sampleRate: 1, sampleReason: 'ga_score_near_threshold' };
  }

  if (input.parentBranchId && input.childBranchId && input.parentBranchId !== input.childBranchId) {
    return { sampled: true, sampleRate: 1, sampleReason: 'ga_cross_branch_parent' };
  }

  if (isAccountUnder30Days(input.parentAccountCreatedAt, input.now)) {
    return { sampled: true, sampleRate: 1, sampleReason: 'ga_new_account_parent' };
  }

  if (isAccountUnder30Days(input.childAccountCreatedAt, input.now)) {
    return { sampled: true, sampleRate: 1, sampleReason: 'ga_new_account_child' };
  }

  if (input.randomRoll >= 0 && input.randomRoll < GA_RANDOM_SAMPLE_RATE) {
    return { sampled: true, sampleRate: GA_RANDOM_SAMPLE_RATE, sampleReason: 'ga_random_20_percent' };
  }

  return { sampled: false, sampleRate: GA_RANDOM_SAMPLE_RATE, sampleReason: null };
}
