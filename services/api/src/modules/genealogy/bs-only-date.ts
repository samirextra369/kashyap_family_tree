import { BadRequestException } from '@nestjs/common';
import { BS_MAX_YEAR, BS_MIN_YEAR, isValidBsDate } from '@kashyap/localization';

/** Year bounds of the persons.*_year_bs CHECK constraints; dates outside the BS table are historical records only. */
const RECORD_MIN_YEAR = 1500;
const RECORD_MAX_YEAR = 2200;

/**
 * CAL-08: a BS date outside the BS 2000-2090 table is kept exactly as supplied, with no AD date.
 * Inside the table the date must be a real BS date. Outside it only the shape can be checked
 * (month 1..12, day 1..32); month lengths are unknown there, so none are guessed.
 * Throws for malformed values and for an AD date supplied next to a BS-only date.
 */
export function isBsOnlyDate(bsDate: string | null | undefined, adDate: string | null | undefined, field: string): boolean {
  if (bsDate === undefined || bsDate === null || bsDate === '') return false;
  const m = typeof bsDate === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(bsDate) : null;
  if (!m) throw new BadRequestException(`${field} must be a BS date as YYYY-MM-DD`);
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (year >= BS_MIN_YEAR && year <= BS_MAX_YEAR) {
    if (!isValidBsDate(year, month, day)) throw new BadRequestException(`${field} is not a valid Bikram Sambat date`);
    return false;
  }
  if (year < RECORD_MIN_YEAR || year > RECORD_MAX_YEAR || month < 1 || month > 12 || day < 1 || day > 32) {
    throw new BadRequestException(`${field} is not a plausible Bikram Sambat date`);
  }
  if (adDate) throw new BadRequestException(`${field} is outside the supported BS calendar, so no AD date can be stored with it`);
  return true;
}

/** "1985-05-10 BS (BS only)" for BS-only dates, otherwise null (callers keep their normal display). */
export function bsOnlyLabel(bsDate: string | null | undefined, adDate: string | null | undefined): string | null {
  if (!bsDate || adDate) return null;
  const year = Number(bsDate.slice(0, 4));
  return year >= BS_MIN_YEAR && year <= BS_MAX_YEAR ? null : `${bsDate} BS (BS only)`;
}

/** The only date a birthday or memorial occurrence may be derived from: the AD date, else nothing. Never converts. */
export function occurrenceSourceDate(_bsDate: string | null | undefined, adDate: string | null | undefined): string | null {
  return adDate || null;
}
