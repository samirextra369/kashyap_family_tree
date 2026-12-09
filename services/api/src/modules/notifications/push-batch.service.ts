import { Inject, Injectable, Optional } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { DatabaseService } from '../../database/database.service';
import { APP_CONFIG, AppConfig } from '../../platform/config/app-config';
import { ELIGIBLE_REGISTRATION } from './push-delivery.service';
import { openPushToken } from './push-token.crypto';
import { PUSH_NOTIFICATION_PROVIDER, PushBatchOutcome, PushNotificationProvider } from './push-provider.interface';

/** Calendar notices are the burst workload (event-day reminders); other actions keep the per-dispatch path. */
export const CALENDAR_PUSH_ACTIONS = ['CALENDAR_EVENT_CREATED', 'CALENDAR_EVENT_UPDATED', 'CALENDAR_EVENT_CANCELLED',
  'CALENDAR_EVENT_REMINDER_DUE', 'CALENDAR_EVENT_RSVP_CHANGED', 'CALENDAR_EVENT_DAY_REMINDER'];

/** Supplied by the dispatcher so this service never reaches into the calendar module. */
export interface PushBatchPolicy {
  /** SQL predicate over aliases nr, o, e, cu (see calendarNoticeEligibility). */
  noticeEligibility: string;
  /** Next allowed send time while quiet hours apply, otherwise null. */
  resumeAt: (timeZone?: string | null) => Date | null;
  /** Optional E4-7 (D-12) switch; defaults to false when omitted. */
  reminderEdgesEnabled?: boolean;
  /** Optional virtual clock for deterministic tests; defaults to SQL clock_timestamp(). */
  now?: Date;
}

export interface PushBatchRun { claimed: number; sent: number; deferred: number; skipped: number; backlog: boolean }

const DISPATCH_LEASE = "INTERVAL '5 minutes'";
const ATTEMPT_LEASE = "INTERVAL '2 minutes'";
const STALE_RETRY_SQL = "clock_timestamp()+INTERVAL '60 seconds'";
const MAX_TRANSIENT_ATTEMPTS = 5;
const RESULT_STATUSES = ['ACCEPTED', 'INVALID_TOKEN', 'REJECTED', 'UNKNOWN', 'SKIPPED', 'TRANSIENT'];

type Decision = 'SEND' | 'ACCOUNT' | 'CATEGORY' | 'CHANNEL' | 'REVOKED' | 'STALE' | 'ELAPSED' | 'COALESCED';
interface DispatchDecision { decision: Decision; timeZone: string | null }
const REASONS: Record<Exclude<Decision, 'SEND' | 'STALE'>, string> = {
  ACCOUNT: 'Account is no longer active', CATEGORY: 'Notification category disabled', CHANNEL: 'Delivery channel disabled',
  REVOKED: 'Event access or revision revoked', ELAPSED: 'Event day has elapsed', COALESCED: 'Coalesced with publication push',
};
interface Registration { attempt_id: string; id: string; user_id: string; session_family_id: string; platform: string; generation: string; token_envelope: string }
interface Claimed { id: string; dispatch_id: string; claim_id: string }
interface Result { attempt: string; claim: string; outcome: string; hash: string | null }
interface QueryExecutor { query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: T[]; rowCount: number | null }> }

/**
 * E0-6: set-based, batched push lane for calendar notices.
 *
 * Exactly-once rules are the per-dispatch rules, applied to sets: dispatches are claimed with FOR UPDATE SKIP LOCKED
 * and a lease, each device is one immutable push_delivery_attempts row claimed (PLANNED/RETRY -> SENDING) before the
 * provider call, per-token results are journalled, ACCEPTED/INVALID_TOKEN/REJECTED/UNKNOWN are terminal, and a crash
 * mid-batch leaves SENDING attempts that expire to UNKNOWN. Nothing that FCM accepted or may have accepted is resent.
 */
@Injectable()
export class PushBatchService {
  constructor(private readonly db: DatabaseService,
    @Inject(PUSH_NOTIFICATION_PROVIDER) private readonly provider: PushNotificationProvider,
    @Optional() @Inject(APP_CONFIG) private readonly config?: AppConfig) {}

