import { ForbiddenException, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { GenealogyAudienceSelection } from '@kashyap/contracts';
import { DatabaseService } from '../../database/database.service';
import { runsBackgroundJobs } from '../../platform/runtime/process-role';
import { CalendarAudienceService } from './calendar-audience.service';

export const EVENT_AUDIENCE_STALE_ALERT_THRESHOLD_SECONDS = 15 * 60;

const POLL_INTERVAL_MS = 5000;
const CLAIM_LIMIT = 20;
const SYSTEM_REVISION_ACTION = 'CALENDAR_AUDIENCE_GRAPH_CHANGED';
const SYSTEM_REVISION_REASON = 'graph_changed';
const NEWLY_REACHABLE_ACTION = 'CALENDAR_AUDIENCE_NEWLY_REACHABLE';

interface QueryExecutor {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

interface CalendarEventRow {
  id: string;
  host_user_id: string;
  lifecycle_state: string;
  audience_preview_id: string | null;
  version: number;
  audience_stale_since: Date | null;
  [key: string]: unknown;
}

interface PreviewRow {
  actor_id: string;
  selection: unknown;
  audience_scope: string;
  branch_id: string | null;
}

interface InvitationRow {
  id: string;
  invited_user_id: string | null;
  invited_person_id: string | null;
}

interface ResolvedAudience {
  recipients: Array<{ userId: string; personId: string }>;
  unclaimedPersonIds: string[];
}

function errorCodeForRetry(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const raw = (error as { code?: unknown }).code;
    if (typeof raw === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(raw)) {
      return raw;
    }
  }
  return 'RERESOLVE_FAILED';
}

@Injectable()
export class CalendarAudienceReresolveService implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private busy = false;
  private stopped = false;
  private readonly logger = new Logger(CalendarAudienceReresolveService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly audiences: CalendarAudienceService,
  ) {}

  onModuleInit(): void {
    if (process.env.NODE_ENV !== 'test' && runsBackgroundJobs()) {
      this.timer = setInterval(() => {
        void this.runCycle();
      }, POLL_INTERVAL_MS);
      this.timer.unref();
    }
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  async runCycle(): Promise<void> {
    if (this.busy || this.stopped) return;
    this.busy = true;
    try {
      await this.processPendingReresolutions();
      await this.checkStaleAlerts();
    } catch {
      this.logger.error('Calendar audience re-resolution cycle failed; stale events remain guarded');
    } finally {
      this.busy = false;
    }
  }

  /** Logs EVENT_AUDIENCE_STALE (event id only, no PII) once per stale episode past 15 minutes. */
  async checkStaleAlerts(): Promise<string[]> {
    const alerted = (
      await this.db.query<{ id: string }>(
        `UPDATE calendar_events
         SET audience_stale_alerted_at = clock_timestamp()
         WHERE id IN (
           SELECT id FROM calendar_events
           WHERE audience_stale_since IS NOT NULL
             AND audience_stale_alerted_at IS NULL
             AND audience_stale_since <= clock_timestamp() - make_interval(secs => $1)
           ORDER BY id
           FOR UPDATE SKIP LOCKED
         )
         RETURNING id`,
        [EVENT_AUDIENCE_STALE_ALERT_THRESHOLD_SECONDS],
      )
    ).rows.map((row) => row.id);

    for (const eventId of alerted) {
      this.logger.warn(`EVENT_AUDIENCE_STALE eventId=${eventId}`);
    }
    return alerted;
  }

  async processPendingReresolutions(): Promise<number> {
    const claimed = (
      await this.db.query<{ event_id: string }>(
        `UPDATE calendar_audience_reresolve_jobs
         SET lease_until = clock_timestamp() + INTERVAL '2 minutes'
         WHERE event_id IN (
           SELECT event_id
           FROM calendar_audience_reresolve_jobs
           WHERE (lease_until IS NULL OR lease_until <= clock_timestamp())
             AND next_retry_at <= clock_timestamp()
           ORDER BY enqueued_at, event_id
           LIMIT $1
           FOR UPDATE SKIP LOCKED
         )
         RETURNING event_id`,
        [CLAIM_LIMIT],
      )
    ).rows.map((row) => row.event_id);

    let resolvedCount = 0;
    for (const eventId of claimed) {
      try {
        const done = await this.reresolveEvent(eventId);
        if (done) resolvedCount++;
      } catch (error: unknown) {
        const code = errorCodeForRetry(error);
        this.logger.warn(`Audience re-resolve deferred for eventId=${eventId} code=${code}`);
        await this.db.query(
          `UPDATE calendar_audience_reresolve_jobs
           SET attempts = attempts + 1,
               last_error_code = $2,
               lease_until = NULL,
               next_retry_at = clock_timestamp() + make_interval(secs => LEAST(power(2, LEAST(attempts + 1, 10)), 300))
           WHERE event_id = $1`,
          [eventId, code],
        );
      }
    }
    return resolvedCount;
  }

  private async reresolveEvent(eventId: string): Promise<boolean> {
    return this.db.transaction(async (tx: QueryExecutor) => {
      // Lock the event row FOR UPDATE first to preserve module lock ordering everywhere.
      const event = (
        await tx.query<CalendarEventRow>('SELECT * FROM calendar_events WHERE id = $1 FOR UPDATE', [eventId])
      ).rows[0];
      await tx.query<{ event_id: string }>(
        'SELECT event_id FROM calendar_audience_reresolve_jobs WHERE event_id = $1 FOR UPDATE',
        [eventId],
      );

      if (!event || event.lifecycle_state !== 'ACTIVE' || !event.audience_preview_id) {
        if (event) {
          await tx.query(
            'UPDATE calendar_events SET audience_stale_since = NULL, audience_stale_alerted_at = NULL WHERE id = $1',
            [eventId],
          );
        }
        await tx.query('DELETE FROM calendar_audience_reresolve_jobs WHERE event_id = $1', [eventId]);
        return true;
      }

      const preview = (
        await tx.query<PreviewRow>(
          'SELECT actor_id, selection, audience_scope, branch_id FROM calendar_audience_previews WHERE id = $1',
          [event.audience_preview_id],
        )
      ).rows[0];
      if (!preview) {
        throw new Error('AUDIENCE_PREVIEW_MISSING');
      }

      const selection: GenealogyAudienceSelection = this.audiences.selection(preview.selection);
      let resolved: ResolvedAudience;
      try {
        resolved = await this.audiences.resolve(
          preview.actor_id,
          selection,
          preview.audience_scope,
          preview.branch_id,
          tx,
        );
      } catch (error: unknown) {
        if (error instanceof ForbiddenException) {
          resolved = { recipients: [], unclaimedPersonIds: [] };
        } else {
          throw error;
        }
      }

      const currentInvitations = (
        await tx.query<InvitationRow>(
          `SELECT id, invited_user_id, invited_person_id
           FROM event_invitations
           WHERE event_id = $1 AND revoked_at IS NULL`,
          [eventId],
        )
      ).rows;

      const newUserIds = new Set(resolved.recipients.map((r) => r.userId));
      const newAllPersonIds = new Set([
        ...resolved.recipients.map((r) => r.personId),
        ...resolved.unclaimedPersonIds,
      ]);

      const removedInvitations = currentInvitations.filter((inv) => {
        if (inv.invited_user_id !== null) {
          return !newUserIds.has(inv.invited_user_id);
        }
        return inv.invited_person_id === null || !newAllPersonIds.has(inv.invited_person_id);
      });

      const currentUserIds = new Set(
        currentInvitations
          .map((inv) => inv.invited_user_id)
          .filter((id): id is string => id !== null),
      );
      const currentPersonIds = new Set(
        currentInvitations
          .map((inv) => inv.invited_person_id)
          .filter((id): id is string => id !== null),
      );

      const newlyReachableKeys = new Set<string>();
      for (const recipient of resolved.recipients) {
        if (
          recipient.userId !== event.host_user_id &&
          !currentUserIds.has(recipient.userId) &&
          !currentPersonIds.has(recipient.personId)
        ) {
          newlyReachableKeys.add(`person:${recipient.personId}`);
        }
      }
      for (const personId of resolved.unclaimedPersonIds) {
        if (!currentPersonIds.has(personId)) {
          newlyReachableKeys.add(`person:${personId}`);
        }
      }
      const newlyReachableCount = newlyReachableKeys.size;

      if (removedInvitations.length > 0 || newlyReachableCount > 0) {
        if (removedInvitations.length > 0) {
          const removedInvitationIds = removedInvitations.map((inv) => inv.id);
          await tx.query(
            'UPDATE event_invitations SET revoked_at = NOW(), updated_at = NOW() WHERE id = ANY($1::uuid[])',
            [removedInvitationIds],
          );

          const removedUserIds = (
            await tx.query<{ u_id: string }>(
              `SELECT DISTINCT u_id FROM (
                 SELECT i.invited_user_id AS u_id
                 FROM event_invitations i
                 WHERE i.id = ANY($1::uuid[]) AND i.invited_user_id IS NOT NULL
                 UNION
                 SELECT u.id AS u_id
                 FROM event_invitations i
                 JOIN user_accounts u ON u.person_id = i.invited_person_id
                 WHERE i.id = ANY($1::uuid[]) AND i.invited_person_id IS NOT NULL
               ) removed`,
              [removedInvitationIds],
            )
          ).rows.map((r) => r.u_id);

          if (removedUserIds.length > 0) {
            await tx.query(
              `UPDATE calendar_event_reminders
               SET status = 'SKIPPED'
               WHERE event_id = $1 AND recipient_user_id = ANY($2::uuid[]) AND status = 'PENDING'`,
              [eventId, removedUserIds],
            );
            await tx.query(
              `UPDATE calendar_event_day_reminders
               SET status = 'SKIPPED'
               WHERE event_id = $1 AND recipient_user_id = ANY($2::uuid[]) AND status = 'PENDING'`,
              [eventId, removedUserIds],
            );

            const skippedDispatchIds = (
              await tx.query<{ id: string }>(
                `UPDATE notification_dispatches d
                 SET delivery_status = 'SKIPPED',
                     dispatched_at = NOW(),
                     worker_id = NULL,
                     lease_expires_at = NULL,
                     provider_response = jsonb_build_object('status', 'SKIPPED', 'reason', 'no_longer_eligible')
                 FROM calendar_notification_recipients nr
                 WHERE d.outbox_id = nr.outbox_id
                   AND d.recipient_user_id = nr.user_id
                   AND nr.event_id = $1
                   AND d.recipient_user_id = ANY($2::uuid[])
                   AND d.delivery_status IN ('PENDING', 'FAILED')
                 RETURNING d.id`,
                [eventId, removedUserIds],
              )
            ).rows.map((r) => r.id);

            if (skippedDispatchIds.length > 0) {
              await tx.query(
                `UPDATE push_delivery_attempts
                 SET status = 'SKIPPED',
                     completed_at = clock_timestamp()
                 WHERE dispatch_id = ANY($1::uuid[])
                   AND status IN ('PLANNED', 'RETRY')`,
                [skippedDispatchIds],
              );
            }
          }
        }

        const remainingIds = (
          await tx.query<{ invited_user_id: string }>(
            `SELECT invited_user_id
             FROM event_invitations
             WHERE event_id = $1 AND revoked_at IS NULL AND invited_user_id IS NOT NULL
             ORDER BY invited_user_id`,
            [eventId],
          )
        ).rows.map((r) => r.invited_user_id);

        await tx.query(
          `INSERT INTO calendar_event_revisions (event_id, version, actor_id, actor_kind, action, reason, snapshot)
           VALUES ($1, $2, NULL, 'SYSTEM', $3, $4, $5)`,
          [
            eventId,
            event.version,
            SYSTEM_REVISION_ACTION,
            SYSTEM_REVISION_REASON,
            JSON.stringify({ ...event, invitedUserIds: remainingIds }),
          ],
        );

        if (newlyReachableCount > 0) {
          await this.recordOrganizerNewlyReachableInboxItem(event, newlyReachableCount, tx);
        }
      }

      await tx.query(
        'UPDATE calendar_events SET audience_stale_since = NULL, audience_stale_alerted_at = NULL WHERE id = $1',
        [eventId],
      );
      await tx.query('DELETE FROM calendar_audience_reresolve_jobs WHERE event_id = $1', [eventId]);
      return true;
    });
  }

  private async recordOrganizerNewlyReachableInboxItem(
    event: CalendarEventRow,
    newlyReachableCount: number,
    tx: QueryExecutor,
  ): Promise<void> {
    const eligibleHost = (
      await tx.query<{ id: string }>(
        `SELECT u.id
         FROM user_accounts u
         LEFT JOIN notification_preferences np ON np.user_id = u.id
         WHERE u.id = $1
           AND u.is_active = TRUE
           AND u.is_suspended = FALSE
           AND u.deleted_at IS NULL
           AND COALESCE(np.in_app_enabled, TRUE) = TRUE
           AND COALESCE(np.family_events_enabled, TRUE) = TRUE`,
        [event.host_user_id],
      )
    ).rows[0];
    if (!eligibleHost) return;

    const outbox = (
      await tx.query<{ id: string }>(
        `INSERT INTO audit_outbox (
           action, entity_type, entity_id, actor_id, actor_role, new_value, status, notification_status
         ) VALUES ($1, 'CALENDAR_EVENT', $2, NULL, 'SYSTEM', $3, 'PENDING', 'PROCESSED')
         RETURNING id`,
        [
          NEWLY_REACHABLE_ACTION,
          event.id,
          JSON.stringify({ eventVersion: event.version, newlyReachableCount }),
        ],
      )
    ).rows[0];

    await tx.query(
      `INSERT INTO calendar_notification_recipients (outbox_id, user_id, event_id, event_version, suppress_push)
       VALUES ($1, $2, $3, $4, TRUE)
       ON CONFLICT DO NOTHING`,
      [outbox.id, event.host_user_id, event.id, event.version],
    );

    const message =
      newlyReachableCount === 1
        ? '1 relative is now reachable'
        : `${newlyReachableCount} relatives are now reachable`;

    await tx.query(
      `INSERT INTO notification_inbox (
         outbox_id, recipient_user_id, category, action, message, destination, chat_message_id
       ) VALUES ($1, $2, 'EVENT', $3, $4, '/calendar', NULL)
       ON CONFLICT (outbox_id, recipient_user_id) DO NOTHING`,
      [outbox.id, event.host_user_id, NEWLY_REACHABLE_ACTION, message],
    );
  }
}
