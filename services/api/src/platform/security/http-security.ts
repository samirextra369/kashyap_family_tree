import type { INestApplication } from '@nestjs/common';
import helmet from 'helmet';
import type { AppConfig } from '../config/app-config';

/**
 * Baseline HTTP hardening (backlog E0-2): security headers via helmet and proxy trust.
 * The API serves JSON plus signed media URLs used by the admin web on another origin,
 * so CSP is left to the web apps and resources may be loaded cross-origin.
 */
export function applyHttpSecurity(app: INestApplication, config: AppConfig): void {
  const http = app.getHttpAdapter().getInstance();
  if (typeof http.set === 'function') http.set('trust proxy', config.trustProxy);
  app.use(helmet({
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    hsts: config.deployed ? { maxAge: 15552000, includeSubDomains: true } : false,
  }));
}
