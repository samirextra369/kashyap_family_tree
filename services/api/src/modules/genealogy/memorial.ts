import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { assertLifeDates, isoDay } from './life-dates';

/**
 * LIFE-03: memorial payload rules. The death Tithi is kept exactly as the member typed it, with its
 * source. Nothing here computes, converts or infers a Tithi, a BS date or an AD date.
 */
export const TITHI_SOURCES = ['FAMILY_KNOWLEDGE', 'DOCUMENT', 'PRIEST_RECORD', 'OTHER'] as const;
export type TithiSource = (typeof TITHI_SOURCES)[number];

export interface MemorialNewPerson {
  primaryNameNepali?: string;
  primaryNameEnglish?: string;
  gender?: string;
  branchId: string;
  generation?: number;
}

export interface MemorialPayload {
  deathDateAd?: string;
  birthDateAd?: string;
  deathTithi?: { text: string; source: TithiSource; note?: string };
  biography?: string;
  newPerson?: MemorialNewPerson;
  /** The submitter searched the tree and confirms this is not a duplicate of a listed candidate. */
  confirmNotDuplicate?: boolean;
}

const ALLOWED_KEYS = new Set(['deathDateAd', 'birthDateAd', 'deathTithi', 'biography', 'newPerson', 'confirmNotDuplicate']);
const GENDERS = new Set(['MALE', 'FEMALE', 'OTHER', 'UNKNOWN']);
const fail = (errorCode: string, message: string): never => {
  throw new BadRequestException({ errorCode, message });
};

function strictDay(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const day = typeof value === 'string' ? isoDay(value) : null;
  if (!day || Number.isNaN(Date.parse(`${day}T00:00:00Z`)) || new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) !== day) {
    return fail('MEMORIAL_INVALID_DATE', `${field} must be a real calendar date as YYYY-MM-DD`);
  }
  return day;
}

function optionalText(value: unknown, field: string, max: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') return fail('MEMORIAL_INVALID_FIELD', `${field} must be text`);
  const text = value.trim();
  if (!text) return undefined;
  if (text.length > max) return fail('MEMORIAL_INVALID_FIELD', `${field} must be at most ${max} characters`);
  return text;
}

/** Validates and normalises a MEMORIAL change-request payload. `today` is injectable for tests. */
export function validateMemorialPayload(raw: unknown, hasTargetPerson: boolean, today?: string): MemorialPayload {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail('MEMORIAL_INVALID_PAYLOAD', 'A memorial request needs a payload');
  const input = raw as Record<string, unknown>;
  for (const key of Object.keys(input)) {
    if (!ALLOWED_KEYS.has(key)) return fail('MEMORIAL_UNKNOWN_FIELD', `Field "${key}" is not accepted for a memorial request`);
  }
  const out: MemorialPayload = {};
  out.deathDateAd = strictDay(input.deathDateAd, 'deathDateAd');
  out.birthDateAd = strictDay(input.birthDateAd, 'birthDateAd');
  assertLifeDates(out.birthDateAd, out.deathDateAd, today);

  if (input.deathTithi !== undefined && input.deathTithi !== null) {
    const t = input.deathTithi as Record<string, unknown>;
    if (typeof t !== 'object' || Array.isArray(t)) return fail('MEMORIAL_INVALID_TITHI', 'deathTithi must be an object');
    for (const key of Object.keys(t)) {
      if (!['text', 'source', 'note'].includes(key)) return fail('MEMORIAL_UNKNOWN_FIELD', `deathTithi.${key} is not accepted`);
    }
    const text = optionalText(t.text, 'deathTithi.text', 100);
    if (!text) return fail('MEMORIAL_INVALID_TITHI', 'deathTithi.text is required, up to 100 characters, exactly as entered');
    if (typeof t.source !== 'string' || !(TITHI_SOURCES as readonly string[]).includes(t.source)) {
      return fail('MEMORIAL_INVALID_TITHI', 'deathTithi.source must say who or what the Tithi came from');
    }
    out.deathTithi = { text: text as string, source: t.source as TithiSource, note: optionalText(t.note, 'deathTithi.note', 500) };
  }
  out.biography = optionalText(input.biography, 'biography', 4000);

  if (hasTargetPerson) {
    if (input.newPerson !== undefined) return fail('MEMORIAL_INVALID_PAYLOAD', 'newPerson cannot be combined with an existing person');
  } else {
    const np = input.newPerson as Record<string, unknown> | undefined;
    if (!np || typeof np !== 'object' || Array.isArray(np)) {
      return fail('MEMORIAL_PERSON_REQUIRED', 'Choose an existing person from the tree search, or describe a new person');
    }
    for (const key of Object.keys(np)) {
      if (!['primaryNameNepali', 'primaryNameEnglish', 'gender', 'branchId', 'generation'].includes(key)) {
        return fail('MEMORIAL_UNKNOWN_FIELD', `newPerson.${key} is not accepted`);
      }
    }
    const ne = optionalText(np.primaryNameNepali, 'newPerson.primaryNameNepali', 200);
    const en = optionalText(np.primaryNameEnglish, 'newPerson.primaryNameEnglish', 200);
    if (!ne && !en) return fail('MEMORIAL_PERSON_REQUIRED', 'A new person needs a name');
    if (typeof np.branchId !== 'string' || !/^[0-9a-f-]{36}$/i.test(np.branchId)) return fail('MEMORIAL_PERSON_REQUIRED', 'A new person needs a branch');
    if (np.gender !== undefined && (typeof np.gender !== 'string' || !GENDERS.has(np.gender))) return fail('MEMORIAL_INVALID_FIELD', 'newPerson.gender is not valid');
    const generation = np.generation;
    if (generation !== undefined && (!Number.isInteger(generation) || (generation as number) < 1 || (generation as number) > 60)) {
      return fail('MEMORIAL_INVALID_FIELD', 'newPerson.generation is not valid');
    }
    out.newPerson = { primaryNameNepali: ne, primaryNameEnglish: en, gender: np.gender as string | undefined, branchId: np.branchId, generation: generation as number | undefined };
    if (input.confirmNotDuplicate !== undefined && typeof input.confirmNotDuplicate !== 'boolean') return fail('MEMORIAL_INVALID_FIELD', 'confirmNotDuplicate must be true or false');
    if (input.confirmNotDuplicate === true) out.confirmNotDuplicate = true;
  }
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined)) as MemorialPayload;
}

