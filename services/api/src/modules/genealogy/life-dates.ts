import { BadRequestException } from '@nestjs/common';
import { todayInNepal } from '../profile';

/**
 * LIFE-04: a death date may not be before the birth date, and neither may be in the future
 * (Nepal calendar day). Missing historical dates stay missing; nothing is filled in.
 * The database enforces the same rules (migration 103); this gives a clear 400 first.
 */
export function isoDay(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    // node-pg parses DATE as local midnight: read the local calendar fields back.
    const p = (n: number) => String(n).padStart(2, '0');
    return `${value.getFullYear()}-${p(value.getMonth() + 1)}-${p(value.getDate())}`;
  }
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
}

export function assertLifeDates(birthAd: unknown, deathAd: unknown, today: string = todayInNepal()): void {
  const birth = isoDay(birthAd);
  const death = isoDay(deathAd);
  if (birth && birth > today) {
    throw new BadRequestException({ errorCode: 'BIRTH_DATE_IN_FUTURE', message: 'The birth date cannot be in the future' });
  }
  if (death && death > today) {
    throw new BadRequestException({ errorCode: 'DEATH_DATE_IN_FUTURE', message: 'The death date cannot be in the future' });
  }
  if (birth && death && death < birth) {
    throw new BadRequestException({ errorCode: 'DEATH_BEFORE_BIRTH', message: 'The death date cannot be before the birth date' });
  }
}