  private get batchSize() { return Math.min(500, Math.max(1, this.config?.push.batchSize ?? 500)); }
  private get parallel() { return Math.max(1, this.config?.push.maxParallelBatches ?? 4); }

  /** Only with the real FCM provider; the legacy gateway and development paths keep per-dispatch delivery. */
  enabled(): boolean { return process.env.PUSH_PROVIDER === 'fcm' && typeof this.provider.sendBatch === 'function'; }

  /** In-flight run: maxParallelBatches is a per-process cap, so overlapping calls join the running pass. */
  private current: Promise<PushBatchRun> | null = null;

  runOnce(policy: PushBatchPolicy): Promise<PushBatchRun> {
    if (!this.current) this.current = this.runPass(policy).finally(() => { this.current = null; });
    return this.current;
  }

  private async runPass(policy: PushBatchPolicy): Promise<PushBatchRun> {
    const owner = `push-batch:${randomUUID()}`;
    const limit = this.batchSize * this.parallel;
    const nowIso = policy.now ? policy.now.toISOString() : null;
    const claimed = (await this.db.query<{ id: string }>(`UPDATE notification_dispatches SET worker_id=$1,
      lease_expires_at=clock_timestamp()+${DISPATCH_LEASE},delivery_status='PROCESSING'
      WHERE id IN (SELECT id FROM notification_dispatches WHERE channel='PUSH' AND event_type=ANY($2::text[])
        AND ((delivery_status='PENDING' AND (next_retry_at IS NULL OR next_retry_at<=COALESCE($4::timestamptz,clock_timestamp()))
              AND (lease_expires_at IS NULL OR lease_expires_at<clock_timestamp()))
          OR (delivery_status='PROCESSING' AND lease_expires_at<clock_timestamp()))
        ORDER BY created_at,id LIMIT $3 FOR UPDATE SKIP LOCKED) RETURNING id`, [owner, CALENDAR_PUSH_ACTIONS, limit, nowIso])).rows.map(r => r.id);
    const run: PushBatchRun = { claimed: claimed.length, sent: 0, deferred: 0, skipped: 0, backlog: claimed.length >= limit };
    if (!claimed.length) return run;

    const decisions = await this.decide(claimed, policy);
    const skipIds: string[] = [], skipReasons: string[] = [], send: string[] = [], deferStale: string[] = [];
    const deferQuiet: { id: string; resume: Date }[] = [];
    for (const id of claimed) {
      const entry = decisions.get(id) ?? { decision: 'REVOKED' as Decision, timeZone: null };
      if (entry.decision === 'STALE') deferStale.push(id);
      else if (entry.decision !== 'SEND') { skipIds.push(id); skipReasons.push(REASONS[entry.decision]); }
      else {
        const resume = policy.resumeAt(entry.timeZone);
        if (resume) deferQuiet.push({ id, resume });
        else send.push(id);
      }
    }
    if (skipIds.length) run.skipped = (await this.db.query(`UPDATE notification_dispatches d SET delivery_status='SKIPPED',dispatched_at=COALESCE($4::timestamptz,NOW()),
      worker_id=NULL,lease_expires_at=NULL,provider_response=jsonb_build_object('status','SKIPPED','reason',v.reason)
      FROM unnest($1::uuid[],$2::text[]) v(id,reason) WHERE d.id=v.id AND d.worker_id=$3 AND d.delivery_status='PROCESSING'`,
      [skipIds, skipReasons, owner, nowIso])).rowCount ?? 0;
    // Quiet hours and stale-audience fencing are non-terminal: keep the dispatch PENDING and its retry budget untouched.
    if (deferQuiet.length) run.deferred += (await this.db.query(`UPDATE notification_dispatches d SET delivery_status='PENDING',
      next_retry_at=v.resume_at,quiet_deferred=TRUE,worker_id=NULL,lease_expires_at=NULL,dispatched_at=NULL,error_message=NULL
      FROM unnest($1::uuid[],$2::timestamptz[]) v(id,resume_at)
      WHERE d.id=v.id AND d.worker_id=$3 AND d.delivery_status='PROCESSING'`,
      [deferQuiet.map(q => q.id), deferQuiet.map(q => q.resume.toISOString()), owner])).rowCount ?? 0;
    if (deferStale.length) run.deferred += (await this.db.query(`UPDATE notification_dispatches SET delivery_status='PENDING',next_retry_at=${STALE_RETRY_SQL},
      worker_id=NULL,lease_expires_at=NULL,dispatched_at=NULL,error_message=NULL
      WHERE id=ANY($1::uuid[]) AND worker_id=$2 AND delivery_status='PROCESSING'`, [deferStale, owner])).rowCount ?? 0;
    if (!send.length) return run;

    await this.plan(send);
    const candidates = (await this.db.query<{ id: string }>(`SELECT id FROM push_delivery_attempts WHERE dispatch_id=ANY($1::uuid[])
      AND (status='PLANNED' OR (status='RETRY' AND next_attempt_at<=clock_timestamp())) ORDER BY id`, [send])).rows.map(r => r.id);
    const chunks: string[][] = [];
    for (let i = 0; i < candidates.length; i += this.batchSize) chunks.push(candidates.slice(i, i + this.batchSize));
    let next = 0;
    const lane = async () => {
      for (;;) {
        const chunk = chunks[next++];
        if (!chunk) return;
        const outcome = await this.sendChunk(chunk, owner, policy);
        run.sent += outcome.sent;
        run.deferred += outcome.deferred;
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.parallel, chunks.length) }, lane));
    await this.finalize(send, owner, nowIso);
    return run;
  }

  /** Per-dispatch send decision, in the same order as the per-dispatch path's eligibility checks. */
  private async decide(ids: string[], policy: PushBatchPolicy, executor: QueryExecutor = this.db): Promise<Map<string, DispatchDecision>> {
    if (!ids.length) return new Map();
    const nowIso = policy.now ? policy.now.toISOString() : null;
    const edges = Boolean(policy.reminderEdgesEnabled);
    const rows = (await executor.query<{ id: string; decision: Decision; quiet_tz: string | null }>(`SELECT d.id,
        CASE
          WHEN u.id IS NULL THEN 'ACCOUNT'
          WHEN p.family_events_enabled IS NOT DISTINCT FROM false THEN 'CATEGORY'
          WHEN p.push_enabled IS NOT DISTINCT FROM false THEN 'CHANNEL'
          WHEN el.ok IS NULL THEN 'REVOKED'
          WHEN el.audience_stale THEN 'STALE'
          WHEN d.event_type='CALENDAR_EVENT_DAY_REMINDER' AND NOT el.day_current THEN 'ELAPSED'
          WHEN el.coalesced THEN 'COALESCED'
          ELSE 'SEND' END AS decision,
        CASE WHEN $3::boolean=TRUE AND p.quiet_hours_use_device_tz=TRUE THEN p.quiet_hours_timezone ELSE NULL END AS quiet_tz
      FROM notification_dispatches d
      LEFT JOIN user_accounts u ON u.id=d.recipient_user_id AND u.is_active=TRUE AND u.is_suspended=FALSE AND u.deleted_at IS NULL
      LEFT JOIN notification_preferences p ON p.user_id=d.recipient_user_id
      LEFT JOIN LATERAL (SELECT TRUE AS ok,(e.audience_stale_since IS NOT NULL) AS audience_stale,
          CASE
            WHEN dr.reminder_kind='EVENING_BEFORE' THEN
              e.starts_at>COALESCE($2::timestamptz,clock_timestamp())
              AND (COALESCE($2::timestamptz,clock_timestamp()) AT TIME ZONE 'Asia/Kathmandu')::date>=(dr.due_at AT TIME ZONE 'Asia/Kathmandu')::date
            WHEN COALESCE(e.provenance->>'source','')='ORGANIZER_SUPPLIED_AD' THEN
              (e.starts_at AT TIME ZONE 'Asia/Kathmandu')::date=(COALESCE($2::timestamptz,clock_timestamp()) AT TIME ZONE 'Asia/Kathmandu')::date
              AND e.starts_at>COALESCE($2::timestamptz,clock_timestamp())
            ELSE
              (e.starts_at AT TIME ZONE 'Asia/Kathmandu')::date=(COALESCE($2::timestamptz,clock_timestamp()) AT TIME ZONE 'Asia/Kathmandu')::date
          END AS day_current,
          (nr.suppress_push OR (
            $3::boolean=TRUE
            AND d.event_type='CALENDAR_EVENT_DAY_REMINDER'
            AND EXISTS(
              SELECT 1
              FROM notification_dispatches pub_d
              JOIN audit_outbox pub_o ON pub_o.id=pub_d.outbox_id AND pub_o.action='CALENDAR_EVENT_CREATED'
              JOIN calendar_notification_recipients pub_nr ON pub_nr.outbox_id=pub_d.outbox_id AND pub_nr.user_id=pub_d.recipient_user_id
              WHERE pub_d.recipient_user_id=d.recipient_user_id
                AND pub_d.channel='PUSH'
                AND pub_d.event_type='CALENDAR_EVENT_CREATED'
                AND pub_d.quiet_deferred=TRUE
                AND pub_d.delivery_status IN ('SENT','SIMULATED','PENDING','PROCESSING')
                AND pub_nr.event_id=nr.event_id
                AND pub_nr.event_version=nr.event_version
                AND (COALESCE(pub_d.dispatched_at,pub_d.next_retry_at) AT TIME ZONE 'Asia/Kathmandu')::date=
                  (COALESCE(dr.due_at,(((e.starts_at AT TIME ZONE 'Asia/Kathmandu')::date+TIME '08:00') AT TIME ZONE 'Asia/Kathmandu')) AT TIME ZONE 'Asia/Kathmandu')::date
            )
          )) AS coalesced
        FROM calendar_notification_recipients nr JOIN audit_outbox o ON o.id=nr.outbox_id JOIN calendar_events e ON e.id=nr.event_id
        JOIN user_accounts cu ON cu.id=nr.user_id
        LEFT JOIN calendar_event_day_reminders dr ON dr.outbox_id=o.id AND dr.recipient_user_id=nr.user_id
        WHERE nr.outbox_id=d.outbox_id AND nr.user_id=d.recipient_user_id AND ${policy.noticeEligibility}) el ON TRUE
      WHERE d.id=ANY($1::uuid[])`, [ids, nowIso, edges])).rows;
    return new Map(rows.map(r => [r.id, { decision: r.decision, timeZone: r.quiet_tz }]));
  }

  /** Immutable device roster per dispatch; dispatches that already have one keep it. At most 50 devices. */
  private async plan(ids: string[]) {
    await this.db.query(`UPDATE push_delivery_attempts SET status='UNKNOWN',completed_at=clock_timestamp()
      WHERE dispatch_id=ANY($1::uuid[]) AND status='SENDING' AND lease_expires_at<=clock_timestamp()`, [ids]);
    await this.db.query(`INSERT INTO push_delivery_attempts(dispatch_id,registration_id,token_generation)
      SELECT x.dispatch_id,x.id,x.generation FROM (
        SELECT d.id AS dispatch_id,r.id,r.generation,row_number() OVER (PARTITION BY d.id ORDER BY r.id) AS n
        FROM notification_dispatches d JOIN push_token_registrations r ON r.user_id=d.recipient_user_id
        JOIN user_accounts u ON u.id=r.user_id LEFT JOIN notification_preferences p ON p.user_id=u.id
        WHERE d.id=ANY($1::uuid[]) AND ${ELIGIBLE_REGISTRATION}
          AND NOT EXISTS(SELECT 1 FROM push_delivery_attempts a WHERE a.dispatch_id=d.id)) x
      WHERE x.n<=50 ON CONFLICT(dispatch_id,registration_id) DO NOTHING`, [ids]);
  }

  /** Returns how many tokens were handed to the provider and how many dispatches deferred. Tokens exist in memory only for this call. */
  private async sendChunk(attemptIds: string[], owner: string, policy: PushBatchPolicy): Promise<{ sent: number; deferred: number }> {
    // Recheck device and dispatch authority at the send boundary with FOR SHARE on calendar_events
    // so any edge-archive trigger that committed first is serialized and always seen.
    const chunkCheck = await this.db.transaction(async (tx) => {
      await tx.query(
        `SELECT e.id
         FROM calendar_events e
         WHERE e.id IN (
           SELECT DISTINCT nr.event_id
           FROM push_delivery_attempts a
           JOIN notification_dispatches d ON d.id=a.dispatch_id
           JOIN calendar_notification_recipients nr ON nr.outbox_id=d.outbox_id AND nr.user_id=d.recipient_user_id
           WHERE a.id=ANY($1::uuid[])
         )
         ORDER BY e.id
         FOR SHARE OF e`,
        [attemptIds],
      );
      const regs = (await tx.query<Registration>(`SELECT a.id AS attempt_id,r.id,r.user_id,r.session_family_id,r.platform,r.generation,r.token_envelope
        FROM push_delivery_attempts a JOIN push_token_registrations r ON r.id=a.registration_id AND r.generation=a.token_generation
        JOIN user_accounts u ON u.id=r.user_id LEFT JOIN notification_preferences p ON p.user_id=u.id
        WHERE a.id=ANY($1::uuid[]) AND ${ELIGIBLE_REGISTRATION}`, [attemptIds])).rows;
      const dispatchOf = (await tx.query<{ id: string; dispatch_id: string }>('SELECT id,dispatch_id FROM push_delivery_attempts WHERE id=ANY($1::uuid[])', [attemptIds])).rows;
      const decisions = await this.decide([...new Set(dispatchOf.map(r => r.dispatch_id))], policy, tx);
      const staleDispatchIds = [...new Set(dispatchOf.filter(r => decisions.get(r.dispatch_id)?.decision === 'STALE').map(r => r.dispatch_id))];
      let deferred = 0;
      if (staleDispatchIds.length) {
        deferred += (await tx.query(
          `UPDATE notification_dispatches SET delivery_status='PENDING',next_retry_at=${STALE_RETRY_SQL},
           worker_id=NULL,lease_expires_at=NULL,dispatched_at=NULL,error_message=NULL
           WHERE id=ANY($1::uuid[]) AND worker_id=$2 AND delivery_status='PROCESSING'`,
          [staleDispatchIds, owner],
        )).rowCount ?? 0;
      }
      const go: string[] = [];
      const quietByDispatch = new Map<string, Date>();
      for (const row of dispatchOf) {
        const entry = decisions.get(row.dispatch_id);
        if (!entry || entry.decision !== 'SEND') continue;
        const resume = policy.resumeAt(entry.timeZone);
        if (resume) quietByDispatch.set(row.dispatch_id, resume);
        else go.push(row.id);
      }
      if (quietByDispatch.size) {
        const quietIds = [...quietByDispatch.keys()];
        const quietResumes = quietIds.map(id => quietByDispatch.get(id)!.toISOString());
        deferred += (await tx.query(
          `UPDATE notification_dispatches d SET delivery_status='PENDING',next_retry_at=v.resume_at,quiet_deferred=TRUE,
           worker_id=NULL,lease_expires_at=NULL,dispatched_at=NULL,error_message=NULL
           FROM unnest($1::uuid[],$2::timestamptz[]) v(id,resume_at)
           WHERE d.id=v.id AND d.worker_id=$3 AND d.delivery_status='PROCESSING'`,
          [quietIds, quietResumes, owner],
        )).rowCount ?? 0;
      }
      return { regs, go, deferred };
    });
    const byAttempt = new Map(chunkCheck.regs.map(r => [r.attempt_id, r]));
    const go = chunkCheck.go;
    if (!go.length) return { sent: 0, deferred: chunkCheck.deferred };
    const claimed = (await this.db.query<Claimed>(`UPDATE push_delivery_attempts SET status='SENDING',claim_id=gen_random_uuid(),
      lease_expires_at=clock_timestamp()+${ATTEMPT_LEASE},completed_at=NULL
      WHERE id=ANY($1::uuid[]) AND (status='PLANNED' OR (status='RETRY' AND next_attempt_at<=clock_timestamp()))
        AND dispatch_id IN (SELECT id FROM notification_dispatches WHERE worker_id=$2 AND delivery_status='PROCESSING')
      RETURNING id,dispatch_id,claim_id`, [go, owner])).rows;
    if (!claimed.length) return { sent: 0, deferred: chunkCheck.deferred };

    const results: Result[] = [];
    const items: { token: string; deliveryId: string }[] = [], itemClaims: Claimed[] = [];
    for (const claim of claimed) {
      const reg = byAttempt.get(claim.id);
      if (!reg) { results.push({ attempt: claim.id, claim: claim.claim_id, outcome: 'SKIPPED', hash: null }); continue; }
      try {
        const token = openPushToken(reg.token_envelope, JSON.stringify([reg.id, reg.user_id, reg.session_family_id, reg.platform, reg.generation]));
        items.push({ token, deliveryId: claim.dispatch_id });
        itemClaims.push(claim);
      } catch { results.push({ attempt: claim.id, claim: claim.claim_id, outcome: 'REJECTED', hash: null }); }
    }
    if (items.length) {
      let outcomes: PushBatchOutcome[] | undefined;
      try { outcomes = await this.provider.sendBatch!(items); } catch { outcomes = undefined; }
      const valid = Array.isArray(outcomes) && outcomes.length === items.length;
      itemClaims.forEach((claim, i) => {
        const outcome = valid ? outcomes![i] : undefined;
        const ok = !!outcome && RESULT_STATUSES.includes(outcome.status) &&
          (outcome.status !== 'ACCEPTED' || /^[a-f0-9]{64}$/.test((outcome as { receiptHash: string }).receiptHash));
        results.push({ attempt: claim.id, claim: claim.claim_id, outcome: ok ? outcome!.status : 'UNKNOWN',
          hash: ok && outcome!.status === 'ACCEPTED' ? (outcome as { receiptHash: string }).receiptHash : null });
      });
    }
    await this.record(results);
    return { sent: items.length, deferred: chunkCheck.deferred };
  }

  private async record(results: Result[]) {
    const arrays = [results.map(r => r.attempt), results.map(r => r.claim), results.map(r => r.outcome), results.map(r => r.hash)];
    await this.db.transaction(async client => {
      const inserted = (await client.query<{ attempt_id: string; outcome: string }>(`INSERT INTO push_provider_observations(attempt_id,claim_id,outcome,receipt_hash)
        SELECT * FROM unnest($1::uuid[],$2::uuid[],$3::text[],$4::text[]) ON CONFLICT(attempt_id,claim_id) DO NOTHING RETURNING attempt_id,outcome`, arrays)).rows;
      await client.query(`UPDATE push_delivery_attempts a SET
        status=CASE WHEN a.lease_expires_at<=clock_timestamp() THEN 'UNKNOWN'
          WHEN v.outcome='TRANSIENT' THEN CASE WHEN a.retry_count+1>=${MAX_TRANSIENT_ATTEMPTS} THEN 'REJECTED' ELSE 'RETRY' END
          ELSE v.outcome END,
        receipt_hash=v.hash,completed_at=clock_timestamp(),
        retry_count=CASE WHEN v.outcome='TRANSIENT' THEN a.retry_count+1 ELSE a.retry_count END,
        next_attempt_at=CASE WHEN v.outcome='TRANSIENT' THEN clock_timestamp()+make_interval(secs=>LEAST(power(2,a.retry_count+1),300)) ELSE NULL END
        FROM unnest($1::uuid[],$2::uuid[],$3::text[],$4::text[]) v(attempt_id,claim_id,outcome,hash)
        WHERE a.id=v.attempt_id AND a.claim_id=v.claim_id AND a.status='SENDING'`, arrays);
      const fresh = inserted.map(r => r.attempt_id);
      if (!fresh.length) return;
      const invalid = inserted.filter(r => r.outcome === 'INVALID_TOKEN').map(r => r.attempt_id);
      if (invalid.length) {
        const gone = (await client.query<{ id: string; user_id: string }>(`DELETE FROM push_token_registrations r USING push_delivery_attempts a
          WHERE a.id=ANY($1::uuid[]) AND r.id=a.registration_id AND r.generation=a.token_generation RETURNING r.id,r.user_id`, [invalid])).rows;
        if (gone.length) await client.query(`INSERT INTO audit_outbox(action,entity_type,entity_id,actor_id,actor_role,new_value,status)
          SELECT 'PUSH_TOKEN_INVALIDATED','push_token_registrations',x.id::text,x.user_id::text,'SYSTEM',
            jsonb_build_object('reason','PROVIDER_INVALID_TOKEN'),'PENDING' FROM unnest($1::uuid[],$2::uuid[]) x(id,user_id)`,
          [gone.map(g => g.id), gone.map(g => g.user_id)]);
      }
      await client.query(`INSERT INTO audit_outbox(action,entity_type,entity_id,actor_id,actor_role,new_value,status)
        SELECT 'PUSH_PROVIDER_OUTCOME','push_delivery_attempts',a.id::text,d.recipient_user_id::text,'SYSTEM',jsonb_build_object('outcome',x.outcome),'PENDING'
        FROM unnest($1::uuid[],$2::text[]) x(id,outcome) JOIN push_delivery_attempts a ON a.id=x.id
        JOIN notification_dispatches d ON d.id=a.dispatch_id`, [fresh, inserted.map(r => r.outcome)]);
    });
  }

  /** Same aggregate as PushDeliveryService.result(), plus: devices waiting for a transient retry keep the dispatch PENDING. */
  private async finalize(ids: string[], owner: string, nowIso: string | null) {
    await this.db.query(`WITH eff AS (
        SELECT d.id,a.status,a.next_attempt_at,CASE WHEN a.status='UNKNOWN' AND o.outcome IS NOT NULL THEN o.outcome ELSE a.status END AS e
        FROM notification_dispatches d LEFT JOIN push_delivery_attempts a ON a.dispatch_id=d.id
        LEFT JOIN push_provider_observations o ON o.attempt_id=a.id AND o.claim_id=a.claim_id
        WHERE d.id=ANY($1::uuid[])),
      agg AS (SELECT id,
        count(*) FILTER (WHERE e='ACCEPTED')::int AS accepted,
        count(*) FILTER (WHERE e IN ('RETRY','PLANNED'))::int AS waiting,
        count(*) FILTER (WHERE e IS NOT NULL AND e NOT IN ('ACCEPTED','INVALID_TOKEN','SKIPPED','RETRY','PLANNED'))::int AS unresolved,
        count(e)::int AS total,min(next_attempt_at) FILTER (WHERE status='RETRY') AS next_at
        FROM eff GROUP BY id)
      UPDATE notification_dispatches d SET
        delivery_status=CASE WHEN agg.waiting>0 THEN 'PENDING' WHEN agg.unresolved>0 THEN 'RECONCILIATION_REQUIRED'
          WHEN agg.accepted>0 THEN 'SENT' ELSE 'SKIPPED' END,
        next_retry_at=CASE WHEN agg.waiting>0 THEN COALESCE(agg.next_at,clock_timestamp()) ELSE d.next_retry_at END,
        dispatched_at=CASE WHEN agg.waiting>0 THEN NULL ELSE COALESCE($3::timestamptz,NOW()) END,
        worker_id=NULL,lease_expires_at=NULL,
        provider_response=jsonb_build_object('provider','FCM','acceptedDevices',agg.accepted,'unresolvedDevices',agg.unresolved,
          'skippedDevices',agg.total-agg.accepted-agg.unresolved-agg.waiting)
      FROM agg WHERE d.id=agg.id AND d.worker_id=$2 AND d.delivery_status='PROCESSING'`, [ids, owner, nowIso]);
  }
}
