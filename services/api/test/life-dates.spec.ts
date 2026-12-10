import { BadRequestException } from '@nestjs/common';
import { assertLifeDates, isoDay } from '../src/modules/genealogy/life-dates';

// LIFE-04: death not before birth, no future dates, missing dates stay missing.
describe('life date sanity (LIFE-04)', () => {
  const today = '2026-12-11';
  const code = (fn: () => void) => { try { fn(); return null; } catch (e) { expect(e).toBeInstanceOf(BadRequestException); return ((e as BadRequestException).getResponse() as { errorCode: string }).errorCode; } };

  it('accepts complete, partial and missing dates', () => {
    expect(code(() => assertLifeDates('1950-02-01', '2020-05-06', today))).toBeNull();
    expect(code(() => assertLifeDates(null, '2020-05-06', today))).toBeNull();
    expect(code(() => assertLifeDates('1950-02-01', undefined, today))).toBeNull();
    expect(code(() => assertLifeDates(undefined, undefined, today))).toBeNull();
    expect(code(() => assertLifeDates('1950-02-01', '1950-02-01', today))).toBeNull();
    expect(code(() => assertLifeDates(today, today, today))).toBeNull();
  });

  it('rejects a death before birth and future dates', () => {
    expect(code(() => assertLifeDates('1950-02-01', '1949-12-31', today))).toBe('DEATH_BEFORE_BIRTH');
    expect(code(() => assertLifeDates('2026-12-12', null, today))).toBe('BIRTH_DATE_IN_FUTURE');
    expect(code(() => assertLifeDates('1950-02-01', '2027-01-01', today))).toBe('DEATH_DATE_IN_FUTURE');
  });

  it('reads node-pg DATE values by their calendar day', () => {
    expect(isoDay(new Date(1950, 1, 1))).toBe('1950-02-01');
    expect(isoDay('not a date')).toBeNull();
    expect(code(() => assertLifeDates(new Date(1950, 1, 1), new Date(1949, 11, 31), today))).toBe('DEATH_BEFORE_BIRTH');
  });
});
