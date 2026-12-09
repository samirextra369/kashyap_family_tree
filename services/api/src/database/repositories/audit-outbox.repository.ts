import { Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from '../database.service';
import { AuditRepository } from './audit.repository';
import { AuditAction } from '@kashyap/contracts';

export interface AuditOutboxRecord {
  id: string;
  action: string;
  entity_type: string;
  entity_id: string;
  actor_id: string | null;
  actor_role: string | null;
  old_value: any;
  new_value: any;
  ip_address: string | null;
  user_agent: string | null;
  status: 'PENDING' | 'PROCESSED' | 'FAILED';
  retry_count: number;
  last_error: string | null;
  created_at: Date;
  processed_at: Date | null;
  next_attempt_at: Date | null;
}

@Injectable()
export class AuditOutboxRepository {
  private readonly logger = new Logger(AuditOutboxRepository.name);

  constructor(private readonly db: DatabaseService) {}

  /**
   * Durably record audit intent in PostgreSQL so that even if immediate
   * audit delivery fails or the process restarts, the audit evidence is not lost.
   */
  async recordAuditIntent(
    data: {
      action: AuditAction | string;
      entityType: string;
      entityId: string;
      actorId?: string | null;
      actorRole?: string | null;
      oldValue?: any;
      newValue?: any;
      ipAddress?: string | null;
      userAgent?: string | null;
    },
    client?: any,
  ): Promise<AuditOutboxRecord> {
    const sql = `
      INSERT INTO audit_outbox (
        action, entity_type, entity_id, actor_id, actor_role,
        old_value, new_value, ip_address, user_agent, status
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'PENDING')
      RETURNING *;
    `;
    const params = [
      data.action,
      data.entityType,
      data.entityId,
      data.actorId || null,
      data.actorRole || null,
      data.oldValue === undefined ? null : JSON.stringify(data.oldValue),
      data.newValue === undefined ? null : JSON.stringify(data.newValue),
      data.ipAddress || null,
      data.userAgent || null,
    ];

    const res = client
      ? await client.query(sql, params)
      : await this.db.query<AuditOutboxRecord>(sql, params);

    return res.rows[0];
  }

  async getPendingEntries(limit = 50): Promise<AuditOutboxRecord[]> {
    const res = await this.db.query<AuditOutboxRecord>(
      `SELECT * FROM audit_outbox WHERE status IN ('PENDING', 'FAILED') AND retry_count < 10
       AND (next_attempt_at IS NULL OR next_attempt_at <= CURRENT_TIMESTAMP) ORDER BY created_at ASC,id LIMIT $1;`,
      [limit],
    );
    return res.rows;
  }

  async getDeliverySummary() {
    // A single statement gives a consistent aggregate snapshot. Never expose
    // event IDs, identities, addresses, payloads or provider diagnostics here.
    const result = await this.db.query(`
      WITH backlog AS (
        SELECT count(*)::int AS "pending",
          count(*) FILTER (WHERE status='FAILED')::int AS "failed",
          count(*) FILTER (WHERE retry_count>=10)::int AS "exhausted",
          count(*) FILTER (WHERE retry_count<10 AND (next_attempt_at IS NULL OR next_attempt_at<=CURRENT_TIMESTAMP))::int AS "due",
          count(*) FILTER (WHERE retry_count<10 AND next_attempt_at>CURRENT_TIMESTAMP)::int AS "delayed",
          coalesce(max(greatest(0,extract(epoch FROM(CURRENT_TIMESTAMP-created_at)))),0)::double precision AS "oldestPendingAgeSeconds",
          coalesce(max(greatest(0,extract(epoch FROM(CURRENT_TIMESTAMP-coalesce(next_attempt_at,created_at)))))
            FILTER (WHERE retry_count<10 AND (next_attempt_at IS NULL OR next_attempt_at<=CURRENT_TIMESTAMP)),0)::double precision AS "oldestDueAgeSeconds"
        FROM audit_outbox WHERE status IN ('PENDING','FAILED')
      ), unresolved AS (
        SELECT count(*)::int AS "unresolvedOtpAttempts"
        FROM audit_outbox attempt
        WHERE attempt.action IN ('OTP_REQUEST_ATTEMPT','OTP_VERIFY_ATTEMPT')
          AND attempt.created_at<CURRENT_TIMESTAMP-INTERVAL '10 minutes'
          AND NOT EXISTS (
            SELECT 1 FROM audit_outbox outcome
            WHERE outcome.new_value->>'operationId'=attempt.entity_id::text
              AND outcome.action IN ('OTP_REQUEST_OUTCOME','OTP_VERIFY_OUTCOME','LOGIN')
          )
      ), push_dispatches AS MATERIALIZED (
        SELECT id,delivery_status,created_at FROM notification_dispatches
        WHERE channel='PUSH' AND delivery_status IN ('PENDING','PROCESSING','FAILED','RECONCILIATION_REQUIRED')
      ), push_devices AS (
        SELECT a.created_at,a.lease_expires_at,
          CASE WHEN a.status='UNKNOWN' THEN coalesce(o.outcome,'UNKNOWN') ELSE a.status END AS effective_status
        FROM push_dispatches d JOIN push_delivery_attempts a ON a.dispatch_id=d.id
        LEFT JOIN push_provider_observations o ON o.attempt_id=a.id AND o.claim_id=a.claim_id
      ), push_dispatch_summary AS (
        SELECT count(*) FILTER(WHERE delivery_status='PENDING')::int AS pending,
          count(*) FILTER(WHERE delivery_status='PROCESSING')::int AS processing,
          count(*) FILTER(WHERE delivery_status='FAILED')::int AS failed,
          count(*) FILTER(WHERE delivery_status='RECONCILIATION_REQUIRED')::int AS held,
          coalesce(max(greatest(0,extract(epoch FROM(CURRENT_TIMESTAMP-created_at))))
            FILTER(WHERE delivery_status='RECONCILIATION_REQUIRED'),0)::double precision AS oldest_held_age
        FROM push_dispatches
      ), push_device_summary AS (
        SELECT count(*) FILTER(WHERE effective_status='PLANNED')::int AS planned,
          count(*) FILTER(WHERE effective_status='SENDING' AND lease_expires_at>CURRENT_TIMESTAMP)::int AS in_flight,
          count(*) FILTER(WHERE effective_status='SENDING' AND lease_expires_at<=CURRENT_TIMESTAMP)::int AS expired,
          count(*) FILTER(WHERE effective_status='UNKNOWN')::int AS unknown,
          count(*) FILTER(WHERE effective_status='REJECTED')::int AS rejected,
          count(*) FILTER(WHERE effective_status IN ('ACCEPTED','SKIPPED','INVALID_TOKEN'))::int AS confirmed,
          coalesce(max(greatest(0,extract(epoch FROM(CURRENT_TIMESTAMP-created_at))))
            FILTER(WHERE effective_status IN ('UNKNOWN','REJECTED') OR
              (effective_status='SENDING' AND lease_expires_at<=CURRENT_TIMESTAMP)),0)::double precision AS oldest_unresolved_age
        FROM push_devices
      ), stale_events AS (
        SELECT coalesce(max(greatest(0,extract(epoch FROM(CURRENT_TIMESTAMP-audience_stale_since)))),0)::double precision AS "event_audience_stale_seconds"
        FROM calendar_events WHERE audience_stale_since IS NOT NULL
      ) SELECT backlog.*,unresolved.*,stale_events.*,jsonb_build_object(
        'acceptanceOnly',true,'pendingDispatches',p.pending,'processingDispatches',p.processing,
        'failedDispatches',p.failed,'heldDispatches',p.held,'oldestHeldDispatchAgeSeconds',p.oldest_held_age,
        'plannedDevices',v.planned,'inFlightDevices',v.in_flight,'expiredClaims',v.expired,
        'unknownDevices',v.unknown,'rejectedDevices',v.rejected,
        'confirmedDevicesAwaitingReconciliation',v.confirmed,'oldestUnresolvedDeviceAgeSeconds',v.oldest_unresolved_age
      ) AS "pushProvider" FROM backlog CROSS JOIN unresolved
        CROSS JOIN stale_events CROSS JOIN push_dispatch_summary p CROSS JOIN push_device_summary v`);
    return result.rows[0];
  }

  async findByEntityId(entityId: string): Promise<AuditOutboxRecord[]> {
    const res = await this.db.query<AuditOutboxRecord>(
      `SELECT * FROM audit_outbox WHERE entity_id = $1 ORDER BY created_at DESC;`,
      [entityId],
    );
    return res.rows;
  }

  async markProcessed(id: string, client?: any): Promise<void> {
    const query = `UPDATE audit_outbox SET status = 'PROCESSED', processed_at = CURRENT_TIMESTAMP WHERE id = $1;`;
    if (client) {
      await client.query(query, [id]);
    } else {
      await this.db.query(query, [id]);
    }
  }

  async markFailed(id: string, errorMessage: string, client?: any): Promise<void> {
    const query = `UPDATE audit_outbox SET status = 'FAILED',
      next_attempt_at = clock_timestamp() + make_interval(secs => LEAST(3600,30 * power(2,LEAST(retry_count,7)))::double precision),
      retry_count = LEAST(retry_count + 1,10), last_error = $2
      WHERE id = $1 AND status <> 'PROCESSED';`;
    if (client) {
      await client.query(query, [id, errorMessage]);
    } else {
      await this.db.query(query, [id, errorMessage]);
    }
  }

  /**
   * Process a single outbox entry inside an atomic transaction.
   * Locks the outbox row with SELECT ... FOR UPDATE, rechecks status to prevent
   * concurrent workers from double-processing, inserts into audit_logs, and marks
   * the entry PROCESSED within the same transaction.
   */
  async processOutboxEntry(
    entryId: string,
    auditRepo: AuditRepository,
    clientOverride?: any,
  ): Promise<boolean> {
    const runInTx = async (client: any): Promise<boolean> => {
      // 1. Lock and recheck the outbox row inside its processing transaction
      const lockRes = await client.query(
        `SELECT * FROM audit_outbox WHERE id = $1 FOR UPDATE;`,
        [entryId],
      );

      if (lockRes.rows.length === 0) {
        return false;
      }

      const lockedRow = lockRes.rows[0];

      // Recheck status: if another concurrent transaction already committed, skip cleanly
      if (lockedRow.status === 'PROCESSED') {
        this.logger.log(`Outbox entry ${entryId} already processed by concurrent transaction.`);
        return false;
      }

      // 2. Idempotency check: verify if an audit log for this outbox ID already exists
      const existing = await client.query(
        `SELECT id FROM audit_logs WHERE new_value->>'outboxId' = $1 LIMIT 1;`,
        [lockedRow.id],
      );

      if (existing.rows.length === 0) {
        const enrichedNewValue = {
          ...(typeof lockedRow.new_value === 'object' && lockedRow.new_value !== null ? lockedRow.new_value : {}),
          outboxId: lockedRow.id,
        };

        await auditRepo.appendAuditLog(
          lockedRow.action as AuditAction,
          lockedRow.entity_type,
          lockedRow.entity_id,
          lockedRow.actor_id || undefined,
          lockedRow.actor_role || undefined,
          lockedRow.old_value,
          enrichedNewValue,
          lockedRow.ip_address || undefined,
          lockedRow.user_agent || undefined,
          client,
        );
      } else {
        this.logger.log(`Skipping duplicate audit log for already processed outbox ID: ${lockedRow.id}`);
      }

      // 3. Atomically mark the outbox entry processed within the same transaction
      await this.markProcessed(lockedRow.id, client);
      return true;
    };

    if (clientOverride) {
      return runInTx(clientOverride);
    }
    return this.db.transaction(runInTx);
  }

  /**
   * Drain pending audit outbox entries into the immutable audit_logs table.
   * Concurrency-safe:
   * - Locks each outbox row with SELECT ... FOR UPDATE inside its processing transaction.
   * - Rechecks the locked row status to prevent concurrent workers from double-processing.
   * - Checks idempotency and atomically appends to audit_logs and marks the entry PROCESSED.
   * - Backed by database-enforced uniqueness on audit_logs(new_value->>'outboxId').
   */
  async processScheduledEntry(entryId:string,auditRepo:AuditRepository):Promise<'PROCESSED'|'FAILED'|'SKIPPED'> {
    return this.db.transaction(async client=>{
      const eligible=await client.query(`SELECT id FROM audit_outbox WHERE id=$1
        AND status IN ('PENDING','FAILED') AND retry_count<10
        AND (next_attempt_at IS NULL OR next_attempt_at<=CURRENT_TIMESTAMP) FOR UPDATE SKIP LOCKED`,[entryId]);
      if(!eligible.rows.length)return 'SKIPPED';
      // Keep the eligibility row locked while rolling back failed append work.
      // This prevents overlapping workers from consuming the same retry window.
      await client.query('SAVEPOINT audit_delivery');
      try {
        await this.processOutboxEntry(entryId,auditRepo,client);
        await client.query('RELEASE SAVEPOINT audit_delivery');
        return 'PROCESSED';
      } catch {
        await client.query('ROLLBACK TO SAVEPOINT audit_delivery');
        await this.markFailed(entryId,'AUDIT_DELIVERY_FAILED',client);
        await client.query('RELEASE SAVEPOINT audit_delivery');
        return 'FAILED';
      }
    });
  }

  async drainOutbox(auditRepo: AuditRepository,limit=100): Promise<{ processed: number; failed: number }> {
    if(!Number.isInteger(limit)||limit<1||limit>100)throw new RangeError('Audit delivery batch must be 1–100');
    let processed = 0;
    let failed = 0;

    try {
      const pending = await this.getPendingEntries(limit);
      for (const entry of pending) {
        try {
          const result = await this.processScheduledEntry(entry.id, auditRepo);
          if (result==='PROCESSED') {
            processed++;
          } else if(result==='FAILED') {failed++;this.logger.warn(`Audit delivery deferred for entry ${entry.id}`);}
        } catch {
          failed++;
          this.logger.warn(`Audit delivery transaction unavailable for entry ${entry.id}`);
        }
      }
    } catch {
      this.logger.error('Audit outbox selection unavailable; retained evidence will be retried');
      throw new Error('AUDIT_SELECTION_UNAVAILABLE');
    }

    return { processed, failed };
  }
}

