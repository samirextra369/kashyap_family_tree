import { BadRequestException, Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { AnalyticsDailyCountDto, AnalyticsDailySummaryDto, AnalyticsEventName, AnalyticsEventPropertiesMap } from '@kashyap/contracts';
import { DatabaseService } from '../../database/database.service';
import { APP_CONFIG, AppConfig } from '../../platform/config/app-config';
import { runsBackgroundJobs } from '../../platform/runtime/process-role';
import { MinorPolicyService, todayInNepal } from '../profile';
import { computeAnalyticsActorKey, validateAnalyticsEvent } from './analytics.schemas';

const PURGE_BATCH_SIZE = 1000;
const PURGE_MAX_BATCHES_PER_TICK = 10;
const PURGE_INTERVAL_MS = 6 * 3600 * 1000;
const ISO_DAY_REGEX = /^\d{4}-\d{2}-\d{2}$/;

export interface AnalyticsQueryable {
  query(sql: string, params?: unknown[]): Promise<{ rowCount?: number | null }>;
}

function shiftIsoDay(isoDay: string, deltaDays: number): string {
  const base = new Date(`${isoDay}T00:00:00.000Z`);
  base.setUTCDate(base.getUTCDate() + deltaDays);
  return base.toISOString().slice(0, 10);
}

@Injectable()
export class AnalyticsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AnalyticsService.name);
  private readonly pending = new Set<Promise<void>>();
  private purgeTimer?: NodeJS.Timeout;
  private purgeWork?: Promise<number>;

  constructor(
    private readonly db: DatabaseService,
    @Inject(APP_CONFIG) private readonly appConfig: AppConfig,
    @Optional() private readonly minorPolicy?: MinorPolicyService,
    @Optional() private readonly moduleRef?: ModuleRef,
  ) {}

  private resolveMinorPolicy(): MinorPolicyService | undefined {
    if (this.minorPolicy) return this.minorPolicy;
    try {
      return this.moduleRef?.get(MinorPolicyService, { strict: false });
    } catch {
      return undefined;
    }
  }

  async onModuleInit(): Promise<void> {
    if (process.env.NODE_ENV !== 'test' && runsBackgroundJobs()) {
      this.purgeTimer = setInterval(() => {
        if (!this.purgeWork) {
          this.purgeWork = this.purgeExpired()
            .catch(() => {
              this.logger.warn('ANALYTICS_PURGE_UNAVAILABLE');
              return 0;
            })
            .finally(() => {
              this.purgeWork = undefined;
            });
        }
      }, PURGE_INTERVAL_MS);
      this.purgeTimer.unref();
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.purgeTimer) {
      clearInterval(this.purgeTimer);
      this.purgeTimer = undefined;
    }
    if (this.purgeWork) {
      await this.purgeWork;
    }
    await this.flush();
  }

  /**
   * Best-effort, post-commit analytics recorder. Never throws, never blocks the caller,
   * drops events when ANALYTICS_ENABLED=false, actor is a minor, or actor opted out,
   * and hashes user IDs via HMAC-SHA256.
   */
  record<K extends AnalyticsEventName>(
    eventName: K,
    userId: string | null,
    properties: AnalyticsEventPropertiesMap[K],
  ): void {
    if (!this.appConfig.analytics.enabled) return;

    let validated: AnalyticsEventPropertiesMap[K];
    try {
      validated = validateAnalyticsEvent(eventName, properties);
    } catch {
      this.logger.warn('ANALYTICS_EVENT_INVALID');
      return;
    }

    const task = this.persist(eventName, userId, validated).finally(() => {
      this.pending.delete(task);
    });
    this.pending.add(task);
  }

  private async persist<K extends AnalyticsEventName>(
    eventName: K,
    userId: string | null,
    properties: AnalyticsEventPropertiesMap[K],
  ): Promise<void> {
    try {
      let actorKey: string | null = null;
      if (userId) {
        // Fail closed: without the minor policy we cannot prove the actor is an adult.
        const minorPolicy = this.resolveMinorPolicy();
        if (!minorPolicy || (await minorPolicy.isKnownMinor(userId))) {
          return;
        }
        const optOutRes = await this.db.query<{ analytics_opt_out: boolean }>(
          'SELECT analytics_opt_out FROM user_accounts WHERE id = $1 AND deleted_at IS NULL',
          [userId],
        );
        if (optOutRes.rows[0]?.analytics_opt_out !== false) {
          return;
        }
        const hashKey = this.appConfig.analytics.hashKey;
        if (!hashKey || hashKey.length < 32) {
          return;
        }
        actorKey = computeAnalyticsActorKey(userId, hashKey);
      }

      await this.db.query(
        'INSERT INTO analytics_events (event_name, actor_key, properties) VALUES ($1, $2, $3::jsonb)',
        [eventName, actorKey, JSON.stringify(properties)],
      );
    } catch {
      this.logger.warn('ANALYTICS_RECORD_UNAVAILABLE');
    }
  }

  async deleteAccountEvents(userId: string, client?: AnalyticsQueryable): Promise<number> {
    const hashKey = this.appConfig?.analytics?.hashKey;
    if (!hashKey || hashKey.length < 32) {
      return 0;
    }
    const actorKey = computeAnalyticsActorKey(userId, hashKey);
    const runner = client ?? this.db;
    const result = await runner.query(
      'DELETE FROM analytics_events WHERE actor_key = $1',
      [actorKey],
    );
    return result.rowCount ?? 0;
  }

  async flush(): Promise<void> {
    while (this.pending.size > 0) {
      await Promise.all([...this.pending]);
    }
  }

  async purgeExpired(now: Date = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - this.appConfig.analytics.retentionDays * 86_400_000).toISOString();
    let totalDeleted = 0;

    for (let batch = 0; batch < PURGE_MAX_BATCHES_PER_TICK; batch++) {
      const result = await this.db.query(
        `DELETE FROM analytics_events
         WHERE id IN (
           SELECT id FROM analytics_events
           WHERE occurred_at < $1::timestamptz
           ORDER BY occurred_at ASC
           LIMIT $2
         )`,
        [cutoff, PURGE_BATCH_SIZE],
      );
      const deleted = result.rowCount ?? 0;
      totalDeleted += deleted;
      if (deleted < PURGE_BATCH_SIZE) break;
    }

    return totalDeleted;
  }

  async dailySummary(fromRaw?: string, toRaw?: string): Promise<AnalyticsDailySummaryDto> {
    const todayNpt = todayInNepal();
    const to = toRaw ?? todayNpt;
    const from = fromRaw ?? shiftIsoDay(to, -29);

    if (!ISO_DAY_REGEX.test(from) || !ISO_DAY_REGEX.test(to) || from > to) {
      throw new BadRequestException('Provide valid YYYY-MM-DD from/to dates with from <= to');
    }
    const maxRangeMs = this.appConfig.analytics.retentionDays * 86_400_000;
    if (Date.parse(`${to}T00:00:00.000Z`) - Date.parse(`${from}T00:00:00.000Z`) > maxRangeMs) {
      throw new BadRequestException('Requested analytics date range exceeds retention window');
    }

    const res = await this.db.query<{ day: string; event_name: AnalyticsEventName; count: number }>(
      `SELECT to_char((occurred_at AT TIME ZONE 'Asia/Kathmandu')::date, 'YYYY-MM-DD') AS day,
              event_name,
              COUNT(*)::int AS count
       FROM analytics_events
       WHERE (occurred_at AT TIME ZONE 'Asia/Kathmandu')::date >= $1::date
         AND (occurred_at AT TIME ZONE 'Asia/Kathmandu')::date <= $2::date
       GROUP BY 1, 2
       ORDER BY 1 DESC, 2 ASC`,
      [from, to],
    );

    const items: AnalyticsDailyCountDto[] = res.rows.map((row) => ({
      day: row.day,
      eventName: row.event_name,
      count: Number(row.count),
    }));

    return {
      timezone: 'Asia/Kathmandu',
      from,
      to,
      items,
    };
  }
}
