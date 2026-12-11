import { PrivacyVisibility } from '@kashyap/contracts';
import { nptDateString, nptInstant, shiftCalendarDate } from './calendar-notification-time';

/**
 * R1-8 / LIFE-01 + AD half of LIFE-02. Pure policy, no I/O.
 *
 * TODO(D-04): the BS rule of LIFE-02 (if the month is shorter that year, use the last day of the month)
 * is deliberately NOT built. BS conversion stays gated until Jyphra approves the dataset, so a BS-only or
 * year-only date never produces a birthday. Do not convert BS here.
 */

/** 08:00 Asia/Kathmandu: the same hour as the settled event-day reminder. */
export const BIRTHDAY_NOTIFY_HOUR_NPT = 8;

/** Immediate family means verified kinship distance of at most this many hops (D-03, 07 section 3). */
export const IMMEDIATE_FAMILY_DISTANCE = 1;

export function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

const YMD = /^(\d{4})-(\d{2})-(\d{2})$/;

/** True for a real Gregorian civil date written YYYY-MM-DD. */
export function isValidAdDate(value: string | null | undefined): value is string {
  const m = typeof value === 'string' ? YMD.exec(value) : null;
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}

/**
 * The AD date on which a birthday is celebrated in `year`, or null when there is none (no exact valid AD
 * date, or `year` is not after the birth year). 29 Feb is celebrated on 28 Feb in non-leap years (LIFE-02).
 */
export function adBirthdayCelebrationDate(birthDateAd: string | null | undefined, year: number): string | null {
  if (!isValidAdDate(birthDateAd) || !Number.isInteger(year)) return null;
  const [by, bm, bd] = birthDateAd.split('-').map(Number);
  if (year <= by) return null;
  const day = bm === 2 && bd === 29 && !isLeapYear(year) ? 28 : bd;
  return `${String(year).padStart(4, '0')}-${String(bm).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * The "MM-DD" values of birth dates that are celebrated on civil date `ymd`. Normally just that month and
 * day; on 28 Feb of a non-leap year it also includes 29 Feb.
 */
export function birthMonthDaysCelebratedOn(ymd: string): string[] {
  if (!isValidAdDate(ymd)) return [];
  const md = ymd.slice(5);
  const year = Number(ymd.slice(0, 4));
  if (md === '02-28' && !isLeapYear(year)) return ['02-28', '02-29'];
  if (md === '02-29') return ['02-29'];
  return [md];
}

/** Delivery instant: 08:00 Asia/Kathmandu on the celebration date. */
export function birthdayDueAt(celebrateOn: string): Date {
  return nptInstant(celebrateOn, BIRTHDAY_NOTIFY_HOUR_NPT, 0);
}

export interface BirthdaySubject {
  livingStatus: string | null | undefined;
  isArchived: boolean;
  privacyRedactedAt: Date | string | null | undefined;
  birthDateAd: string | null | undefined;
  deathDateAd?: string | null;
  deathDateBs?: string | null;
  deathYearBs?: number | null;
}

/**
 * LIFE-01 eligibility: LIVING, not archived, not privacy-redacted, exact day-precision AD birth date,
 * and no recorded death. A BS-only or year-only birth never qualifies (birthDateAd is then null).
 */
export function birthdayEligibleSubject(p: BirthdaySubject): boolean {
  return p.livingStatus === 'LIVING' && !p.isArchived && !p.privacyRedactedAt && isValidAdDate(p.birthDateAd)
    && !p.deathDateAd && !p.deathDateBs && p.deathYearBs == null;
}

export type BirthdayOutcome = 'DUE' | 'EXPIRED';

/**
 * Whether a prepared birthday may still be sent at `now`: only on the celebration day (Nepal date) and
 * outside the 21:00-07:00 quiet hours. The 08:00 due time keeps a normal send out of quiet hours.
 */
export function birthdaySendWindow(celebrateOn: string, now: Date): BirthdayOutcome {
  if (nptDateString(now) !== celebrateOn) return 'EXPIRED';
  const hour = Number(new Date(now.getTime() + 345 * 60000).toISOString().slice(11, 13));
  return hour >= 21 || hour < 7 ? 'EXPIRED' : 'DUE';
}

export function nextNptDate(now: Date, days: number): string {
  return shiftCalendarDate(nptDateString(now), days);
}

export interface BirthdayVisibilityInput {
  dobVisibility: string | null | undefined;
  profileVisibility: string | null | undefined;
  /** Known minor or uncertain age (PrivacyEngineService.isMinorOrUncertainAge). */
  minor: boolean;
  /** Verified kinship distance between the recipient's Person and the birthday Person; null when unreachable. */
  distance: number | null;
  relativesMaxDistance: number;
}

/**
 * Whether a verified member may be told about this person's birthday, mirroring the DOB and profile rules of
 * PrivacyEngineService for a living non-self viewer. Minors (known or uncertain age) go only to verified
 * immediate family and never when the DOB is PRIVATE. Never grants more than the engine would.
 */
export function recipientMaySeeBirthday(i: BirthdayVisibilityInput): boolean {
  const immediate = i.distance !== null && i.distance <= IMMEDIATE_FAMILY_DISTANCE;
  const dob = i.dobVisibility ?? PrivacyVisibility.VERIFIED_COMMUNITY;
  const profile = i.profileVisibility ?? PrivacyVisibility.VERIFIED_COMMUNITY;
  if (dob === PrivacyVisibility.PRIVATE || profile === PrivacyVisibility.PRIVATE) return false;
  if (i.minor) return immediate;
  if (profile === PrivacyVisibility.IMMEDIATE_FAMILY && !immediate) return false;
  if (dob === PrivacyVisibility.IMMEDIATE_FAMILY) return immediate;
  if (dob === PrivacyVisibility.RELATIVES) return immediate || (i.distance !== null && i.distance <= i.relativesMaxDistance);
  return true;
}

/** Generic, name-free lock-screen copy (08-UX-Design, no names, no dates, no kinship term). */
export const BIRTHDAY_MESSAGE = 'आज परिवारमा जन्मदिन छ। (A family birthday today)';
export const BIRTHDAY_ACTION = 'BIRTHDAY_TODAY';
