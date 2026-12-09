import { BadRequestException, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import { CompletePersonalProfileDto } from '@kashyap/contracts';
import {
  BS_CALENDAR_YEARS,
  BsCalendarYear,
  NPT_OFFSET_MS,
  bsToAd,
  isBsYearApprovedForConversion,
  isSupportedBsYear,
} from '@kashyap/localization';
import { allowedFields, textField } from '../../common/validation/request-fields';

export interface PersonalProfileValidationOptions {
  bsConversionApproved?: boolean;
  bsYears?: Record<number, BsCalendarYear>;
  /** Internal only: rehydrates already-persisted BS profiles from unlinked_profile JSONB. */
  allowPersistedBs?: boolean;
}

/** Self-reported account details only; this never proves a genealogy identity. */
export function validatePersonalProfile(
  body: unknown,
  now: Date = new Date(),
  minAgeYears?: number,
  options?: PersonalProfileValidationOptions,
): CompletePersonalProfileDto {
  allowedFields(body, ['fullName', 'nameLanguage', 'birthDate', 'fatherName', 'motherName']);
  const value = body as any;
  const fullName = name(value.fullName, 'Full name');
  if (!['ne', 'en'].includes(value.nameLanguage)) throw new BadRequestException('Choose Nepali or English for the name');
  allowedFields(value.birthDate, ['calendar', 'value']);
  if (!['AD', 'BS'].includes(value.birthDate.calendar)) throw new BadRequestException('Choose AD or BS for the birth date');

  const todayNepal = new Date(now.getTime() + NPT_OFFSET_MS).toISOString().slice(0, 10);
  const date = value.birthDate.value;

  if (value.birthDate.calendar === 'BS') {
    if (!options?.bsConversionApproved && !options?.allowPersistedBs) {
      // Existing calendar tables are not an approved onboarding conversion source.
      // In particular, never accept a future DOB by treating a BS value as AD.
      throw new ServiceUnavailableException('BS birth date validation is awaiting approved calendar data; enter the original AD date if known');
    }
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      throw new BadRequestException('A complete YYYY-MM-DD birth date is required');
    }
    const [year, month, day] = date.split('-').map(Number);
    if (!isSupportedBsYear(year)) {
      throw new BadRequestException(`Bikram Sambat year ${year} is outside supported range (BS 2000 - BS 2090)`);
    }
    const bsYears = options?.bsYears ?? BS_CALENDAR_YEARS;
    if (!options?.allowPersistedBs && !isBsYearApprovedForConversion(year, bsYears)) {
      throw new ServiceUnavailableException('BS birth date validation is awaiting approved calendar data for this year; enter the original AD date if known');
    }
    const yearEntry = bsYears[year];
    if (!yearEntry || month < 1 || month > 12 || day < 1 || day > yearEntry.months[month - 1]) {
      throw new BadRequestException('Enter a valid complete birth date');
    }
    const converted = bsToAd(year, month, day);
    if (!converted) {
      throw new BadRequestException('Enter a valid complete birth date');
    }
    const adDate = new Date(converted.getTime() + NPT_OFFSET_MS).toISOString().slice(0, 10);
    if (adDate > todayNepal) throw new BadRequestException('Birth date cannot be in the future');
    if (minAgeYears !== undefined && !meetsMinimumAge(adDate, todayNepal, minAgeYears)) {
      throw new UnprocessableEntityException({ statusCode: 422, code: 'AGE_BELOW_MINIMUM', message: 'You do not meet the minimum age to use this app.' });
    }
    const result: CompletePersonalProfileDto = { fullName, nameLanguage: value.nameLanguage, birthDate: { calendar: 'BS', value: date } };
    for (const field of ['fatherName', 'motherName'] as const) {
      if (value[field] !== undefined) result[field] = name(value[field], field === 'fatherName' ? 'Father name' : 'Mother name');
    }
    return result;
  }

  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new BadRequestException('A complete YYYY-MM-DD birth date is required');
  const parsed = new Date(`${date}T00:00:00.000Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date || Number(date.slice(0, 4)) < 1) {
    throw new BadRequestException('Enter a valid complete birth date');
  }
  if (date > todayNepal) throw new BadRequestException('Birth date cannot be in the future');
  if (minAgeYears !== undefined && !meetsMinimumAge(date, todayNepal, minAgeYears)) {
    throw new UnprocessableEntityException({ statusCode: 422, code: 'AGE_BELOW_MINIMUM', message: 'You do not meet the minimum age to use this app.' });
  }
  const result: CompletePersonalProfileDto = { fullName, nameLanguage: value.nameLanguage, birthDate: { calendar: 'AD', value: date } };
  for (const field of ['fatherName', 'motherName'] as const) {
    if (value[field] !== undefined) result[field] = name(value[field], field === 'fatherName' ? 'Father name' : 'Mother name');
  }
  return result;
}

/**
 * True when someone born on `birthDate` has reached `minYears` on `todayNepal` (both YYYY-MM-DD, NPT).
 * A person turns N on the same month/day N years later; a 29 February birthday is reached on 1 March
 * in non-leap years. Lexicographic comparison of ISO dates handles both.
 */
export function meetsMinimumAge(birthDate: string, todayNepal: string, minYears: number): boolean {
  const cutoff = `${String(Number(todayNepal.slice(0, 4)) - minYears).padStart(4, '0')}${todayNepal.slice(4)}`;
  return birthDate <= cutoff;
}

/** Normalize JSONB's arbitrary key order; incomplete legacy objects stay incomplete. */
export function readPersonalProfile(value: unknown): CompletePersonalProfileDto | undefined {
  try { return validatePersonalProfile(value, new Date(), undefined, { allowPersistedBs: true }); } catch { return undefined; }
}

function name(value: unknown, label: string): string {
  const normalized = textField(value, label, 200);
  if (/[\u0000-\u001f\u007f]/.test(normalized)) throw new BadRequestException(`${label} contains invalid characters`);
  return normalized;
}
