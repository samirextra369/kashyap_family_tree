import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { Role } from '@kashyap/contracts';
import { DatabaseService } from '../../database/database.service';
import { PersonRepository } from '../../database/repositories/person.repository';
import { AuditOutboxRepository } from '../../database/repositories/audit-outbox.repository';
import { minorVisibilityLocked } from '../profile';
import { isoDay } from './life-dates';
import { GuardianRefusal, guardianEligibility, guardianEndReason, widenedVisibilityFields } from './guardian-rules';
import type { ActorContext } from './genealogy.service';

export interface GuardianDto { id: string; minorPersonId: string; guardianAccountId: string; status: 'active' | 'ended'; endedReason: string | null; createdAt: string; endedAt: string | null }

/** Fields a guardian may change on the minor's Person. Dates, branch, claim and life status are never in this list. */
export interface ManagedPersonUpdate {
  version: number;
  names?: Array<{ language: string; firstName: string; middleName?: string; lastName: string; fullName: string; isPrimary?: boolean }>;
  birthPlace?: string; currentAddress?: string; occupation?: string; education?: string; biography?: string;
  phoneVisibility?: string; addressVisibility?: string; dobVisibility?: string; profileVisibility?: string;
}

const REFUSAL_STATUS: Record<GuardianRefusal, number> = {
  GUARDIAN_ACCOUNT_INACTIVE: 403, NOT_VERIFIED_PARENT: 403, GUARDIAN_NOT_ADULT: 403,
  MINOR_AGE_UNKNOWN: 409, PERSON_NOT_UNDER_16: 409, MINOR_ALREADY_CLAIMED: 409,
};

interface Row { id: string; minor_person_id: string; guardian_account_id: string; basis_parent_link_id: string | null; status: 'active' | 'ended'; ended_reason: string | null; created_at: Date; ended_at: Date | null }
const toDto = (r: Row): GuardianDto => ({
  id: r.id, minorPersonId: r.minor_person_id, guardianAccountId: r.guardian_account_id, status: r.status,
  endedReason: r.ended_reason, createdAt: r.created_at.toISOString(), endedAt: r.ended_at ? r.ended_at.toISOString() : null,
});
const isAdmin = (a: ActorContext) => a.roles.includes(Role.SUPER_ADMIN) || a.roles.includes(Role.CENTRAL_ADMIN);
const PARENT_EDGE = `parent_id = $1 AND child_id = $2 AND confidence = 'VERIFIED' AND parent_type IN ('BIOLOGICAL','ADOPTIVE')`;

/** PRF-10 (R1): guardian-managed records for under-16 Persons (docs 07 section 3). */
@Injectable()
export class GuardianService {
  constructor(
    private readonly db: DatabaseService,
    private readonly personRepo: PersonRepository,
    private readonly audit: AuditOutboxRepository,
  ) {}

  private async audited(client: PoolClient, actor: ActorContext, action: string, entityId: string, newValue: Record<string, unknown>) {
    // Ids and codes only, never names, dates or contact data.
    await this.audit.recordAuditIntent({
      actorId: actor.id, actorRole: actor.roles[0] ?? null, ipAddress: actor.ipAddress ?? null, userAgent: actor.userAgent ?? null,
      action, entityType: 'person_guardian', entityId, newValue,
    }, client);
  }

  private async endRow(client: PoolClient, row: Row, reason: string, actor: ActorContext): Promise<void> {
    await client.query(
      `UPDATE person_guardians SET status='ended', ended_reason=$2, ended_at=CURRENT_TIMESTAMP, ended_by=$3 WHERE id=$1 AND status='active'`,
      [row.id, reason, actor.id],
    );
    await this.audited(client, actor, 'GUARDIAN_ENDED', row.id, { minorPersonId: row.minor_person_id, guardianAccountId: row.guardian_account_id, reason });
  }

