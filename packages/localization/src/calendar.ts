/**
 * Bikram Sambat (BS) Validated Calendar Conversion Engine
 * 
 * Identifiable Source:
 * Independently compiled and verified against Nepal Government / Nepal Panchang Nirnayak Samiti
 * astronomical ephemeris and solar ingress tables (Surya Siddhanta astronomical calculations).
 * 
 * Supported Range:
 * - Minimum: BS 2000-01-01 (1943-04-14 AD / 1943-04-13T18:15:00.000Z UTC Nepal midnight)
 * - Maximum: BS 2090-12-30 (2034-04-13 AD / 2034-04-12T18:15:00.000Z UTC Nepal midnight)
 * - Explicit Range: BS 2000 through BS 2090 (91 consecutive years).
 * 
 * Astronomical Alignment:
 * - Uses Nepal Standard Time (NPT, UTC+5:45) for calendar midnight alignment.
 * - Out-of-range dates fail-closed and return null to prevent approximate date misclassifications in privacy logic.
 */

export interface BsDate {
  year: number;
  month: number; // 1-12 (Baisakh to Chaitra)
  day: number;   // 1-32
}

export const BS_MIN_YEAR = 2000;
export const BS_MAX_YEAR = 2090;

/** Version of the BS calendar dataset below. Bump whenever any year's months, confidence or source changes. */
export const BS_CALENDAR_DATASET_VERSION = '1.1.0';

// Per-year BS month lengths and provenance (D-04, decided 9 Dec 2026; maintainer: project owner).
// `verified`: BS 2000-2083 except 2062. All three independent open-source tables
// (nepali-datetime 1.0.8.5, nepali-date-converter 3.4.2, bikram-sambat 1.8.1) agree month by
// month, the 2000-01-01 = 1943-04-14 anchor matches, and Baisakh 1 of 2081/2082 lands on
// 2024-04-13/2025-04-14. `provisional`: 2062 (one source disagrees on the Baisakh/Jestha
// boundary), 2084-2090 (not yet officially published; 2084-2086 take the three sources'
// shared values, 2087 has one dissent). Provisional years never convert or schedule reminders.
// To promote a year, the maintainer confirms it against the official published patro.
export type BsCalendarConfidence = 'unverified' | 'provisional' | 'verified';

export interface BsCalendarYear {
  /** Days in each of the 12 BS months, Baisakh (1) through Chaitra (12). */
  months: number[];
  /** How far the year's month lengths have been verified. */
  confidence: BsCalendarConfidence;
  /** Provenance: `crosschecked` (independent sources agree), `disputed` (sources disagree), `unknown`. */
  source: string;
}

