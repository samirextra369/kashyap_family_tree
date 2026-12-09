import { BadRequestException } from '@nestjs/common';
import { bsOnlyLabel, isBsOnlyDate, occurrenceSourceDate } from '../src/modules/genealogy/bs-only-date';

describe('CAL-08 BS-only dates (AC-CAL-08-1)', () => {
  it('flags dates before BS 2000 and after BS 2090 as BS only', () => {
    expect(isBsOnlyDate('1985-05-10', undefined, 'birthDateBs')).toBe(true);
    expect(isBsOnlyDate('2091-01-01', null, 'birthDateBs')).toBe(true);
  });
  it('treats in-table dates normally and still validates them', () => {
    expect(isBsOnlyDate('2040-01-01', '1983-04-14', 'birthDateBs')).toBe(false);
    expect(isBsOnlyDate(undefined, undefined, 'birthDateBs')).toBe(false);
    expect(() => isBsOnlyDate('2040-13-01', undefined, 'birthDateBs')).toThrow(BadRequestException);
  });
  it('never accepts or invents an AD date for a BS-only date', () => {
    expect(() => isBsOnlyDate('1985-05-10', '1928-08-26', 'birthDateBs')).toThrow(/no AD date/);
  });
  it('rejects malformed or implausible values', () => {
    for (const bad of ['1985-5-10', '1985/05/10', '1985-13-10', '1985-05-33', '0900-01-01', '3000-01-01', 'garbage'])
      expect(() => isBsOnlyDate(bad, undefined, 'birthDateBs')).toThrow(BadRequestException);
  });
  it('labels BS-only dates and nothing else', () => {
    expect(bsOnlyLabel('1985-05-10', null)).toBe('1985-05-10 BS (BS only)');
    expect(bsOnlyLabel('2040-01-01', null)).toBeNull();
    expect(bsOnlyLabel('1985-05-10', '1928-08-26')).toBeNull();
  });
  it('materializes no birthday or memorial occurrence from a BS-only date', () => {
    expect(occurrenceSourceDate('1985-05-10', null)).toBeNull();
    expect(occurrenceSourceDate('2040-01-01', '1983-04-14')).toBe('1983-04-14');
  });
});