  /** Ends an active row when its basis no longer holds. Returns the reason if it ended (never widens anything). */
  private async lazyEnd(client: PoolClient, row: Row, actor: ActorContext): Promise<string | null> {
    if (row.status !== 'active') return null;
    const acct = await client.query<{ person_id: string | null }>('SELECT person_id FROM user_accounts WHERE id=$1', [row.guardian_account_id]);
    const guardianPerson = acct.rows[0]?.person_id ?? null;
    const edge = guardianPerson ? await client.query(`SELECT 1 FROM parent_links WHERE ${PARENT_EDGE}`, [guardianPerson, row.minor_person_id]) : { rows: [] };
    const dob = await client.query<{ d: string | null }>('SELECT birth_date_ad::text AS d FROM persons WHERE id=$1', [row.minor_person_id]);
    const reason = guardianEndReason({ edgeStillVerified: edge.rows.length > 0, minorBirthDateAd: isoDay(dob.rows[0]?.d ?? null) });
    if (reason) await this.endRow(client, row, reason, actor);
    return reason;
  }

  async addGuardian(minorId: string, actor: ActorContext): Promise<GuardianDto> {
    const outcome = await this.db.transaction(async (client: PoolClient) => {
      const person = (await client.query<{ id: string; birth_date_ad: string | null; claimed_user_id: string | null; is_claimed: boolean; is_archived: boolean }>(
        'SELECT id, birth_date_ad::text, claimed_user_id, is_claimed, is_archived FROM persons WHERE id=$1 FOR UPDATE', [minorId])).rows[0];
      if (!person || person.is_archived) throw new NotFoundException({ errorCode: 'PERSON_NOT_FOUND', message: 'Person not found' });
      const acct = (await client.query<{ person_id: string | null; usable: boolean }>(
        `SELECT u.person_id,
                (u.is_active AND NOT u.is_suspended AND u.deleted_at IS NULL
                 AND (u.is_phone_verified OR EXISTS(SELECT 1 FROM account_email_identities e WHERE e.user_id=u.id AND e.verified_at IS NOT NULL))) AS usable
           FROM user_accounts u WHERE u.id=$1`, [actor.id])).rows[0];
      const guardianPersonId = acct?.person_id ?? null;
      const edge = guardianPersonId ? (await client.query<{ id: string }>(`SELECT id FROM parent_links WHERE ${PARENT_EDGE}`, [guardianPersonId, minorId])).rows[0] : undefined;
      const guardianDob = guardianPersonId ? (await client.query<{ d: string | null }>('SELECT birth_date_ad::text AS d FROM persons WHERE id=$1', [guardianPersonId])).rows[0]?.d ?? null : null;
      const claimedByAccount = person.is_claimed || person.claimed_user_id !== null
        || (await client.query('SELECT 1 FROM user_accounts WHERE person_id=$1', [minorId])).rows.length > 0;
      const refusal = guardianEligibility({
        minorBirthDateAd: isoDay(person.birth_date_ad), minorClaimedByAccount: claimedByAccount, hasVerifiedParentEdge: !!edge,
        guardianBirthDateAd: isoDay(guardianDob), guardianAccountUsable: !!acct?.usable,
      });
      if (refusal) return { refusal } as const;
      const existing = (await client.query<Row>(`SELECT * FROM person_guardians WHERE minor_person_id=$1 AND guardian_account_id=$2 AND status='active'`, [minorId, actor.id])).rows[0];
      if (existing) return { row: existing } as const; // idempotent
      const ins = await client.query<Row>(
        `INSERT INTO person_guardians(minor_person_id, guardian_account_id, basis_parent_link_id, created_by) VALUES($1,$2,$3,$2) RETURNING *`,
        [minorId, actor.id, edge!.id]);
      await this.audited(client, actor, 'GUARDIAN_ADDED', ins.rows[0].id, { minorPersonId: minorId, guardianAccountId: actor.id });
      return { row: ins.rows[0] } as const;
    });
    if ('refusal' in outcome) {
      const r = outcome.refusal;
      const body = { errorCode: r, message: 'You cannot become a guardian of this Person' };
      throw REFUSAL_STATUS[r] === 403 ? new ForbiddenException(body) : new ConflictException(body);
    }
    return toDto(outcome.row);
  }

