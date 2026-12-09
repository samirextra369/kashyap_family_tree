import type { QueryResultRow } from 'pg';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const NPT_OFFSET_MS = (5 * 60 + 45) * 60_000;
const CALENDAR_EVENT_UPDATE_MESSAGE = 'कार्यक्रम अपडेट उपलब्ध छ। (An event update is available)';

export interface SqlQueryExecutor {
  query<R extends QueryResultRow = QueryResultRow>(text: string, params?: unknown[]): Promise<{ rows: R[] }>;
}

export interface LateClaimerCatchUpInput {
  eventLifecycleState: string;
  recurrenceRuleId: string | null;
  hostUserId: string;
  actorUserId: string;
  invitationRevokedAt: Date | string | null;
  invitationPersonId: string | null;
  actorPersonId: string | null;
  actorHasVerifiedLink: boolean;
  inAppEnabled: boolean;
  familyEventsEnabled: boolean;
}

/** Filters reminder offsets to those whose trigger instant is strictly after `now`. */
export function selectRemainingReminderOffsets(
  offsets: ReadonlyArray<number>,
  startsAt: Date,
  now: Date = new Date(),
): number[] {
  const startMs = startsAt.getTime();
  const nowMs = now.getTime();
  if (!Number.isFinite(startMs) || !Number.isFinite(nowMs) || startMs <= nowMs) {
    return [];
  }
  return offsets.filter((offset) => Number.isFinite(offset) && startMs - offset * 60_000 > nowMs);
}

/** True when an upcoming event's NPT date is today or later and the event has not started yet. */
export function isEventDayReminderRemaining(startsAt: Date, now: Date = new Date()): boolean {
  const startMs = startsAt.getTime();
  const nowMs = now.getTime();
  if (!Number.isFinite(startMs) || !Number.isFinite(nowMs) || startMs <= nowMs) {
    return false;
  }
  const eventDayNpt = new Date(startMs + NPT_OFFSET_MS).toISOString().slice(0, 10);
  const todayNpt = new Date(nowMs + NPT_OFFSET_MS).toISOString().slice(0, 10);
  return eventDayNpt >= todayNpt;
}

/** Pure invariant check for whether a late claimer should receive a catch-up inbox announcement. */
export function isEligibleForLateClaimerCatchUp(input: LateClaimerCatchUpInput): boolean {
  return (
    input.eventLifecycleState === 'ACTIVE' &&
    input.recurrenceRuleId === null &&
    input.hostUserId !== input.actorUserId &&
    input.invitationRevokedAt === null &&
    input.actorHasVerifiedLink &&
    typeof input.actorPersonId === 'string' &&
    input.actorPersonId.length > 0 &&
    input.invitationPersonId === input.actorPersonId &&
    input.inAppEnabled &&
    input.familyEventsEnabled
  );
}

/**
 * Materializes catch-up inbox announcements (push suppressed) for events whose
 * published snapshot already included the late claimer's Person ID.
 */
