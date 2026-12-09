import { NestFactory } from '@nestjs/core';
import { AppModule } from '../../../app.module';
import { AccessInviteImportService } from './access-invite-import.service';

/**
 * One-off ops entrypoint to import AUTH_EMAIL_PILOT_ALLOWLIST into access_invites.
 * Outputs aggregate counts only; never prints addresses or secrets.
 */
export async function runImportAccessInvites(): Promise<void> {
  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  try {
    const raw = process.env.AUTH_EMAIL_PILOT_ALLOWLIST ?? '';
    const entries = raw.split(',');
    const importer = app.get(AccessInviteImportService);
    const summary = await importer.importAllowlist(entries, 'AUTH_EMAIL_PILOT_ALLOWLIST');
    console.log(JSON.stringify(summary));
  } finally {
    await app.close();
  }
}

if (require.main === module) {
  runImportAccessInvites().catch(() => {
    console.error('Access invite import failed');
    process.exit(1);
  });
}
