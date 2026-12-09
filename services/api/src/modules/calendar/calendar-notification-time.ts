const NEPAL_OFFSET_MS = 345 * 60 * 1000;
const NEPAL_ZONES = new Set(['Asia/Kathmandu', 'Asia/Katmandu']);

/** Optional virtual clock injection token for deterministic scheduling and dispatch tests. */
export const CALENDAR_CLOCK = Symbol('CALENDAR_CLOCK');

export type ReminderKind = 'EVENT_DAY' | 'EVENING_BEFORE';

export interface CalendarPushQuietHoursOptions {
  useDeviceTimeZone?: boolean;
  timeZone?: string | null;
}

export interface CalendarReminderSchedule {
  localDate: string;
  dueAt: Date;
  reminderKind: ReminderKind;
}

interface WallClockParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

function wallClockParts(instant: Date, timeZone: string): WallClockParts {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(instant);
  const num = (type: string): number => Number(parts.find((p) => p.type === type)!.value);
  return {
    year: num('year'),
    month: num('month'),
    day: num('day'),
    hour: num('hour'),
    minute: num('minute'),
  };
}

function formatYmd(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** Canonical Nepal (UTC+5:45) YYYY-MM-DD date string for an instant. */
export function nptDateString(instant: Date): string {
  const local = new Date(instant.getTime() + NEPAL_OFFSET_MS);
  return formatYmd(local.getUTCFullYear(), local.getUTCMonth() + 1, local.getUTCDate());
}

/** Shifts a YYYY-MM-DD calendar date by `days` days without local TZ dependence. */
export function shiftCalendarDate(ymd: string, days: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const shifted = new Date(Date.UTC(y, m - 1, d + days));
  return formatYmd(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, shifted.getUTCDate());
}

/** Returns the UTC instant for YYYY-MM-DD HH:mm:00 in Asia/Kathmandu (+05:45). */
export function nptInstant(ymd: string, hour: number, minute = 0): Date {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, hour, minute, 0, 0) - NEPAL_OFFSET_MS);
}

/** Fixed Asia/Kathmandu (21:00-07:00) quiet-hours calculation. */
function nepalPushResumeAt(now: Date): Date | null {
  const local = new Date(now.getTime() + NEPAL_OFFSET_MS);
  const hour = local.getUTCHours();
  if (hour >= 7 && hour < 21) return null;
  const day = local.getUTCDate() + (hour >= 21 ? 1 : 0);
  return new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), day, 7) - NEPAL_OFFSET_MS);
}

/**
 * Computes when a calendar push may resume if `now` falls inside quiet hours (21:00-07:00).
 *
 * Owner-approved fixed Nepal policy is always the default. Opt-in device-timezone quiet hours
 * only apply when `useDeviceTimeZone` is true and `timeZone` is a valid non-Nepal IANA zone.
 */
export function calendarPushResumeAt(now: Date, options?: CalendarPushQuietHoursOptions): Date | null {
  const tz = options?.useDeviceTimeZone ? options.timeZone?.trim() : undefined;
  if (!tz || NEPAL_ZONES.has(tz)) {
    return nepalPushResumeAt(now);
  }
  let current: WallClockParts;
  try {
    current = wallClockParts(now, tz);
  } catch {
    return nepalPushResumeAt(now);
  }
  if (current.hour >= 7 && current.hour < 21) return null;
  const targetWallMs = Date.UTC(current.year, current.month - 1, current.day + (current.hour >= 21 ? 1 : 0), 7, 0, 0, 0);
  let candidate = targetWallMs;
  for (let i = 0; i < 3; i++) {
    const got = wallClockParts(new Date(candidate), tz);
    const gotWallMs = Date.UTC(got.year, got.month - 1, got.day, got.hour, got.minute, 0, 0);
    const delta = targetWallMs - gotWallMs;
    if (delta === 0) break;
    candidate += delta;
  }
  return new Date(candidate);
}

/**
 * Computes the canonical reminder schedule for an event occurrence.
 *
 * - Stored event start times and the canonical NPT event date never change.
 * - Timed events whose start time has already passed return `null`.
 * - Under D-05 (default, `reminderEdgesEnabled = false`): 08:00 NPT on the event's NPT date.
 * - Under D-12(a) (`reminderEdgesEnabled = true`): timed events starting before 09:00 NPT
 *   schedule an `EVENING_BEFORE` reminder at 20:00 NPT the prior evening (skipped if already past).
 */
export function computeEventReminderSchedule(input: {
  startsAt: Date;
  isAllDay: boolean;
  now: Date;
  reminderEdgesEnabled: boolean;
}): CalendarReminderSchedule | null {
  const startMs = input.startsAt.getTime();
  const nowMs = input.now.getTime();
  if (!Number.isFinite(startMs) || !Number.isFinite(nowMs)) return null;

  const localDate = nptDateString(input.startsAt);
  const todayNpt = nptDateString(input.now);

  if (!input.isAllDay && startMs <= nowMs) return null;
  if (input.isAllDay && localDate < todayNpt) return null;

  const startHourNpt = new Date(startMs + NEPAL_OFFSET_MS).getUTCHours();
  if (input.reminderEdgesEnabled && !input.isAllDay && startHourNpt < 9) {
    const dueAt = nptInstant(shiftCalendarDate(localDate, -1), 20, 0);
    if (dueAt.getTime() <= nowMs) return null;
    return { localDate, dueAt, reminderKind: 'EVENING_BEFORE' };
  }

  return {
    localDate,
    dueAt: nptInstant(localDate, 8, 0),
    reminderKind: 'EVENT_DAY',
  };
}