/** A Person that can take a memorial: exists, not archived, not redacted, no memorial yet. */
export interface MemorialPersonRow {
  birth_date_ad?: unknown;
  death_date_ad?: unknown;
  privacy_redacted_at?: unknown;
  is_archived?: boolean;
}

export async function assertPersonCanTakeMemorial(client: PoolClient, personId: string): Promise<MemorialPersonRow> {
  const res = await client.query<MemorialPersonRow>('SELECT * FROM persons WHERE id = $1', [personId]);
  const person = res.rows[0];
  if (!person) throw new NotFoundException({ errorCode: 'PERSON_NOT_FOUND', message: 'Person not found' });
  if (person.privacy_redacted_at) {
    throw new ConflictException({ errorCode: 'PERSON_PRIVACY_REDACTED', message: 'This person record has been privacy-redacted and cannot receive a memorial' });
  }
  if (person.is_archived) throw new ConflictException({ errorCode: 'PERSON_ARCHIVED', message: 'This person record is archived' });
  const existing = await client.query('SELECT 1 FROM person_memorials WHERE person_id = $1', [personId]);
  if (existing.rows.length > 0) {
    throw new ConflictException({ errorCode: 'MEMORIAL_ALREADY_EXISTS', message: 'A memorial already exists for this person' });
  }
  return person;
}

/** Re-checks dates against what the Person already has (a payload may give only one of the two). */
export function assertMemorialDatesAgainstPerson(payload: MemorialPayload, person: MemorialPersonRow, today?: string): void {
  assertLifeDates(payload.birthDateAd ?? person.birth_date_ad, payload.deathDateAd ?? person.death_date_ad, today);
}

/**
 * Applies an approved memorial inside the reviewer's transaction: marks the Person deceased with the
 * facts the member gave, then creates the memorial record. The Tithi stays unverified.
 */
export async function applyApprovedMemorial(
  client: PoolClient,
  args: { personId: string; changeRequestId: string; payload: MemorialPayload },
): Promise<void> {
  const { personId, changeRequestId, payload } = args;
  await client.query(
    `UPDATE persons
        SET living_status = 'DECEASED',
            death_date_ad = COALESCE($1::date, death_date_ad),
            birth_date_ad = COALESCE($2::date, birth_date_ad),
            version = version + 1,
            updated_at = NOW()
      WHERE id = $3`,
    [payload.deathDateAd ?? null, payload.birthDateAd ?? null, personId],
  );
  await client.query(
    `INSERT INTO person_memorials (person_id, created_from_change_request_id, death_tithi_text, death_tithi_source, death_tithi_note, biography)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [personId, changeRequestId, payload.deathTithi?.text ?? null, payload.deathTithi?.source ?? null, payload.deathTithi?.note ?? null, payload.biography ?? null],
  );
}