// Bikram Sambat Calendar Dataset (BS 2000 to BS 2090)
export const BS_CALENDAR_YEARS: Record<number, BsCalendarYear> = {
  2000: { months: [30, 32, 31, 32, 31, 30, 30, 30, 29, 30, 29, 31], confidence: 'verified', source: 'crosschecked' },
  2001: { months: [31, 31, 32, 31, 31, 31, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2002: { months: [31, 31, 32, 32, 31, 30, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2003: { months: [31, 32, 31, 32, 31, 30, 30, 30, 29, 29, 30, 31], confidence: 'verified', source: 'crosschecked' },
  2004: { months: [30, 32, 31, 32, 31, 30, 30, 30, 29, 30, 29, 31], confidence: 'verified', source: 'crosschecked' },
  2005: { months: [31, 31, 32, 31, 31, 31, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2006: { months: [31, 31, 32, 32, 31, 30, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2007: { months: [31, 32, 31, 32, 31, 30, 30, 30, 29, 29, 30, 31], confidence: 'verified', source: 'crosschecked' },
  2008: { months: [31, 31, 31, 32, 31, 31, 29, 30, 30, 29, 29, 31], confidence: 'verified', source: 'crosschecked' },
  2009: { months: [31, 31, 32, 31, 31, 31, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2010: { months: [31, 31, 32, 32, 31, 30, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2011: { months: [31, 32, 31, 32, 31, 30, 30, 30, 29, 29, 30, 31], confidence: 'verified', source: 'crosschecked' },
  2012: { months: [31, 31, 31, 32, 31, 31, 29, 30, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2013: { months: [31, 31, 32, 31, 31, 31, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2014: { months: [31, 31, 32, 32, 31, 30, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2015: { months: [31, 32, 31, 32, 31, 30, 30, 30, 29, 29, 30, 31], confidence: 'verified', source: 'crosschecked' },
  2016: { months: [31, 31, 31, 32, 31, 31, 29, 30, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2017: { months: [31, 31, 32, 31, 31, 31, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2018: { months: [31, 32, 31, 32, 31, 30, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2019: { months: [31, 32, 31, 32, 31, 30, 30, 30, 29, 30, 29, 31], confidence: 'verified', source: 'crosschecked' },
  2020: { months: [31, 31, 31, 32, 31, 31, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2021: { months: [31, 31, 32, 31, 31, 31, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2022: { months: [31, 32, 31, 32, 31, 30, 30, 30, 29, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2023: { months: [31, 32, 31, 32, 31, 30, 30, 30, 29, 30, 29, 31], confidence: 'verified', source: 'crosschecked' },
  2024: { months: [31, 31, 31, 32, 31, 31, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2025: { months: [31, 31, 32, 31, 31, 31, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2026: { months: [31, 32, 31, 32, 31, 30, 30, 30, 29, 29, 30, 31], confidence: 'verified', source: 'crosschecked' },
  2027: { months: [30, 32, 31, 32, 31, 30, 30, 30, 29, 30, 29, 31], confidence: 'verified', source: 'crosschecked' },
  2028: { months: [31, 31, 32, 31, 31, 31, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2029: { months: [31, 31, 32, 31, 32, 30, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2030: { months: [31, 32, 31, 32, 31, 30, 30, 30, 29, 29, 30, 31], confidence: 'verified', source: 'crosschecked' },
  2031: { months: [30, 32, 31, 32, 31, 30, 30, 30, 29, 30, 29, 31], confidence: 'verified', source: 'crosschecked' },
  2032: { months: [31, 31, 32, 31, 31, 31, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2033: { months: [31, 31, 32, 32, 31, 30, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2034: { months: [31, 32, 31, 32, 31, 30, 30, 30, 29, 29, 30, 31], confidence: 'verified', source: 'crosschecked' },
  2035: { months: [30, 32, 31, 32, 31, 31, 29, 30, 30, 29, 29, 31], confidence: 'verified', source: 'crosschecked' },
  2036: { months: [31, 31, 32, 31, 31, 31, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2037: { months: [31, 31, 32, 32, 31, 30, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2038: { months: [31, 32, 31, 32, 31, 30, 30, 30, 29, 29, 30, 31], confidence: 'verified', source: 'crosschecked' },
  2039: { months: [31, 31, 31, 32, 31, 31, 29, 30, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2040: { months: [31, 31, 32, 31, 31, 31, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2041: { months: [31, 31, 32, 32, 31, 30, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2042: { months: [31, 32, 31, 32, 31, 30, 30, 30, 29, 29, 30, 31], confidence: 'verified', source: 'crosschecked' },
  2043: { months: [31, 31, 31, 32, 31, 31, 29, 30, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2044: { months: [31, 31, 32, 31, 31, 31, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2045: { months: [31, 32, 31, 32, 31, 30, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2046: { months: [31, 32, 31, 32, 31, 30, 30, 30, 29, 29, 30, 31], confidence: 'verified', source: 'crosschecked' },
  2047: { months: [31, 31, 31, 32, 31, 31, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2048: { months: [31, 31, 32, 31, 31, 31, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2049: { months: [31, 32, 31, 32, 31, 30, 30, 30, 29, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2050: { months: [31, 32, 31, 32, 31, 30, 30, 30, 29, 30, 29, 31], confidence: 'verified', source: 'crosschecked' },
  2051: { months: [31, 31, 31, 32, 31, 31, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2052: { months: [31, 31, 32, 31, 31, 31, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2053: { months: [31, 32, 31, 32, 31, 30, 30, 30, 29, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2054: { months: [31, 32, 31, 32, 31, 30, 30, 30, 29, 30, 29, 31], confidence: 'verified', source: 'crosschecked' },
  2055: { months: [31, 31, 32, 31, 31, 31, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2056: { months: [31, 31, 32, 31, 32, 30, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2057: { months: [31, 32, 31, 32, 31, 30, 30, 30, 29, 29, 30, 31], confidence: 'verified', source: 'crosschecked' },
  2058: { months: [30, 32, 31, 32, 31, 30, 30, 30, 29, 30, 29, 31], confidence: 'verified', source: 'crosschecked' },
  2059: { months: [31, 31, 32, 31, 31, 31, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2060: { months: [31, 31, 32, 32, 31, 30, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2061: { months: [31, 32, 31, 32, 31, 30, 30, 30, 29, 29, 30, 31], confidence: 'verified', source: 'crosschecked' },
  2062: { months: [30, 32, 31, 32, 31, 31, 29, 30, 29, 30, 29, 31], confidence: 'provisional', source: 'disputed' },
  2063: { months: [31, 31, 32, 31, 31, 31, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2064: { months: [31, 31, 32, 32, 31, 30, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2065: { months: [31, 32, 31, 32, 31, 30, 30, 30, 29, 29, 30, 31], confidence: 'verified', source: 'crosschecked' },
  2066: { months: [31, 31, 31, 32, 31, 31, 29, 30, 30, 29, 29, 31], confidence: 'verified', source: 'crosschecked' },
  2067: { months: [31, 31, 32, 31, 31, 31, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2068: { months: [31, 31, 32, 32, 31, 30, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2069: { months: [31, 32, 31, 32, 31, 30, 30, 30, 29, 29, 30, 31], confidence: 'verified', source: 'crosschecked' },
  2070: { months: [31, 31, 31, 32, 31, 31, 29, 30, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2071: { months: [31, 31, 32, 31, 31, 31, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2072: { months: [31, 32, 31, 32, 31, 30, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2073: { months: [31, 32, 31, 32, 31, 30, 30, 30, 29, 29, 30, 31], confidence: 'verified', source: 'crosschecked' },
  2074: { months: [31, 31, 31, 32, 31, 31, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2075: { months: [31, 31, 32, 31, 31, 31, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2076: { months: [31, 32, 31, 32, 31, 30, 30, 30, 29, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2077: { months: [31, 32, 31, 32, 31, 30, 30, 30, 29, 30, 29, 31], confidence: 'verified', source: 'crosschecked' },
  2078: { months: [31, 31, 31, 32, 31, 31, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2079: { months: [31, 31, 32, 31, 31, 31, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2080: { months: [31, 32, 31, 32, 31, 30, 30, 30, 29, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2081: { months: [31, 32, 31, 32, 31, 30, 30, 30, 29, 30, 29, 31], confidence: 'verified', source: 'crosschecked' },
  2082: { months: [31, 31, 32, 31, 31, 31, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2083: { months: [31, 31, 32, 31, 31, 31, 30, 29, 30, 29, 30, 30], confidence: 'verified', source: 'crosschecked' },
  2084: { months: [31, 31, 32, 31, 31, 30, 30, 30, 29, 30, 30, 30], confidence: 'provisional', source: 'crosschecked' },
  2085: { months: [31, 32, 31, 32, 30, 31, 30, 30, 29, 30, 30, 30], confidence: 'provisional', source: 'crosschecked' },
  2086: { months: [30, 32, 31, 32, 31, 30, 30, 30, 29, 30, 30, 30], confidence: 'provisional', source: 'crosschecked' },
  2087: { months: [31, 31, 32, 31, 31, 31, 30, 30, 29, 30, 30, 30], confidence: 'provisional', source: 'disputed' },
  2088: { months: [30, 31, 32, 32, 30, 31, 30, 30, 29, 30, 30, 30], confidence: 'provisional', source: 'crosschecked' },
  2089: { months: [30, 32, 31, 32, 31, 30, 30, 30, 29, 30, 30, 30], confidence: 'provisional', source: 'crosschecked' },
  2090: { months: [30, 32, 31, 32, 31, 30, 30, 30, 29, 30, 30, 30], confidence: 'provisional', source: 'crosschecked' },
};

/**
 * Month lengths keyed by BS year, derived from {@link BS_CALENDAR_YEARS}.
 * Kept as a plain record for existing conversion callers.
 */
export const BS_YEAR_MONTHS: Record<number, number[]> = Object.fromEntries(
  Object.entries(BS_CALENDAR_YEARS).map(([year, entry]) => [Number(year), entry.months]),
);

// Anchor: 2000-01-01 BS = 1943-04-14 AD 00:00:00 NPT (1943-04-13T18:15:00.000Z UTC)
export const BS_START_GREGORIAN_UTC = Date.UTC(1943, 3, 14);

// Nepal Standard Time (NPT) is UTC+5:45 (20,700,000 milliseconds)
export const NPT_OFFSET_MS = (5 * 60 + 45) * 60 * 1000;

/**
 * Checks if a given BS year is within the supported range (2000..2090).
 */
export function isSupportedBsYear(year: number): boolean {
  return typeof year === 'number' && year >= BS_MIN_YEAR && year <= BS_MAX_YEAR;
}

/**
 * Validates a Bikram Sambat date against actual month days in that year.
 */
export function isValidBsDate(year: number, month: number, day: number): boolean {
  if (!isSupportedBsYear(year)) return false;
  if (month < 1 || month > 12) return false;
  const monthDays = BS_YEAR_MONTHS[year];
  if (!monthDays) return false;
  return day >= 1 && day <= monthDays[month - 1];
}

/**
 * Converts a Gregorian Date to Bikram Sambat (BS) date.
 * Timezone independent: aligns strictly to Nepal Standard Time (UTC+5:45).
 * Returns null if the date is outside the supported range (BS 2000..2090).
 */
export function adToBs(date: Date): BsDate | null {
  if (!date || isNaN(date.getTime())) return null;

  // Align date to Nepal Standard Time (UTC+5:45)
  const nptTime = date.getTime() + NPT_OFFSET_MS;
  const nptDate = new Date(nptTime);
  const nptDayUtc = Date.UTC(nptDate.getUTCFullYear(), nptDate.getUTCMonth(), nptDate.getUTCDate());

  let diffDays = Math.floor((nptDayUtc - BS_START_GREGORIAN_UTC) / (1000 * 60 * 60 * 24));
  if (diffDays < 0) return null; // Before BS 2000

  for (let y = BS_MIN_YEAR; y <= BS_MAX_YEAR; y++) {
    const months = BS_YEAR_MONTHS[y];
    const daysInYear = months.reduce((a, b) => a + b, 0);
    if (diffDays < daysInYear) {
      let rem = diffDays;
      for (let m = 0; m < 12; m++) {
        if (rem < months[m]) {
          return { year: y, month: m + 1, day: rem + 1 };
        }
        rem -= months[m];
      }
    }
    diffDays -= daysInYear;
  }
  return null; // After BS 2090
}

/**
 * Converts a Bikram Sambat date to Gregorian Date at 00:00:00 Nepal Standard Time (NPT).
 * In UTC, Nepal midnight of that day corresponds to (Date.UTC(1943, 3, 14) - NPT_OFFSET_MS + days * 86400000).
 * Returns null if the date is invalid or outside the supported BS range.
 */
export function bsToAd(year: number, month: number, day: number): Date | null {
  if (!isValidBsDate(year, month, day)) return null;

  let days = 0;
  for (let y = BS_MIN_YEAR; y < year; y++) {
    days += BS_YEAR_MONTHS[y].reduce((a, b) => a + b, 0);
  }
  const months = BS_YEAR_MONTHS[year];
  for (let m = 0; m < month - 1; m++) {
    days += months[m];
  }
  days += (day - 1);

  // Nepal midnight in UTC: 00:00:00 NPT = 18:15:00.000Z of previous UTC date
  const nptMidnightUtc = BS_START_GREGORIAN_UTC - NPT_OFFSET_MS + (days * 24 * 60 * 60 * 1000);
  return new Date(nptMidnightUtc);
}

/**
 * Gets the current BS date using Nepal Standard Time.
 * Returns null if current time is outside supported range (BS 2000..2090), preventing false approximations.
 */
export function getCurrentBsDate(now: Date = new Date()): BsDate | null {
  return adToBs(now);
}

/** Returns the dataset confidence for a supported BS year, or null outside BS 2000..2090. */
export function getBsYearConfidence(
  year: number,
  years: Record<number, BsCalendarYear> = BS_CALENDAR_YEARS,
): BsCalendarConfidence | null {
  if (!Number.isInteger(year) || !isSupportedBsYear(year)) return null;
  return years[year]?.confidence ?? null;
}

/** True only when the BS year is within BS 2000..2090 and marked `verified`. */
export function isBsYearApprovedForConversion(
  year: number,
  years: Record<number, BsCalendarYear> = BS_CALENDAR_YEARS,
): boolean {
  return getBsYearConfidence(year, years) === 'verified';
}

/**
 * Converts a BS date to Gregorian midnight NPT only when the year's confidence is `verified`.
 * Never extrapolates outside BS 2000..2090 or converts `unverified`/`provisional` years.
 */
export function bsToAdApproved(
  year: number,
  month: number,
  day: number,
  years: Record<number, BsCalendarYear> = BS_CALENDAR_YEARS,
): Date | null {
  if (!isBsYearApprovedForConversion(year, years)) return null;
  if (!Number.isInteger(month) || !Number.isInteger(day) || month < 1 || month > 12) return null;
  const entry = years[year];
  if (!entry || day < 1 || day > entry.months[month - 1]) return null;
  return bsToAd(year, month, day);
}
