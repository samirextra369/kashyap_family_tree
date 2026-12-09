import { NestFactory } from '@nestjs/core';
import { AppModule } from '../app.module';
import { NameKeyBackfillService } from './name-key-backfill.service';

/** Manual run of the person_names key backfill: `pnpm --filter @kashyap/api backfill:name-keys`. */
async function main(): Promise<void> {
  const app = await NestFactory.createApplicationContext(AppModule);
  try {
    const updated = await app.get(NameKeyBackfillService).backfillAll();
    console.log(`name keys updated: ${updated}`);
  } finally {
    await app.close();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : 'backfill failed');
  process.exit(1);
});
