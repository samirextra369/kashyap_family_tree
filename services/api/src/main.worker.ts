import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { processRole } from './platform/runtime/process-role';

/**
 * Worker entry point (backlog E0-3): runs the background loops with no HTTP server.
 * Start with `node dist/main.worker.js` (ROLE defaults to worker here).
 */
async function bootstrap() {
  const logger = new Logger('Worker');
  process.env.ROLE ??= 'worker';
  if (processRole() !== 'worker') {
    throw new Error('main.worker must run with ROLE=worker; use main.js for ROLE=api or ROLE=all');
  }
  // Imported after ROLE is fixed so every provider sees the worker role.
  const { AppModule } = await import('./app.module');
  const app = await NestFactory.createApplicationContext(AppModule);
  app.enableShutdownHooks(['SIGINT', 'SIGTERM']);
  logger.log('Background worker running (no HTTP). Stop with SIGTERM or Ctrl+C.');
}
bootstrap();
