import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  forwardRef,
} from '@nestjs/common';
import type { PoolClient } from 'pg';
import { allowedFields, uuid } from '../../../common/validation/request-fields';
import { DatabaseService } from '../../../database/database.service';
import { AuditOutboxRepository } from '../../../database/repositories/audit-outbox.repository';
import { APP_CONFIG, AppConfig } from '../../../platform/config/app-config';
import { MinorPolicyService } from '../../profile';
import { AuthenticatedUser } from '../decorators/current-user.decorator';
import { member } from '../membership.policy';
import {
  ACCESS_INVITE_TTL_DAYS,
  AccessInviteChannel,
  AccessInviteStatus,
  destinationDigest,
  effectiveInviteStatus,
  isInviteAdmin,
  issuerCap,
  maskDestination,
  normalizeInviteDestination,
  nptMonthWindow,
} from './access-invite.policy';
import type {
  AccessInviteListItemDto,
  AccessInviteListResponseDto,
  AccessInviteReceiptDto,
  RevokeAccessInviteResponseDto,
} from './access-invites.dto';

export class InviteQuotaExceededException extends HttpException {
  constructor(readonly retryAfterSeconds: number) {
    super(
      {
        errorCode: 'INVITE_QUOTA_EXCEEDED',
        message: 'Monthly invite quota exceeded',
        retryAfterSeconds,
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}

interface InviteRow {
  id: string;
  channel: AccessInviteChannel;
  destination_hint: string;
  issuer_account_id: string | null;
  status: AccessInviteStatus;
  expires_at: Date;
  created_at: Date;
  used_at: Date | null;
  revoked_at: Date | null;
}

@Injectable()
export class AccessInvitesService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditOutboxRepository,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(forwardRef(() => MinorPolicyService)) private readonly minorPolicy: MinorPolicyService,
  ) {}

  private async withTx<T>(run: (tx: PoolClient) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.db.transaction(async tx => {
          await tx.query("SET LOCAL lock_timeout = '5s'");
          return run(tx);
        });
      } catch (error: unknown) {
        const code = (error as { code?: string } | null)?.code;
        if ((code === '40P01' || code === '40001') && attempt < 1) continue;
        if (code === '40P01' || code === '40001' || code === '55P03') {
          throw new ServiceUnavailableException('Identity operation is busy; retry the same request');
        }
        throw error;
      }
    }
  }

  /** Issues a 30-day gated access invite for an email or Nepali phone number. */
  async issue(actor: AuthenticatedUser, body: unknown): Promise<AccessInviteReceiptDto> {
    allowedFields(body, ['channel', 'destination']);
    const input = body as { channel?: unknown; destination?: unknown };
    const { channel, normalized } = normalizeInviteDestination(input.channel, input.destination);
    const hash = destinationDigest(channel, normalized, this.config.auth.accessInvites.hashKey);
    const hint = maskDestination(channel, normalized);

    member(actor);
    const admin = isInviteAdmin(actor);
    if (!admin && !actor.personId) {
      throw new ForbiddenException('A linked member account is required to issue invites');
    }
    await this.minorPolicy.assertNotMinor(actor.id);

    try {
      return await this.withTx(async tx => {
        const acctRes = await tx.query<{
          person_id: string | null;
          is_active: boolean;
          is_suspended: boolean;
          deleted_at: Date | null;
        }>(
          'SELECT person_id, is_active, is_suspended, deleted_at FROM user_accounts WHERE id = $1 FOR SHARE',
          [actor.id],
        );
        const acct = acctRes.rows[0];
        if (!acct || !acct.is_active || acct.is_suspended || acct.deleted_at) {
          throw new ForbiddenException('Active account required');
        }
        let issuerPersonId: string | null = acct.person_id;
        if (!admin && !issuerPersonId) {
          throw new ForbiddenException('A linked member account is required to issue invites');
        }
        if (issuerPersonId) {
          const personRes = await tx.query<{ id: string }>(
            'SELECT id FROM persons WHERE id = $1 AND is_archived = FALSE FOR SHARE',
            [issuerPersonId],
          );
          if (!personRes.rows[0]) {
            if (!admin) throw new ForbiddenException('A linked member account is required to issue invites');
            issuerPersonId = null;
          }
        }

        // Fixed lock order: quota -> destination.
        const cap = issuerCap(actor);
        if (cap !== null) {
          await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('access-invite-quota:' || $1, 0))", [actor.id]);
        }
        await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('access-invite-destination:' || $1, 0))", [hash]);

        if (cap !== null) {
          const countRes = await tx.query<{ count: number }>(
            `SELECT count(*)::int AS count FROM access_invites
              WHERE issuer_account_id = $1
                AND created_at >= (date_trunc('month', now() AT TIME ZONE 'Asia/Kathmandu') AT TIME ZONE 'Asia/Kathmandu')
                AND created_at < ((date_trunc('month', now() AT TIME ZONE 'Asia/Kathmandu') + interval '1 month') AT TIME ZONE 'Asia/Kathmandu')`,
            [actor.id],
          );
          if ((countRes.rows[0]?.count ?? 0) >= cap) {
            const { nextStart } = nptMonthWindow(new Date());
            const retryAfterSeconds = Math.max(1, Math.ceil((nextStart.getTime() - Date.now()) / 1000));
            throw new InviteQuotaExceededException(retryAfterSeconds);
          }
        }

        await tx.query(
          `UPDATE access_invites
              SET status = 'expired'
            WHERE destination_hash = $1
              AND status = 'issued'
              AND expires_at <= CURRENT_TIMESTAMP`,
          [hash],
        );

        const inserted = await tx.query<InviteRow>(
          `INSERT INTO access_invites (
             destination_hash, destination_hint, channel,
             issuer_kind, issuer_account_id, issuer_person_id,
             status, expires_at
           ) VALUES (
             $1, $2, $3,
             'member', $4, $5,
             'issued', CURRENT_TIMESTAMP + ($6::int * INTERVAL '1 day')
           )
           RETURNING id, channel, destination_hint, issuer_account_id, status, expires_at, created_at, used_at, revoked_at`,
          [hash, hint, channel, actor.id, issuerPersonId, ACCESS_INVITE_TTL_DAYS],
        );
        const row = inserted.rows[0];

        await this.audit.recordAuditIntent(
          {
            action: 'ACCESS_INVITE_ISSUED',
            entityType: 'access_invite',
            entityId: row.id,
            actorId: actor.id,
            newValue: {
              channel,
              expiresAt: new Date(row.expires_at).toISOString(),
              ...(issuerPersonId ? { issuerPersonId } : {}),
            },
          },
          tx,
        );

        return {
          id: row.id,
          channel: row.channel,
          destinationHint: row.destination_hint,
          status: row.status,
          expiresAt: new Date(row.expires_at).toISOString(),
          createdAt: new Date(row.created_at).toISOString(),
        };
      });
    } catch (error: unknown) {
      if ((error as { code?: string } | null)?.code === '23505') {
        throw new ConflictException({
          errorCode: 'INVITE_ALREADY_PENDING',
          message: 'An active invite already exists for this destination',
        });
      }
      throw error;
    }
  }

  /** Lists invites issued by the authenticated account using opaque cursor pagination. */
  async mine(actor: AuthenticatedUser, query: unknown): Promise<AccessInviteListResponseDto> {
    const q = (query ?? {}) as Record<string, unknown>;
    allowedFields(q, ['cursor', 'limit']);

    let limit = 20;
    if (q.limit !== undefined && q.limit !== '') {
      if (typeof q.limit !== 'string' || !/^\d+$/.test(q.limit)) {
        throw new BadRequestException('Limit must be an integer between 1 and 50');
      }
      limit = Number(q.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
        throw new BadRequestException('Limit must be an integer between 1 and 50');
      }
    }

    let cursorCreatedAt: Date | null = null;
    let cursorId: string | null = null;
    if (q.cursor !== undefined && q.cursor !== '') {
      if (typeof q.cursor !== 'string') {
        throw new BadRequestException('Invalid cursor');
      }
      let decoded: string;
      try {
        decoded = Buffer.from(q.cursor, 'base64url').toString('utf8');
      } catch {
        throw new BadRequestException('Invalid cursor');
      }
      const parts = decoded.split('|');
      if (parts.length !== 2) {
        throw new BadRequestException('Invalid cursor');
      }
      const parsedDate = new Date(parts[0]);
      if (Number.isNaN(parsedDate.getTime())) {
        throw new BadRequestException('Invalid cursor');
      }
      cursorCreatedAt = parsedDate;
      cursorId = uuid(parts[1], 'cursor');
    }

    const res = await this.db.query<InviteRow>(
      `SELECT id, channel, destination_hint, issuer_account_id, status, expires_at, created_at, used_at, revoked_at
         FROM access_invites
        WHERE issuer_account_id = $1
          AND ($2::timestamptz IS NULL OR (created_at, id) < ($2::timestamptz, $3::uuid))
        ORDER BY created_at DESC, id DESC
        LIMIT $4`,
      [actor.id, cursorCreatedAt, cursorId, limit + 1],
    );

    const hasMore = res.rows.length > limit;
    const rows = hasMore ? res.rows.slice(0, limit) : res.rows;
    const items: AccessInviteListItemDto[] = rows.map(row => ({
      id: row.id,
      channel: row.channel,
      destinationHint: row.destination_hint,
      status: effectiveInviteStatus(row.status, row.expires_at),
      expiresAt: new Date(row.expires_at).toISOString(),
      createdAt: new Date(row.created_at).toISOString(),
      usedAt: row.used_at ? new Date(row.used_at).toISOString() : null,
      revokedAt: row.revoked_at ? new Date(row.revoked_at).toISOString() : null,
    }));

    const last = rows[rows.length - 1];
    const nextCursor =
      hasMore && last
        ? Buffer.from(`${new Date(last.created_at).toISOString()}|${last.id}`, 'utf8').toString('base64url')
        : null;

    return { items, nextCursor };
  }

  /** Revokes an open invite owned by the actor (or any invite for admins); foreign invites return 404. */
  async revoke(actor: AuthenticatedUser, inviteId: string): Promise<RevokeAccessInviteResponseDto> {
    const id = uuid(inviteId, 'invite');
    const admin = isInviteAdmin(actor);

    return this.withTx(async tx => {
      const res = await tx.query<InviteRow>(
        `SELECT id, channel, destination_hint, issuer_account_id, status, expires_at, created_at, used_at, revoked_at
           FROM access_invites
          WHERE id = $1
          FOR UPDATE`,
        [id],
      );
      const row = res.rows[0];
      if (!row || (!admin && row.issuer_account_id !== actor.id)) {
        throw new NotFoundException({ errorCode: 'INVITE_NOT_FOUND', message: 'Invite not found' });
      }

      if (row.status === 'used') {
        throw new ConflictException({ errorCode: 'INVITE_ALREADY_USED', message: 'Invite has already been used' });
      }
      if (row.status === 'revoked') {
        return {
          id: row.id,
          status: 'revoked',
          revokedAt: new Date(row.revoked_at!).toISOString(),
        };
      }
      if (effectiveInviteStatus(row.status, row.expires_at) === 'expired') {
        throw new ConflictException({ errorCode: 'INVITE_EXPIRED', message: 'Invite has already expired' });
      }

      const upd = await tx.query<{ revoked_at: Date }>(
        `UPDATE access_invites
            SET status = 'revoked', revoked_at = CURRENT_TIMESTAMP, revoked_by = $2
          WHERE id = $1
          RETURNING revoked_at`,
        [row.id, actor.id],
      );

      await this.audit.recordAuditIntent(
        {
          action: 'ACCESS_INVITE_REVOKED',
          entityType: 'access_invite',
          entityId: row.id,
          actorId: actor.id,
          newValue: { channel: row.channel, previousStatus: row.status },
        },
        tx,
      );

      return {
        id: row.id,
        status: 'revoked',
        revokedAt: new Date(upd.rows[0].revoked_at).toISOString(),
      };
    });
  }

  /**
   * Returns true if the normalized destination belongs to an active existing account
   * or has a live (unrevoked, unexpired, unused) invite.
   */
  async destinationAllowed(channel: AccessInviteChannel, normalized: string): Promise<boolean> {
    const hash = destinationDigest(channel, normalized, this.config.auth.accessInvites.hashKey);
    const sql =
      channel === 'email'
        ? `SELECT (
             EXISTS (
               SELECT 1
                 FROM account_email_identities e
                 JOIN user_accounts u ON u.id = e.user_id
                WHERE e.email = $1
                  AND u.is_active = TRUE
                  AND u.is_suspended = FALSE
                  AND u.deleted_at IS NULL
             )
             OR EXISTS (
               SELECT 1
                 FROM access_invites i
                WHERE i.destination_hash = $2
                  AND i.channel = 'email'
                  AND i.status = 'issued'
                  AND i.expires_at > CURRENT_TIMESTAMP
             )
           ) AS allowed`
        : `SELECT (
             EXISTS (
               SELECT 1
                 FROM user_accounts u
                WHERE u.phone_number = $1
                  AND u.is_phone_verified = TRUE
                  AND u.is_active = TRUE
                  AND u.is_suspended = FALSE
                  AND u.deleted_at IS NULL
             )
             OR EXISTS (
               SELECT 1
                 FROM access_invites i
                WHERE i.destination_hash = $2
                  AND i.channel = 'sms'
                  AND i.status = 'issued'
                  AND i.expires_at > CURRENT_TIMESTAMP
             )
           ) AS allowed`;
    const res = await this.db.query<{ allowed: boolean }>(sql, [normalized, hash]);
    return Boolean(res.rows[0]?.allowed);
  }

  /**
   * Atomically consumes a live invite inside the new-account creation transaction.
   * Returns null when no live invite exists (e.g., revoked or expired in flight).
   */
  async consume(
    tx: PoolClient,
    channel: AccessInviteChannel,
    normalized: string,
    accountId: string,
  ): Promise<{ id: string; issuerPersonId: string | null } | null> {
    const hash = destinationDigest(channel, normalized, this.config.auth.accessInvites.hashKey);
    const res = await tx.query<{ id: string; issuer_person_id: string | null }>(
      `UPDATE access_invites
          SET status = 'used', used_by = $2, used_at = CURRENT_TIMESTAMP
        WHERE destination_hash = $1
          AND channel = $3
          AND status = 'issued'
          AND expires_at > CURRENT_TIMESTAMP
        RETURNING id, issuer_person_id`,
      [hash, accountId, channel],
    );
    const row = res.rows[0];
    if (!row) return null;

    await this.audit.recordAuditIntent(
      {
        action: 'ACCESS_INVITE_USED',
        entityType: 'access_invite',
        entityId: row.id,
        actorId: accountId,
        newValue: { accountId, channel },
      },
      tx,
    );

    return { id: row.id, issuerPersonId: row.issuer_person_id };
  }
}
