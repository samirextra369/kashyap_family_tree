import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Role } from '@kashyap/contracts';
import { DatabaseService } from '../../database/database.service';
import { AuditOutboxRepository } from '../../database/repositories/audit-outbox.repository';
import type { AuthenticatedUser } from '../auth';

/**
 * R1-5 (doc 19 §3): a living non-member, or their guardian, asks for their Person record to be
 * removed. Two different people decide: a first approver (Super Admin or Central Admin) who
 * identifies the Person, then a different Super Admin who grants. Granting redacts names and
 * facts to the neutral label "Private relative" in one transaction; edges stay.
 *
 * The public submission never reveals whether a matching Person exists.
 */
export const PRIVATE_RELATIVE_LABEL = 'Private relative';
export type RemovalStatus = 'received' | 'first_approved' | 'granted' | 'declined';

const CLOSED_CHANGE_REQUEST = `('APPROVED','REJECTED','WITHDRAWN','REVOKED','EXPIRED','SUPERSEDED')`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface RemovalRow {
  id: string; status: RemovalStatus; requester_relationship: string; requester_name: string;
  requester_contact: string; subject_description: string; person_id: string | null;
  first_approver_id: string | null; first_approved_at: Date | null; decided_by: string | null;
  decided_at: Date | null; decision_reason: string | null; due_at: Date; created_at: Date;
}

function text(value: unknown, field: string, min: number, max: number): string {
  if (typeof value !== 'string') throw new BadRequestException(`${field} is required`);
  const v = value.trim();
  if (v.length < min || v.length > max) throw new BadRequestException(`${field} must be ${min}-${max} characters`);
  return v;
}

function onlyFields(body: unknown, allowed: string[]): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BadRequestException('A JSON object is required');
  const extra = Object.keys(body).filter((k) => !allowed.includes(k));
  if (extra.length) throw new BadRequestException(`Unexpected field(s): ${extra.join(', ')}`);
  return body as Record<string, unknown>;
}

const isSuperAdmin = (u: AuthenticatedUser) => u.roles.includes(Role.SUPER_ADMIN);

