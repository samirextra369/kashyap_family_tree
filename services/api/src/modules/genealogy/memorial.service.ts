import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { ErrorCode, Role } from '@kashyap/contracts';
import { DatabaseService } from '../../database/database.service';
import { PersonRepository } from '../../database/repositories/person.repository';
import { AuditOutboxRepository } from '../../database/repositories/audit-outbox.repository';
import { GenealogyService } from './genealogy.service';
import type { ViewerContext } from './privacy/privacy-engine.service';
import { isoDay } from './life-dates';

export interface MemorialDto {
  personId: string;
  livingStatus: string;
  deathDateAd: string | null;
  biography: string | null;
  /** Exactly as the member entered it. `verified` is false until a reviewer confirms it. Null when none was given. */
  deathTithi: { text: string; source: string; note: string | null; verified: boolean; verifiedAt: string | null } | null;
  createdAt: string;
}

export interface MemorialReviewer {
  id: string;
  roles: Role[];
  roleAssignments?: { role: Role; branchId?: string | null }[];
}

@Injectable()
export class MemorialService {
  constructor(
    private readonly db: DatabaseService,
    private readonly personRepo: PersonRepository,
    private readonly genealogy: GenealogyService,
    private readonly auditOutboxRepo: AuditOutboxRepository,
  ) {}

  /** Visible to whoever can see the Person (same privacy rule as the person profile). */
  async getMemorial(personId: string, viewer: ViewerContext): Promise<MemorialDto> {
    const person = await this.personRepo.findById(personId);
    if (!person || (person as { privacy_redacted_at?: unknown }).privacy_redacted_at) {
      throw new NotFoundException({ errorCode: ErrorCode.PERSON_NOT_FOUND, message: 'Memorial not found' });
    }
    const visible = await this.db.transaction((client) => this.genealogy.canSeeContactRecord(personId, viewer, client));
    if (!visible) {
      throw new ForbiddenException({ errorCode: ErrorCode.FORBIDDEN, message: 'Access denied: Profile is marked private by owner' });
    }
    const res = await this.db.query('SELECT * FROM person_memorials WHERE person_id = $1', [personId]);
    const m = res.rows[0];
    if (!m) throw new NotFoundException({ errorCode: 'MEMORIAL_NOT_FOUND', message: 'Memorial not found' });
    return {
      personId,
      livingStatus: person.living_status,
      deathDateAd: isoDay(person.death_date_ad),
      biography: m.biography ?? null,
      deathTithi: m.death_tithi_text
        ? {
            text: m.death_tithi_text,
            source: m.death_tithi_source,
            note: m.death_tithi_note ?? null,
            verified: m.death_tithi_verified === true,
            verifiedAt: m.death_tithi_verified_at ? new Date(m.death_tithi_verified_at).toISOString() : null,
          }
        : null,
      createdAt: new Date(m.created_at).toISOString(),
    };
  }

  /** A reviewer other than the submitter marks the entered Tithi verified. Does not change its text. */
  async verifyDeathTithi(personId: string, reviewer: MemorialReviewer): Promise<void> {
    await this.db.transaction(async (client) => {
      const res = await client.query(
        `SELECT m.*, p.branch_id, p.privacy_redacted_at, cr.requester_user_id
           FROM person_memorials m
           JOIN persons p ON p.id = m.person_id
           JOIN genealogy_change_requests cr ON cr.id = m.created_from_change_request_id
          WHERE m.person_id = $1 FOR UPDATE OF m`,
        [personId],
      );
      const m = res.rows[0];
      if (!m || m.privacy_redacted_at) throw new NotFoundException({ errorCode: 'MEMORIAL_NOT_FOUND', message: 'Memorial not found' });

      if (m.requester_user_id === reviewer.id) {
        throw new ForbiddenException({ errorCode: ErrorCode.SELF_ELEVATION_PROHIBITED, message: 'The submitter cannot verify their own Tithi' });
      }
      const isSuper = reviewer.roles.includes(Role.SUPER_ADMIN);
      const hasBranch = (reviewer.roleAssignments || []).some(
        (ra) => (ra.role === Role.BRANCH_ADMIN || ra.role === Role.BRANCH_VERIFIER) && ra.branchId === m.branch_id,
      );
      if (!isSuper && !hasBranch) {
        throw new ForbiddenException({ errorCode: ErrorCode.BRANCH_MISMATCH, message: 'You do not have reviewer authority for this branch' });
      }
      if (!m.death_tithi_text) {
        throw new ConflictException({ errorCode: 'MEMORIAL_NO_TITHI', message: 'No Tithi was entered for this memorial' });
      }
      if (m.death_tithi_verified) return;

      await client.query(
        `UPDATE person_memorials
            SET death_tithi_verified = TRUE, death_tithi_verified_by = $1, death_tithi_verified_at = NOW(), updated_at = NOW()
          WHERE person_id = $2`,
        [reviewer.id, personId],
      );
      await this.auditOutboxRepo.recordAuditIntent(
        {
          action: 'MEMORIAL_TITHI_VERIFIED',
          entityType: 'PERSON_MEMORIAL',
          entityId: m.id,
          actorId: reviewer.id,
          actorRole: reviewer.roles[0] || 'BRANCH_VERIFIER',
          oldValue: { death_tithi_verified: false },
          newValue: { death_tithi_verified: true, personId },
        },
        client,
      );
    });
  }
}
