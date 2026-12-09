import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { runsBackgroundJobs } from '../platform/runtime/process-role';
import { DatabaseService } from './database.service';
import { NAME_KEY_VERSION, personNameKeyColumns } from './repositories/name-keys';

const BACKFILL_INTERVAL_MS = 5 * 60 * 1000;
const BACKFILL_TICK_BATCH_SIZE = 500;

/**
 * Fills person_names.name_key / phonetic_key (migration 084) for rows that have none or an older translit
 * version. Batched, idempotent and safe to run on several workers at once (FOR UPDATE SKIP LOCKED): a row
 * leaves the work set as soon as it carries the current version. It also picks up rows written by code that
 * does not compute keys itself, both at startup and via a periodic worker tick. Logs counts only, never names.
 */
@Injectable()
export class NameKeyBackfillService implements OnModuleInit, OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(NameKeyBackfillService.name);
  private timer?: NodeJS.Timeout;
  private running?: Promise<number>;

  constructor(private readonly db: DatabaseService) {}

  onModuleInit(): void {
    if (process.env.NODE_ENV === 'test' || !runsBackgroundJobs() || this.db?.getIsMemoryDb?.()) return;
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = this.tick()
        .catch((err: unknown) => {
          this.logger.error(`Name key backfill tick failed: ${err instanceof Error ? err.message : 'unknown error'}`);
          return 0;
        })
        .finally(() => {
          this.running = undefined;
        });
    }, BACKFILL_INTERVAL_MS);
    this.timer.unref();
  }

  onApplicationBootstrap(): void {
    if (process.env.NODE_ENV === 'test' || !runsBackgroundJobs() || this.db.getIsMemoryDb()) return;
    void this.backfillAll().catch((err: unknown) =>
      this.logger.error(`Name key backfill failed: ${err instanceof Error ? err.message : 'unknown error'}`),
    );
  }

  async onModuleDestroy(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    await this.running;
  }

  /** Processes one bounded batch (for periodic background ticks and direct test invocation). */
  async tick(limit = BACKFILL_TICK_BATCH_SIZE): Promise<number> {
    if (this.db.getIsMemoryDb()) return 0;
    const updated = await this.backfillBatch(limit);
    if (updated > 0) this.logger.log(`Name key backfill tick updated ${updated} rows`);
    return updated;
  }

  /** Processes at most `limit` rows and returns how many were updated. */
  async backfillBatch(limit = 500): Promise<number> {
    const batch = Math.min(5000, Math.max(1, Math.floor(limit)));
    return this.db.transaction(async (client) => {
      const pending = await client.query<{ id: string; full_name: string }>(
        `SELECT id, full_name FROM person_names
          WHERE name_key_version IS DISTINCT FROM $1
          ORDER BY id
          LIMIT $2
          FOR UPDATE SKIP LOCKED`,
        [NAME_KEY_VERSION, batch],
      );
      if (pending.rows.length === 0) return 0;
      const ids: string[] = [];
      const nameKeys: Array<string | null> = [];
      const phoneticKeys: Array<string | null> = [];
      for (const row of pending.rows) {
        const keys = personNameKeyColumns(row.full_name);
        ids.push(row.id);
        nameKeys.push(keys.nameKey);
        phoneticKeys.push(keys.phoneticKey);
      }
      await client.query(
        `UPDATE person_names AS n
            SET name_key = v.name_key, phonetic_key = v.phonetic_key, name_key_version = $1
           FROM unnest($2::uuid[], $3::text[], $4::text[]) AS v(id, name_key, phonetic_key)
          WHERE n.id = v.id`,
        [NAME_KEY_VERSION, ids, nameKeys, phoneticKeys],
      );
      return ids.length;
    });
  }

  /** Runs batches until nothing is left (or `maxBatches` is reached). Returns the total updated. */
  async backfillAll(batchSize = 500, maxBatches = Number.POSITIVE_INFINITY): Promise<number> {
    let total = 0;
    for (let i = 0; i < maxBatches; i += 1) {
      const updated = await this.backfillBatch(batchSize);
      total += updated;
      if (updated === 0) break;
    }
    if (total > 0) this.logger.log(`Name key backfill updated ${total} rows`);
    return total;
  }
}
