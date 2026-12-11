import { MINOR_MAX_SCOPE, MinorPrivacyField, isMinor, scopeExceeds, todayInNepal } from '../profile';
import type { VisibilityScope } from '@kashyap/contracts';

/** PRF-10: a guardian manages a Person who is under this age (day-precision, Asia/Kathmandu). */
export const GUARDIAN_MAX_AGE_YEARS = 16;

export type GuardianRefusal =
  | 'MINOR_AGE_UNKNOWN'
  | 'PERSON_NOT_UNDER_16'
  | 'MINOR_ALREADY_CLAIMED'
  | 'NOT_VERIFIED_PARENT'
  | 'GUARDIAN_NOT_ADULT'
  | 'GUARDIAN_ACCOUNT_INACTIVE';

export interface GuardianEligibilityInput {
  minorBirthDateAd: string | null;
  minorClaimedByAccount: boolean;
  /** The caller has a live, VERIFIED parent link (biological or adoptive) to the minor from their own claimed Person. */
  hasVerifiedParentEdge: boolean;
  guardianBirthDateAd: string | null;
  guardianAccountUsable: boolean;
  today?: string;
}

/** True when the day-precision AD date of birth makes the Person under 16 today. Unknown is never "under 16". */
export function isUnderGuardianAge(birthDate: string | null | undefined, today: string = todayInNepal()): boolean | null {
  if (!birthDate || !/^\d{4}-\d{2}-\d{2}$/.test(birthDate) || birthDate > today) return null;
  const cutoff = `${String(Number(today.slice(0, 4)) - GUARDIAN_MAX_AGE_YEARS).padStart(4, '0')}${today.slice(4)}`;
  return birthDate > cutoff;
}

/** Returns the first refusal, or null when the caller may become guardian. Never guesses a missing date. */
export function guardianEligibility(input: GuardianEligibilityInput): GuardianRefusal | null {
  const today = input.today ?? todayInNepal();
  if (!input.guardianAccountUsable) return 'GUARDIAN_ACCOUNT_INACTIVE';
  if (!input.hasVerifiedParentEdge) return 'NOT_VERIFIED_PARENT';
  if (isMinor(input.guardianBirthDateAd, today) === true) return 'GUARDIAN_NOT_ADULT';
  const under = isUnderGuardianAge(input.minorBirthDateAd, today);
  if (under === null) return 'MINOR_AGE_UNKNOWN';
  if (!under) return 'PERSON_NOT_UNDER_16';
  if (input.minorClaimedByAccount) return 'MINOR_ALREADY_CLAIMED';
  return null;
}

/** Why an active row no longer confers rights, or null when it still does. */
export function guardianEndReason(input: { edgeStillVerified: boolean; minorBirthDateAd: string | null; today?: string }): 'EDGE_REMOVED' | 'MINOR_TURNED_16' | null {
  if (!input.edgeStillVerified) return 'EDGE_REMOVED';
  return isUnderGuardianAge(input.minorBirthDateAd, input.today ?? todayInNepal()) === true ? null : 'MINOR_TURNED_16';
}

const SCOPES: readonly string[] = ['PRIVATE', 'IMMEDIATE_FAMILY', 'RELATIVES', 'VERIFIED_COMMUNITY', 'PUBLIC'];

export const GUARDIAN_VISIBILITY_FIELDS = {
  phoneVisibility: 'contactVisibility',
  addressVisibility: 'addressVisibility',
  dobVisibility: 'dobVisibility',
  profileVisibility: 'profileVisibility',
} as const satisfies Record<string, MinorPrivacyField>;

/** Names of visibility fields in `requested` that are wider than the minor defaults. Narrowing is always allowed. */
export function widenedVisibilityFields(requested: Partial<Record<keyof typeof GUARDIAN_VISIBILITY_FIELDS, string | undefined>>): string[] {
  return (Object.keys(GUARDIAN_VISIBILITY_FIELDS) as Array<keyof typeof GUARDIAN_VISIBILITY_FIELDS>).filter((k) => {
    const v = requested[k];
    if (v === undefined) return false;
    // An unknown scope value is refused too: it must never slip past the ranking.
    return !SCOPES.includes(v as VisibilityScope) || scopeExceeds(v as VisibilityScope, MINOR_MAX_SCOPE[GUARDIAN_VISIBILITY_FIELDS[k]]);
  });
}
