import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Role } from '@kashyap/contracts';
import { DatabaseService } from '../../database/database.service';
import { AuditOutboxRepository } from '../../database/repositories/audit-outbox.repository';
import { allowedFields, textField } from '../../common/validation/request-fields';
import type { AuthenticatedUser } from '../auth';
import {
  BREAK_GLASS_REASON_CODES, BREAK_GLASS_REPORT_RADIUS, BreakGlassReasonCode, BreakGlassStatus,
  accessExpiry, assertDifferentPerson, canTransition, clampLimit, effectiveStatus, mayRead, mayViewReason,
} from './chat-break-glass-state';

/**
 * MSG-08 break-glass: an admin reads chat content only through a dual-approved, time-boxed, scope-limited request.
 * Audit rows carry ids, reason codes and counts only, never message text or the reason text.
 * Participants are not notified (open question). Deleted messages are never returned.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATUSES: BreakGlassStatus[] = ['requested', 'approved', 'denied', 'expired', 'closed'];
type Client = { query: DatabaseService['query'] };

interface Row {
  id: string; conversation_id: string; requested_by: string; reason_code: BreakGlassReasonCode; reason: string;
  message_report_id: string | null; status: BreakGlassStatus; from_sequence: string; to_sequence: string;
  approved_by: string | null; approved_at: Date | null; denied_by: string | null; denied_at: Date | null;
  closed_by: string | null; closed_at: Date | null; expires_at: Date | null; created_at: Date;
}

const actorRole = (u: AuthenticatedUser) => (u.roles.includes(Role.SUPER_ADMIN) ? Role.SUPER_ADMIN : Role.CENTRAL_ADMIN);

@Injectable()
export class ChatBreakGlassService {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditOutboxRepository) {}

  async create(actor: AuthenticatedUser, body: unknown) {
    allowedFields(body, ['conversationId', 'reasonCode', 'reason', 'messageReportId']);
    const b = body as Record<string, unknown>;
    if (typeof b.conversationId !== 'string' || !UUID.test(b.conversationId)) throw new BadRequestException('conversationId is required');
    if (!BREAK_GLASS_REASON_CODES.includes(b.reasonCode as BreakGlassReasonCode)) throw new BadRequestException('reasonCode is not valid');
    const reason = textField(b.reason, 'reason', 1000, 10);
    const reportId = b.messageReportId === undefined || b.messageReportId === null ? null : b.messageReportId;
    if (reportId !== null && (typeof reportId !== 'string' || !UUID.test(reportId))) throw new BadRequestException('messageReportId is not valid');
    const conversationId = b.conversationId;
    return this.db.transaction(async (client) => {
      if (!(await client.query('SELECT 1 FROM chat_conversations WHERE id=$1', [conversationId])).rows[0]) throw new NotFoundException('Conversation not found');
      await this.assertNotParticipant(client, conversationId, actor.id);
      let scope: { from: string; to: string } | undefined;
      if (reportId !== null) {
        const report = (await client.query<{ sequence: string }>(
          `SELECT m.sequence::text AS sequence FROM chat_message_reports r JOIN chat_messages m ON m.id=r.message_id
            WHERE r.id=$1 AND m.conversation_id=$2`, [reportId, conversationId])).rows[0];
        if (!report) throw new BadRequestException('messageReportId does not belong to this conversation');
        scope = (await client.query<{ from: string; to: string }>(
          `SELECT (SELECT min(s) FROM (SELECT sequence AS s FROM chat_messages WHERE conversation_id=$1 AND sequence<=$2 ORDER BY sequence DESC LIMIT $3) a)::text AS "from",
                  (SELECT max(s) FROM (SELECT sequence AS s FROM chat_messages WHERE conversation_id=$1 AND sequence>=$2 ORDER BY sequence ASC LIMIT $3) b)::text AS "to"`,
          [conversationId, report.sequence, BREAK_GLASS_REPORT_RADIUS + 1])).rows[0];
      } else {
        scope = (await client.query<{ from: string; to: string }>(
          `SELECT min(s)::text AS "from", max(s)::text AS "to" FROM (SELECT sequence AS s FROM chat_messages WHERE conversation_id=$1 ORDER BY sequence DESC LIMIT 200) a`,
          [conversationId])).rows[0];
      }
      if (!scope || scope.from === null || scope.to === null) throw new ConflictException({ code: 'BREAK_GLASS_NO_MESSAGES', message: 'This conversation has no messages in scope' });
      const row = (await client.query<Row>(
        `INSERT INTO chat_break_glass_requests (conversation_id, requested_by, reason_code, reason, message_report_id, from_sequence, to_sequence)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [conversationId, actor.id, b.reasonCode, reason, reportId, scope.from, scope.to])).rows[0];
      await this.auditEvent(client, 'CHAT_BREAK_GLASS_REQUESTED', actor, row, { reasonCode: row.reason_code, hasReport: reportId !== null });
      return this.toDto(row);
    });
  }

  async list(status?: string) {
    if (status !== undefined && !STATUSES.includes(status as BreakGlassStatus)) throw new BadRequestException('Unknown status');
    const rows = (await this.db.query<Row>(
      `SELECT * FROM chat_break_glass_requests ORDER BY created_at DESC, id LIMIT 200`)).rows;
    const now = new Date();
    const items = rows.map((r) => this.toDto(r, now)).filter((d) => status === undefined || d.status === status);
    return { items };
  }

  /** Detail including the reason text. Not audited and never logged; the audit rule (ids only) is unchanged. */
  async detail(actor: AuthenticatedUser, id: string) {
    if (!UUID.test(id)) throw new NotFoundException('Request not found');
    const req = (await this.db.query<Row>('SELECT * FROM chat_break_glass_requests WHERE id=$1', [id])).rows[0];
    if (!req) throw new NotFoundException('Request not found');
    if (!mayViewReason(actor.id, actor.roles.includes(Role.SUPER_ADMIN), req.requested_by)) {
      throw new ForbiddenException({ code: 'BREAK_GLASS_REASON_RESTRICTED', message: 'Only a Super Admin or the requester can view this request' });
    }
    await this.assertNotParticipant(this.db, req.conversation_id, actor.id);
    return { ...this.toDto(req), reason: req.reason };
  }

  async approve(actor: AuthenticatedUser, id: string) { return this.decide(actor, id, 'approve'); }
  async deny(actor: AuthenticatedUser, id: string) { return this.decide(actor, id, 'deny'); }

  private async decide(actor: AuthenticatedUser, id: string, action: 'approve' | 'deny') {
    return this.db.transaction(async (client) => {
      const req = await this.lock(client, id);
      assertDifferentPerson(req.requested_by, actor.id);
      const status = effectiveStatus(this.state(req), new Date());
      if (!canTransition(status, action)) throw new ConflictException({ code: 'BREAK_GLASS_STATE', message: 'This request is not awaiting a decision' });
      await this.assertNotParticipant(client, req.conversation_id, actor.id);
      const row = (await (action === 'approve'
        ? client.query<Row>(
          `UPDATE chat_break_glass_requests SET status='approved', approved_by=$2, approved_at=$3, expires_at=$4, updated_at=now()
            WHERE id=$1 RETURNING *`, [id, actor.id, new Date(), accessExpiry(new Date())])
        : client.query<Row>(
          `UPDATE chat_break_glass_requests SET status='denied', denied_by=$2, denied_at=now(), updated_at=now()
            WHERE id=$1 RETURNING *`, [id, actor.id]))).rows[0];
      await this.auditEvent(client, action === 'approve' ? 'CHAT_BREAK_GLASS_APPROVED' : 'CHAT_BREAK_GLASS_DENIED', actor, row,
        { requestedBy: row.requested_by, reasonCode: row.reason_code, ...(action === 'approve' ? { expiresAt: row.expires_at } : {}) });
      return this.toDto(row);
    });
  }

  async readMessages(actor: AuthenticatedUser, id: string, afterRaw?: string, limitRaw?: string) {
    if (afterRaw !== undefined && !/^\d{1,15}$/.test(afterRaw)) throw new BadRequestException('afterSequence is not valid');
    if (limitRaw !== undefined && !/^\d{1,4}$/.test(limitRaw)) throw new BadRequestException('limit is not valid');
    const after = afterRaw === undefined ? 0 : Number(afterRaw);
    const limit = clampLimit(limitRaw === undefined ? undefined : Number(limitRaw));
    return this.db.transaction(async (client) => {
      const req = await this.lock(client, id);
      if (!mayRead(actor.id, { requestedBy: req.requested_by, approvedBy: req.approved_by })) {
        throw new ForbiddenException({ code: 'BREAK_GLASS_NOT_PARTY', message: 'Only the requester or the approver may read under this request' });
      }
      const status = effectiveStatus(this.state(req), new Date());
      if (!canTransition(status, 'read')) {
        if (status === 'expired' && req.status === 'approved') {
          await client.query(`UPDATE chat_break_glass_requests SET status='expired', updated_at=now() WHERE id=$1 AND status='approved'`, [id]);
          await this.auditEvent(client, 'CHAT_BREAK_GLASS_EXPIRED', actor, req, {});
        }
        throw new ForbiddenException({ code: 'BREAK_GLASS_NOT_ACTIVE', message: 'This request does not currently grant access' });
      }
      const rows = (await client.query<{ id: string; sender_id: string; sequence: string; content: string; created_at: Date }>(
        `SELECT m.id, m.sender_id, m.sequence::text AS sequence, m.message_text AS content, m.created_at
           FROM chat_messages m
          WHERE m.conversation_id=$1 AND m.sequence BETWEEN $2 AND $3 AND m.sequence>$4 AND m.deleted_at IS NULL
          ORDER BY m.sequence ASC LIMIT $5`,
        [req.conversation_id, req.from_sequence, req.to_sequence, after, limit])).rows;
      await this.auditEvent(client, 'CHAT_BREAK_GLASS_READ', actor, req, { count: rows.length });
      return {
        requestId: id, conversationId: req.conversation_id, expiresAt: req.expires_at,
        items: rows.map((m) => ({ id: m.id, senderUserId: m.sender_id, sequence: Number(m.sequence), content: m.content, createdAt: m.created_at })),
        nextAfterSequence: rows.length === limit ? Number(rows[rows.length - 1].sequence) : null,
      };
    });
  }

  async close(actor: AuthenticatedUser, id: string) {
    return this.db.transaction(async (client) => {
      const req = await this.lock(client, id);
      if (!mayRead(actor.id, { requestedBy: req.requested_by, approvedBy: req.approved_by })) {
        throw new ForbiddenException({ code: 'BREAK_GLASS_NOT_PARTY', message: 'Only the requester or the approver may close this request' });
      }
      if (!canTransition(effectiveStatus(this.state(req), new Date()), 'close')) {
        throw new ConflictException({ code: 'BREAK_GLASS_STATE', message: 'This request is not open for access' });
      }
      const row = (await client.query<Row>(
        `UPDATE chat_break_glass_requests SET status='closed', closed_by=$2, closed_at=now(), updated_at=now() WHERE id=$1 RETURNING *`,
        [id, actor.id])).rows[0];
      await this.auditEvent(client, 'CHAT_BREAK_GLASS_CLOSED', actor, row, {});
      return this.toDto(row);
    });
  }

  private async lock(client: Client, id: string): Promise<Row> {
    if (!UUID.test(id)) throw new NotFoundException('Request not found');
    const row = (await client.query<Row>('SELECT * FROM chat_break_glass_requests WHERE id=$1 FOR UPDATE', [id])).rows[0];
    if (!row) throw new NotFoundException('Request not found');
    return row;
  }

  /** An admin who is a member of the conversation may not request or decide access to it. */
  private async assertNotParticipant(client: Client, conversationId: string, userId: string): Promise<void> {
    const p = (await client.query('SELECT 1 FROM chat_participants WHERE conversation_id=$1 AND user_id=$2', [conversationId, userId])).rows[0];
    if (p) throw new ForbiddenException({ code: 'BREAK_GLASS_CONFLICT_OF_INTEREST', message: 'A member of this conversation cannot request or decide access to it' });
  }

  private state(r: Row) { return { status: r.status, createdAt: r.created_at, expiresAt: r.expires_at }; }

  private async auditEvent(client: Client, action: string, actor: AuthenticatedUser, r: Row, extra: Record<string, unknown>) {
    await this.audit.recordAuditIntent({
      action, entityType: 'CHAT_BREAK_GLASS_REQUEST', entityId: r.id, actorId: actor.id, actorRole: actorRole(actor),
      oldValue: {}, newValue: { requestId: r.id, conversationId: r.conversation_id, ...extra },
    }, client as never);
  }

  /** Never includes the reason text or any message content. */
  private toDto(r: Row, now: Date = new Date()) {
    return {
      id: r.id, conversationId: r.conversation_id, requestedBy: r.requested_by, reasonCode: r.reason_code,
      messageReportId: r.message_report_id, status: effectiveStatus(this.state(r), now),
      fromSequence: Number(r.from_sequence), toSequence: Number(r.to_sequence),
      approvedBy: r.approved_by, approvedAt: r.approved_at, deniedBy: r.denied_by, closedBy: r.closed_by,
      expiresAt: r.expires_at, createdAt: r.created_at,
    };
  }
}
