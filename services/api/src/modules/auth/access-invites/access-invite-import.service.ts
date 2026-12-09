import { Inject, Injectable } from '@nestjs/common';
import { DatabaseService } from '../../../database/database.service';
import { AuditOutboxRepository } from '../../../database/repositories/audit-outbox.repository';
import { APP_CONFIG, AppConfig } from '../../../platform/config/app-config';
import { normalizeEmail } from '../email/email-auth.service';
import {
  ACCESS_INVITE_TTL_DAYS,
  destinationDigest,
  maskDestination,
} from './access-invite.policy';

export interface AccessInviteImportSummary {
  created: number;
  refreshed: number;
  skipped: number;
}

@Injectable()
export class AccessInviteImportService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditOutboxRepository,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * Idempotently imports an allowlist of email addresses as system-issued access invites.
   * Returns aggregate counts only — never echoes addresses.
   */
  async importAllowlist(
    entries: string[],
    source = 'AUTH_EMAIL_PILOT_ALLOWLIST',
  ): Promise<AccessInviteImportSummary> {
    const uniqueEmails: string[] = [];
    const seen = new Set<string>();
    for (const raw of entries) {
      if (typeof raw !== 'string' || raw.trim().length === 0) continue;
      const email = normalizeEmail(raw);
      if (!seen.has(email)) {
        seen.add(email);
        uniqueEmails.push(email);
      }
    }

    if (uniqueEmails.length === 0) {
      return { created: 0, refreshed: 0, skipped: 0 };
    }

    const hashKey = this.config.auth.accessInvites.hashKey;
    return this.db.transaction(async tx => {
      let created = 0;
      let refreshed = 0;
      let skipped = 0;

      for (const email of uniqueEmails) {
        const hash = destinationDigest('email', email, hashKey);
        const hint = maskDestination('email', email);

        await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('access-invite-destination:' || $1, 0))", [hash]);

        await tx.query(
          `UPDATE access_invites
              SET status = 'expired'
            WHERE destination_hash = $1
              AND status = 'issued'
              AND expires_at <= CURRENT_TIMESTAMP`,
          [hash],
        );

        const openRes = await tx.query<{ id: string; issuer_kind: 'member' | 'system' }>(
          `SELECT id, issuer_kind
             FROM access_invites
            WHERE destination_hash = $1
              AND status = 'issued'
            FOR UPDATE`,
          [hash],
        );
        const existing = openRes.rows[0];
        if (existing) {
          if (existing.issuer_kind === 'system') {
            await tx.query(
              `UPDATE access_invites
                  SET expires_at = CURRENT_TIMESTAMP + ($2::int * INTERVAL '1 day')
                WHERE id = $1`,
              [existing.id, ACCESS_INVITE_TTL_DAYS],
            );
            refreshed++;
          } else {
            skipped++;
          }
          continue;
        }

        const inserted = await tx.query<{ id: string }>(
          `INSERT INTO access_invites (
             destination_hash, destination_hint, channel,
             issuer_kind, issuer_account_id, issuer_person_id,
             status, expires_at, import_source
           ) VALUES (
             $1, $2, 'email',
             'system', NULL, NULL,
             'issued', CURRENT_TIMESTAMP + ($3::int * INTERVAL '1 day'), $4
           )
           RETURNING id`,
          [hash, hint, ACCESS_INVITE_TTL_DAYS, source],
        );

        await this.audit.recordAuditIntent(
          {
            action: 'ACCESS_INVITE_IMPORTED',
            entityType: 'access_invite',
            entityId: inserted.rows[0].id,
            actorId: null,
            actorRole: 'SYSTEM',
            newValue: { channel: 'email', source },
          },
          tx,
        );
        created++;
      }

      return { created, refreshed, skipped };
    });
  }
}