  async listGuardians(minorId: string, actor: ActorContext): Promise<GuardianDto[]> {
    const out = await this.db.transaction(async (client: PoolClient) => {
      const rows = (await client.query<Row>('SELECT * FROM person_guardians WHERE minor_person_id=$1 ORDER BY created_at, id', [minorId])).rows;
      const admin = isAdmin(actor);
      if (!admin && !rows.some((r) => r.guardian_account_id === actor.id && r.status === 'active')) {
        throw new ForbiddenException({ errorCode: 'GUARDIAN_ONLY', message: 'Only a guardian or an administrator can list guardians' });
      }
      const result: Row[] = [];
      for (const r of rows) {
        const reason = await this.lazyEnd(client, r, actor);
        result.push(reason ? { ...r, status: 'ended', ended_reason: reason, ended_at: new Date() } : r);
      }
      return result;
    });
    if (!isAdmin(actor) && !out.some((r) => r.guardian_account_id === actor.id && r.status === 'active')) {
      throw new ForbiddenException({ errorCode: 'GUARDIAN_ONLY', message: 'Only a guardian or an administrator can list guardians' });
    }
    return out.map(toDto);
  }

  async endGuardian(minorId: string, guardianId: string, actor: ActorContext): Promise<GuardianDto> {
    return this.db.transaction(async (client: PoolClient) => {
      const row = (await client.query<Row>('SELECT * FROM person_guardians WHERE id=$1 AND minor_person_id=$2 FOR UPDATE', [guardianId, minorId])).rows[0];
      if (!row) throw new NotFoundException({ errorCode: 'GUARDIAN_NOT_FOUND', message: 'Guardian not found' });
      const admin = isAdmin(actor);
      if (!admin && row.guardian_account_id !== actor.id) throw new ForbiddenException({ errorCode: 'GUARDIAN_ONLY', message: 'Only the guardian or an administrator can end this' });
      if (row.status === 'ended') return toDto(row); // idempotent
      await this.endRow(client, row, admin && row.guardian_account_id !== actor.id ? 'ENDED_BY_ADMIN' : 'ENDED_BY_GUARDIAN', actor);
      return toDto((await client.query<Row>('SELECT * FROM person_guardians WHERE id=$1', [guardianId])).rows[0]);
    });
  }

  /**
   * A guardian edits the minor's profile fields and visibility. Visibility is capped at the minor defaults
   * (MINOR_MAX_SCOPE); narrowing is allowed, widening is refused with MINOR_VISIBILITY_LOCKED.
   */
  async updateManagedPerson(minorId: string, dto: ManagedPersonUpdate, actor: ActorContext): Promise<{ id: string; version: number }> {
    if (typeof dto.version !== 'number') throw new BadRequestException({ errorCode: 'STALE_UPDATE_DETECTED', message: 'Record version is required' });
    const widened = widenedVisibilityFields(dto);
    if (widened.length) throw minorVisibilityLocked(widened);
    const outcome = await this.db.transaction(async (client: PoolClient) => {
      const row = (await client.query<Row>(`SELECT * FROM person_guardians WHERE minor_person_id=$1 AND guardian_account_id=$2 AND status='active' FOR UPDATE`, [minorId, actor.id])).rows[0];
      if (!row) return { denied: 'GUARDIAN_ONLY' } as const;
      const ended = await this.lazyEnd(client, row, actor);
      if (ended) return { denied: 'GUARDIANSHIP_ENDED', reason: ended } as const;
      const updated = await this.personRepo.updatePerson(minorId, {
        birth_place: dto.birthPlace, current_address: dto.currentAddress, occupation: dto.occupation, education: dto.education, biography: dto.biography,
        phone_visibility: dto.phoneVisibility, address_visibility: dto.addressVisibility, dob_visibility: dto.dobVisibility,
        profile_visibility: dto.profileVisibility,
      } as never, dto.names?.map((n) => ({ language: n.language, first_name: n.firstName, middle_name: n.middleName, last_name: n.lastName, full_name: n.fullName, is_primary: n.isPrimary })) as never, dto.version, client);
      if (!updated) throw new BadRequestException({ errorCode: 'STALE_UPDATE_DETECTED', message: 'The record was changed by someone else' });
      // Field names only, never values.
      await this.audited(client, actor, 'GUARDIAN_UPDATE_PERSON', row.id, {
        minorPersonId: minorId, fields: Object.keys(dto).filter((k) => k !== 'version' && (dto as unknown as Record<string, unknown>)[k] !== undefined),
      });
      return { id: minorId, version: updated.version } as const;
    });
    if ('denied' in outcome) {
      throw new ForbiddenException({ errorCode: outcome.denied, message: outcome.denied === 'GUARDIANSHIP_ENDED' ? 'This guardianship has ended' : 'Only an active guardian can manage this Person' });
    }
    return outcome;
  }
}