export async function syncLateClaimerCalendarInboxWithVisibility(
  executor: SqlQueryExecutor,
  userId: string,
  visibilityClause: string,
): Promise<void> {
  if (!UUID_PATTERN.test(userId)) return;
  await executor.query(
    `WITH actor AS (
       SELECT u.id, u.person_id
       FROM user_accounts u
       JOIN persons p ON p.id = u.person_id
       LEFT JOIN notification_preferences np ON np.user_id = u.id
       WHERE u.id = $1
         AND u.is_active = TRUE
         AND u.is_suspended = FALSE
         AND u.deleted_at IS NULL
         AND p.is_archived = FALSE
         AND p.is_claimed = TRUE
         AND p.claimed_user_id = u.id
         AND COALESCE(np.in_app_enabled, TRUE) = TRUE
         AND COALESCE(np.family_events_enabled, TRUE) = TRUE
     ),
     candidates AS (
       SELECT DISTINCT ON (e.id)
         o.id AS outbox_id,
         o.action AS outbox_action,
         a.id AS user_id,
         e.id AS event_id,
         e.version AS event_version
       FROM actor a
       JOIN calendar_events e
         ON e.lifecycle_state = 'ACTIVE'
        AND e.recurrence_rule_id IS NULL
        AND e.host_user_id <> a.id
       JOIN event_invitations i
         ON i.event_id = e.id
        AND i.revoked_at IS NULL
        AND i.invited_person_id = a.person_id
       JOIN user_accounts u ON u.id = a.id
       JOIN audit_outbox o
         ON o.entity_type = 'CALENDAR_EVENT'
        AND o.entity_id = e.id::text
        AND o.action IN ('CALENDAR_EVENT_CREATED', 'CALENDAR_EVENT_UPDATED')
        AND (
          (o.new_value->>'eventVersion') ~ '^[0-9]+$'
          AND (o.new_value->>'eventVersion')::int = e.version
        )
       WHERE ${visibilityClause}
         AND NOT EXISTS (
           SELECT 1
           FROM calendar_notification_recipients existing_nr
           WHERE existing_nr.outbox_id = o.id AND existing_nr.user_id = a.id
         )
       ORDER BY e.id, (o.action = 'CALENDAR_EVENT_CREATED') DESC, o.created_at DESC, o.id DESC
     ),
     inserted_nr AS (
       INSERT INTO calendar_notification_recipients(outbox_id, user_id, event_id, event_version, suppress_push)
       SELECT outbox_id, user_id, event_id, event_version, TRUE
       FROM candidates
       ON CONFLICT (outbox_id, user_id) DO NOTHING
       RETURNING outbox_id, user_id
     )
     INSERT INTO notification_inbox(
       outbox_id, recipient_user_id, category, action, message, destination, chat_message_id
     )
     SELECT c.outbox_id, c.user_id, 'EVENT', c.outbox_action, $2, '/calendar', NULL
     FROM candidates c
     JOIN inserted_nr nr ON nr.outbox_id = c.outbox_id AND nr.user_id = c.user_id
     ON CONFLICT (outbox_id, recipient_user_id) DO NOTHING`,
    [userId, CALENDAR_EVENT_UPDATE_MESSAGE],
  );
}

export interface SyncLateClaimerRemindersOptions {
  reminderEdgesEnabled?: boolean;
  now?: Date | null;
}

/**
 * Materializes remaining future reminders (event-day and offset) for invitees
 * who claimed their Person after event publication.
 */
