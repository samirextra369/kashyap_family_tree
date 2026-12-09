import { ForbiddenException, Inject, Injectable, Optional } from '@nestjs/common';
import { VisibilityScope } from '@kashyap/contracts';
import { DatabaseService } from '../../database/database.service';
import { APP_CONFIG, AppConfig } from '../../platform/config/app-config';

/** IAM-08 / PRF-10 (D-07): accounts below this age get the locked minor defaults of 07 §3. */
export const ADULT_AGE_YEARS = 18;

export const MINOR_NOT_ALLOWED = 'MINOR_NOT_ALLOWED';
export const MINOR_VISIBILITY_LOCKED = 'MINOR_VISIBILITY_LOCKED';
export const MINOR_LOCK_REASON = 'AVAILABLE_FROM_AGE_18' as const;

/** Widest scope a minor account may choose per field (narrowing is always allowed). */
export const MINOR_MAX_SCOPE = {
  contactVisibility: 'PRIVATE',
  addressVisibility: 'PRIVATE',
  dobVisibility: 'IMMEDIATE_FAMILY',
  profileVisibility: 'IMMEDIATE_FAMILY',
} as const satisfies Record<string, VisibilityScope>;
export type MinorPrivacyField = keyof typeof MINOR_MAX_SCOPE;

const SCOPE_RANK: readonly VisibilityScope[] = ['PRIVATE', 'IMMEDIATE_FAMILY', 'RELATIVES', 'VERIFIED_COMMUNITY', 'PUBLIC'];

/** Today's civil date in Asia/Kathmandu (UTC+05:45, no DST), as YYYY-MM-DD. */
export function todayInNepal(now: Date = new Date()): string {
  return new Date(now.getTime() + (5 * 60 + 45) * 60000).toISOString().slice(0, 10);
}

/** Exact calendar-date cut-off for `years` of age. Same-day month/day rule as meetsMinimumAge. */
function reached(birthDate: string, todayNepal: string, years: number): boolean {
  const cutoff = `${String(Number(todayNepal.slice(0, 4)) - years).padStart(4, '0')}${todayNepal.slice(4)}`;
  return birthDate <= cutoff;
}

/**
 * True when under 18 on `todayNepal`, false when 18 or older, null when the age cannot be known
 * (no AD date of birth, e.g. BS-only). Never guesses or converts calendars. A birth date in the
 * future is treated as unknown, not as a minor.
 */
export function isMinor(birthDate: string | null | undefined, todayNepal: string): boolean | null {
  if (!birthDate || !/^\d{4}-\d{2}-\d{2}$/.test(birthDate) || birthDate > todayNepal) return null;
  return !reached(birthDate, todayNepal, ADULT_AGE_YEARS);
}

/** True when the member was under 18 on `referenceDay` (when they joined) and is 18+ on `todayNepal`. */
export function turnedAdultSince(birthDate: string | null | undefined, referenceDay: string, todayNepal: string): boolean {
  return isMinor(birthDate, referenceDay) === true && isMinor(birthDate, todayNepal) === false;
}

export function scopeExceeds(scope: VisibilityScope, max: VisibilityScope): boolean {
  return SCOPE_RANK.indexOf(scope) > SCOPE_RANK.indexOf(max);
}

export function minorNotAllowed(): ForbiddenException {
  return new ForbiddenException({ statusCode: 403, code: MINOR_NOT_ALLOWED, message: 'This action is available from age 18.' });
}

export function minorVisibilityLocked(fields: string[]): ForbiddenException {
  return new ForbiddenException({ statusCode: 403, code: MINOR_VISIBILITY_LOCKED, reason: MINOR_LOCK_REASON, fields, message: 'Available from age 18.' });
}

export type Queryable = { query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }> };

/**
 * The stored AD date of birth of an account: the linked Person's `birth_date_ad`, else the self-reported
 * onboarding date. Returns null when neither exists (including BS-only), never a derived value.
 */
export async function loadAccountBirthDate(runner: Queryable, userId: string): Promise<{ birthDate: string | null; joinedDay: string | null; ackAt: Date | null; attestedAt: Date | null }> {
  const res = await runner.query(
    `SELECT p.birth_date_ad::text AS person_dob, u.unlinked_profile, u.created_at, u.min_age_attested_at, u.adult_privacy_prompt_ack_at
       FROM user_accounts u LEFT JOIN persons p ON p.id = u.person_id WHERE u.id = $1`,
    [userId],
  );
  const row = res.rows[0];
  if (!row) return { birthDate: null, joinedDay: null, ackAt: null, attestedAt: null };
  let profile: unknown = row.unlinked_profile;
  if (typeof profile === 'string') { try { profile = JSON.parse(profile); } catch { profile = {}; } }
  const self = (profile as { personalProfile?: { birthDate?: { calendar?: string; value?: string } } } | null)?.personalProfile?.birthDate;
  const selfDob = self?.calendar === 'AD' && typeof self.value === 'string' ? self.value : null;
  const attestedAt = (row.min_age_attested_at as Date | null) ?? null;
  const created = (attestedAt ?? (row.created_at as Date | null)) ?? null;
  return {
    birthDate: (row.person_dob as string | null) ?? selfDob,
    joinedDay: created ? todayInNepal(new Date(created)) : null,
    ackAt: (row.adult_privacy_prompt_ack_at as Date | null) ?? null,
    attestedAt,
  };
}

/**
 * Cross-lane entry point: other modules (auth access invites, mutual-consent linking, governance roles)
 * inject this and call `assertNotMinor`. It is a no-op while MIN_AGE_ENFORCEMENT_ENABLED is off and for
 * accounts whose age is unknown.
 */
@Injectable()
export class MinorPolicyService {
  constructor(private readonly db: DatabaseService, @Optional() @Inject(APP_CONFIG) private readonly appConfig?: AppConfig) {}

  async isMinorAccount(userId: string, client?: Queryable): Promise<boolean> {
    if (!this.appConfig?.minAge?.enforcementEnabled) return false;
    const { birthDate } = await loadAccountBirthDate(client ?? this.db, userId);
    return isMinor(birthDate, todayInNepal()) === true;
  }

  /**
   * True when the account's recorded date of birth makes it under 18 today, regardless of
   * MIN_AGE_ENFORCEMENT_ENABLED. Use for privacy exclusions (e.g. analytics) that must hold even
   * while the age gate is off. Unknown or invalid DOB returns false (no age declared yet).
   */
  async isKnownMinor(userId: string, client?: Queryable): Promise<boolean> {
    const { birthDate } = await loadAccountBirthDate(client ?? this.db, userId);
    return isMinor(birthDate, todayInNepal()) === true;
  }

  async assertNotMinor(userId: string, client?: Queryable): Promise<void> {
    if (await this.isMinorAccount(userId, client)) throw minorNotAllowed();
  }
}
