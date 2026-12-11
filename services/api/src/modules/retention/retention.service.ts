import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { DatabaseService } from '../../database/database.service';
import { APP_CONFIG, AppConfig } from '../../platform/config/app-config';
import { runsBackgroundJobs } from '../../platform/runtime/process-role';
import { countGaps, purgeGaps } from './retention.gaps';
import { countChatDeletion, purgeChatDeletion } from './retention.chat-deletion';
import { countEvidence, purgeEvidence } from './retention.evidence';
import { RETENTION_CATEGORIES, RetentionCategory } from './retention.categories';

const BATCH_SIZE = 500;
const MAX_BATCHES_PER_CATEGORY = 10;
const INTERVAL_MS = 6 * 3600 * 1000;

export type RetentionCounts = Record<string, number>;
export interface RetentionRunDto { mode: 'dry_run' | 'purge'; counts: RetentionCounts; ranAt: string }
export interface RetentionStatusDto { purgeEnabled: boolean; lastDryRun: RetentionRunDto | null; lastPurge: RetentionRunDto | null }

/**
 * Worker-only retention jobs (doc 19 section 2). With RETENTION_PURGE_ENABLED off (default) a tick only counts rows
 * past their period per category and records the counts. With it on, each category is purged in bounded batches.
 * Logs and stored history carry category names and counts only.
 */
@Injectable()
export class RetentionService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RetentionService.name);
  private timer?: NodeJS.Timeout;
  private running?: Promise<unknown>;

  constructor(
    private readonly db: DatabaseService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  onModuleInit(): void {
    if (process.env.NODE_ENV === 'test' || !runsBackgroundJobs() || this.db.getIsMemoryDb?.()) return;
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = this.tick()
        .catch(() => this.logger.warn('RETENTION_TICK_FAILED'))
        .finally(() => { this.running = undefined; });
    }, INTERVAL_MS);
    this.timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.running;
  }

  /** One scheduled run: purge when enabled, otherwise a counts-only dry run. */
  async tick(now: Date = new Date()): Promise<RetentionCounts> {
    return this.config.retention.purgeEnabled ? this.purge(now) : this.dryRun(now);
  }

  async dryRun(now: Date = new Date()): Promise<RetentionCounts> {
    const counts: RetentionCounts = {};
    for (const cat of RETENTION_CATEGORIES) counts[cat.key] = await this.count(cat, now);
    Object.assign(counts, await countGaps(this.db, now));
    Object.assign(counts, await countChatDeletion(this.db, now));
    Object.assign(counts, await countEvidence(this.db, now));
    await this.record('dry_run', counts);
    this.logger.log(`Retention dry run: ${this.summary(counts)}`);
    return counts;
  }

  async purge(now: Date = new Date()): Promise<RetentionCounts> {
    const counts: RetentionCounts = {};
    for (const cat of RETENTION_CATEGORIES) counts[cat.key] = await this.purgeCategory(cat, now);
    Object.assign(counts, await purgeGaps(this.db, now));
    Object.assign(counts, await purgeChatDeletion(this.db, now));
    Object.assign(counts, await purgeEvidence(this.db, now));
    await this.record('purge', counts);
    this.logger.log(`Retention purge: ${this.summary(counts)}`);
    return counts;
  }

  async status(): Promise<RetentionStatusDto> {
    const latest = async (mode: 'dry_run' | 'purge'): Promise<RetentionRunDto | null> => {
      const r = await this.db.query<{ counts: RetentionCounts; created_at: Date }>(
        'SELECT counts, created_at FROM retention_runs WHERE mode = $1 ORDER BY created_at DESC LIMIT 1', [mode]);
      const row = r.rows[0];
      return row ? { mode, counts: row.counts, ranAt: new Date(row.created_at).toISOString() } : null;
    };
    return { purgeEnabled: this.config.retention.purgeEnabled, lastDryRun: await latest('dry_run'), lastPurge: await latest('purge') };
  }

  private async count(cat: RetentionCategory, now: Date): Promise<number> {
    const r = await this.db.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${cat.table} WHERE ${cat.where}`, [now.toISOString()]);
    return Number(r.rows[0]?.n ?? 0);
  }

  private async purgeCategory(cat: RetentionCategory, now: Date): Promise<number> {
    const pick = `SELECT ${cat.pk} FROM ${cat.table} WHERE ${cat.where} ORDER BY ${cat.pk} LIMIT $2 FOR UPDATE SKIP LOCKED`;
    const sql = cat.set
      ? `UPDATE ${cat.table} SET ${cat.set} WHERE ${cat.pk} IN (${pick})`
      : `DELETE FROM ${cat.table} WHERE ${cat.pk} IN (${pick})`;
    let total = 0;
    for (let batch = 0; batch < MAX_BATCHES_PER_CATEGORY; batch++) {
      const res = await this.db.query(sql, [now.toISOString(), BATCH_SIZE]);
      const n = res.rowCount ?? 0;
      total += n;
      if (n < BATCH_SIZE) break;
    }
    return total;
  }

  private async record(mode: 'dry_run' | 'purge', counts: RetentionCounts): Promise<void> {
    await this.db.query('INSERT INTO retention_runs(mode, counts) VALUES ($1, $2::jsonb)', [mode, JSON.stringify(counts)]);
  }

  private summary(counts: RetentionCounts): string {
    return Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(' ');
  }
}