export async function syncLateClaimerRemindersWithVisibility(
  executor: SqlQueryExecutor,
  visibilityClause: string,
  onlyUserId?: string,
  options?: SyncLateClaimerRemindersOptions,
): Promise<void> {
  if (onlyUserId !== undefined && !UUID_PATTERN.test(onlyUserId)) return;
  const userParam = onlyUserId ?? null;
  const edgesEnabled = Boolean(options?.reminderEdgesEnabled);
  const nowParam = options?.now ? options.now.toISOString() : null;

  await executor.query(
    `INSERT INTO calendar_event_day_reminders(event_id, event_version, recipient_user_id, local_date, due_at, reminder_kind)
     SELECT
       e.id,
       e.version,
       u.id,
       (e.starts_at AT TIME ZONE 'Asia/Kathmandu')::date,
       CASE
         WHEN $2::boolean = TRUE
           AND COALESCE(e.provenance->>'source', '') <> 'SOLAR_BS'
           AND EXTRACT(HOUR FROM (e.starts_at AT TIME ZONE 'Asia/Kathmandu')) < 9
         THEN ((((e.starts_at AT TIME ZONE 'Asia/Kathmandu')::date - 1) + TIME '20:00') AT TIME ZONE 'Asia/Kathmandu')
         ELSE (((e.starts_at AT TIME ZONE 'Asia/Kathmandu')::date + TIME '08:00') AT TIME ZONE 'Asia/Kathmandu')
       END,
       CASE
         WHEN $2::boolean = TRUE
           AND COALESCE(e.provenance->>'source', '') <> 'SOLAR_BS'
           AND EXTRACT(HOUR FROM (e.starts_at AT TIME ZONE 'Asia/Kathmandu')) < 9
         THEN 'EVENING_BEFORE'
         ELSE 'EVENT_DAY'
       END
     FROM calendar_events e
     JOIN event_invitations i
       ON i.event_id = e.id
      AND i.revoked_at IS NULL
      AND i.rsvp_status <> 'DECLINED'
      AND i.invited_person_id IS NOT NULL
     JOIN persons p
       ON p.id = i.invited_person_id
      AND p.is_archived = FALSE
      AND p.is_claimed = TRUE
     JOIN user_accounts u
       ON u.id = p.claimed_user_id
      AND u.person_id = p.id
     WHERE e.lifecycle_state = 'ACTIVE'
       AND e.starts_at IS NOT NULL
       AND e.starts_at > COALESCE($3::timestamptz, NOW())
       AND e.recurrence_rule_id IS NULL
       AND ($1::uuid IS NULL OR u.id = $1)
       AND ${visibilityClause}
       AND (
         (
           $2::boolean = TRUE
           AND COALESCE(e.provenance->>'source', '') <> 'SOLAR_BS'
           AND EXTRACT(HOUR FROM (e.starts_at AT TIME ZONE 'Asia/Kathmandu')) < 9
           AND ((((e.starts_at AT TIME ZONE 'Asia/Kathmandu')::date - 1) + TIME '20:00') AT TIME ZONE 'Asia/Kathmandu') > COALESCE($3::timestamptz, NOW())
         )
         OR (
           NOT (
             $2::boolean = TRUE
             AND COALESCE(e.provenance->>'source', '') <> 'SOLAR_BS'
             AND EXTRACT(HOUR FROM (e.starts_at AT TIME ZONE 'Asia/Kathmandu')) < 9
           )
           AND (e.starts_at AT TIME ZONE 'Asia/Kathmandu')::date >= (COALESCE($3::timestamptz, NOW()) AT TIME ZONE 'Asia/Kathmandu')::date
         )
       )
     ORDER BY e.id, u.id
     ON CONFLICT (event_id, event_version, recipient_user_id) DO NOTHING`,
    [userParam, edgesEnabled, nowParam],
  );

  await executor.query(
    `INSERT INTO calendar_event_reminders(event_id, event_version, recipient_user_id, offset_minutes, due_at)
     SELECT e.id, e.version, u.id, minutes, e.starts_at - (minutes * INTERVAL '1 minute')
     FROM calendar_events e
     CROSS JOIN UNNEST(e.reminder_offsets) minutes
     JOIN event_invitations i
       ON i.event_id = e.id
      AND i.revoked_at IS NULL
      AND i.rsvp_status <> 'DECLINED'
      AND i.invited_person_id IS NOT NULL
     JOIN persons p
       ON p.id = i.invited_person_id
      AND p.is_archived = FALSE
      AND p.is_claimed = TRUE
     JOIN user_accounts u
       ON u.id = p.claimed_user_id
      AND u.person_id = p.id
     WHERE e.lifecycle_state = 'ACTIVE'
       AND e.starts_at IS NOT NULL
       AND e.starts_at > COALESCE($2::timestamptz, NOW())
       AND e.starts_at - (minutes * INTERVAL '1 minute') > COALESCE($2::timestamptz, NOW())
       AND e.recurrence_rule_id IS NULL
       AND ($1::uuid IS NULL OR u.id = $1)
       AND ${visibilityClause}
     ORDER BY e.id, u.id, minutes
     ON CONFLICT (event_id, event_version, recipient_user_id, offset_minutes) DO NOTHING`,
    [userParam, nowParam],
  );
}