@Injectable()
export class PersonRemovalService {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditOutboxRepository) {}

  /** Public, unauthenticated. Always the same neutral answer. */
  async submit(body: unknown): Promise<{ received: true; respondWithinDays: 30 }> {
    const b = onlyFields(body, ['relationship', 'requesterName', 'requesterContact', 'subjectDescription']);
    if (b.relationship !== 'self' && b.relationship !== 'guardian') throw new BadRequestException('relationship must be self or guardian');
    const name = text(b.requesterName, 'requesterName', 2, 120);
    const contact = text(b.requesterContact, 'requesterContact', 5, 254);
    const subject = text(b.subjectDescription, 'subjectDescription', 10, 1000);
    const id = (await this.db.query<{ id: string }>(
      `INSERT INTO person_removal_requests (requester_relationship, requester_name, requester_contact, subject_description)
       VALUES ($1, $2, $3, $4) RETURNING id`, [b.relationship, name, contact, subject])).rows[0].id;
    await this.audit.recordAuditIntent({
      action: 'PERSON_REMOVAL_REQUESTED', entityType: 'PERSON_REMOVAL_REQUEST', entityId: id,
      actorId: null, actorRole: 'PUBLIC', oldValue: {}, newValue: { relationship: b.relationship },
    });
    return { received: true, respondWithinDays: 30 };
  }

  async list(status?: string) {
    const valid: RemovalStatus[] = ['received', 'first_approved', 'granted', 'declined'];
    if (status !== undefined && !valid.includes(status as RemovalStatus)) throw new BadRequestException('Unknown status');
    const rows = (await this.db.query<RemovalRow>(
      `SELECT * FROM person_removal_requests WHERE ($1::text IS NULL OR status = $1)
        ORDER BY due_at, created_at LIMIT 200`, [status ?? null])).rows;
    return { items: rows.map((r) => this.toDto(r)) };
  }

  async firstApprove(actor: AuthenticatedUser, id: string, body: unknown) {
    const b = onlyFields(body, ['personId', 'reason']);
    if (typeof b.personId !== 'string' || !UUID.test(b.personId)) throw new BadRequestException('personId is required');
    const reason = text(b.reason, 'reason', 5, 500);
    return this.db.transaction(async (client) => {
      const req = await this.lock(client, id);
      if (req.status !== 'received') throw new ConflictException({ code: 'REMOVAL_REQUEST_STATE', message: 'This request is not awaiting a first approval' });
      await this.assertRedactable(client, b.personId as string);
      const row = (await client.query<RemovalRow>(
        `UPDATE person_removal_requests SET status = 'first_approved', person_id = $2, first_approver_id = $3,
                first_approved_at = now(), decision_reason = $4, updated_at = now()
          WHERE id = $1 RETURNING *`, [id, b.personId, actor.id, reason])).rows[0];
      await this.audit.recordAuditIntent({
        action: 'PERSON_REMOVAL_FIRST_APPROVED', entityType: 'PERSON_REMOVAL_REQUEST', entityId: id,
        actorId: actor.id, actorRole: isSuperAdmin(actor) ? Role.SUPER_ADMIN : Role.CENTRAL_ADMIN,
        oldValue: { status: 'received' }, newValue: { status: 'first_approved', personId: b.personId },
      }, client);
      return this.toDto(row);
    });
  }

  async grant(actor: AuthenticatedUser, id: string, body: unknown) {
    const b = onlyFields(body, ['reason']);
    const reason = text(b.reason, 'reason', 5, 500);
    if (!isSuperAdmin(actor)) throw new ForbiddenException({ code: 'SUPER_ADMIN_REQUIRED', message: 'Granting a removal needs a Super Admin' });
    return this.db.transaction(async (client) => {
      const req = await this.lock(client, id);
      if (req.status !== 'first_approved' || !req.person_id) throw new ConflictException({ code: 'REMOVAL_REQUEST_STATE', message: 'This request needs a first approval before it can be granted' });
      if (req.first_approver_id === actor.id) throw new ForbiddenException({ code: 'SECOND_APPROVER_REQUIRED', message: 'A different person must grant this request' });
      const personId = req.person_id;
      await this.assertRedactable(client, personId);

      await client.query(`SELECT set_config('app.person_redaction', 'on', true)`);
      await client.query('DELETE FROM person_names WHERE person_id = $1', [personId]);
      await client.query(
        `INSERT INTO person_names (person_id, language, first_name, last_name, full_name, is_primary)
         VALUES ($1, 'en', 'Private', 'relative', $2, true)`, [personId, PRIVATE_RELATIVE_LABEL]);
      await client.query(
        `UPDATE persons SET birth_year_bs = NULL, birth_date_bs = NULL, birth_date_ad = NULL, birth_place = NULL,
                death_year_bs = NULL, death_date_bs = NULL, death_date_ad = NULL, death_place = NULL,
                kuldevata = NULL, mool_ghar = NULL, current_address = NULL,
                occupation = NULL, education = NULL, biography = NULL, avatar_asset_id = NULL,
                privacy_redacted_at = now(), version = version + 1, updated_by = $2, updated_at = now()
          WHERE id = $1`, [personId, actor.id]);
      const open = await client.query(
        `UPDATE genealogy_change_requests SET status = 'REJECTED', review_notes = 'Closed after a privacy removal',
                reviewed_by = $2, reviewed_at = now(), updated_at = now()
          WHERE target_person_id = $1 AND status NOT IN ${CLOSED_CHANGE_REQUEST}`, [personId, actor.id]);
      await client.query(
        `UPDATE genealogy_change_requests SET proposed_changes = '{}'::jsonb, current_snapshot = NULL,
                reason = '[redacted for privacy]', personal_data_redacted_at = now()
          WHERE target_person_id = $1`, [personId]);
      const row = (await client.query<RemovalRow>(
        `UPDATE person_removal_requests SET status = 'granted', decided_by = $2, decided_at = now(),
                decision_reason = $3, updated_at = now() WHERE id = $1 RETURNING *`, [id, actor.id, reason])).rows[0];
      await this.audit.recordAuditIntent({
        action: 'PERSON_PRIVACY_REDACTED', entityType: 'PERSON', entityId: personId,
        actorId: actor.id, actorRole: Role.SUPER_ADMIN, oldValue: {},
        newValue: { removalRequestId: id, openChangeRequestsClosed: open.rowCount ?? 0 },
      }, client);
      return this.toDto(row);
    });
  }

  async decline(actor: AuthenticatedUser, id: string, body: unknown) {
    const b = onlyFields(body, ['reason']);
    const reason = text(b.reason, 'reason', 5, 500);
    return this.db.transaction(async (client) => {
      const req = await this.lock(client, id);
      if (req.status !== 'received' && req.status !== 'first_approved') throw new ConflictException({ code: 'REMOVAL_REQUEST_STATE', message: 'This request is already decided' });
      const row = (await client.query<RemovalRow>(
        `UPDATE person_removal_requests SET status = 'declined', decided_by = $2, decided_at = now(),
                decision_reason = $3, updated_at = now() WHERE id = $1 RETURNING *`, [id, actor.id, reason])).rows[0];
      await this.audit.recordAuditIntent({
        action: 'PERSON_REMOVAL_DECLINED', entityType: 'PERSON_REMOVAL_REQUEST', entityId: id,
        actorId: actor.id, actorRole: isSuperAdmin(actor) ? Role.SUPER_ADMIN : Role.CENTRAL_ADMIN,
        oldValue: { status: req.status }, newValue: { status: 'declined' },
      }, client);
      return this.toDto(row);
    });
  }

  private async lock(client: { query: DatabaseService['query'] }, id: string): Promise<RemovalRow> {
    if (!UUID.test(id)) throw new NotFoundException('Removal request not found');
    const row = (await client.query<RemovalRow>('SELECT * FROM person_removal_requests WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!row) throw new NotFoundException('Removal request not found');
    return row;
  }

  /** Only a living, unclaimed, not-yet-redacted Person with no linked account. */
  private async assertRedactable(client: { query: DatabaseService['query'] }, personId: string): Promise<void> {
    const p = (await client.query<{ is_claimed: boolean; claimed_user_id: string | null; living_status: string; privacy_redacted_at: Date | null; has_account: boolean }>(
      `SELECT p.is_claimed, p.claimed_user_id, p.living_status, p.privacy_redacted_at,
              EXISTS (SELECT 1 FROM user_accounts a WHERE a.person_id = p.id) AS has_account
         FROM persons p WHERE p.id = $1 FOR UPDATE`, [personId])).rows[0];
    if (!p) throw new NotFoundException('Person not found');
    if (p.privacy_redacted_at) throw new ConflictException({ code: 'PERSON_ALREADY_REDACTED', message: 'This record is already redacted' });
    if (p.is_claimed || p.claimed_user_id || p.has_account) throw new ConflictException({ code: 'PERSON_HAS_ACCOUNT', message: 'This person has an account; they can delete it themselves' });
    if (p.living_status === 'DECEASED') throw new ConflictException({ code: 'PERSON_NOT_LIVING', message: 'Records of deceased relatives change through a change request' });
  }

  private toDto(r: RemovalRow) {
    return {
      id: r.id, status: r.status, relationship: r.requester_relationship, requesterName: r.requester_name,
      requesterContact: r.requester_contact, subjectDescription: r.subject_description, personId: r.person_id,
      firstApproverId: r.first_approver_id, firstApprovedAt: r.first_approved_at, decidedBy: r.decided_by,
      decidedAt: r.decided_at, decisionReason: r.decision_reason, dueAt: r.due_at, createdAt: r.created_at,
    };
  }
}
