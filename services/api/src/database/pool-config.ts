import { readFileSync } from 'fs';
import type { ConnectionOptions } from 'tls';

/**
 * TLS and pool sizing for hosted Postgres (e.g. Supabase session pooler).
 * DB_SSL_CA_FILE: PEM CA bundle; enables verified TLS. Do not also put sslmode in
 *   DATABASE_URL, because pg lets the URL's sslmode override this option.
 * DB_POOL_MAX: free hosted poolers allow few connections (default 20).
 */
export function databaseSsl(env: NodeJS.ProcessEnv = process.env,
  read: (path: string) => string = p => readFileSync(p, 'utf8')): ConnectionOptions | undefined {
  const caFile = env.DB_SSL_CA_FILE?.trim();
  if (!caFile) return undefined;
  if (env.DATABASE_URL && /[?&]sslmode=/i.test(env.DATABASE_URL)) {
    throw new Error('Remove sslmode from DATABASE_URL when DB_SSL_CA_FILE is set');
  }
  const ca = read(caFile);
  if (!ca.includes('BEGIN CERTIFICATE')) throw new Error('DB_SSL_CA_FILE must contain a PEM certificate');
  return { ca, rejectUnauthorized: true };
}

export function databasePoolMax(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.DB_POOL_MAX;
  if (raw === undefined || raw === '') return 20;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 2 || value > 100) throw new Error('DB_POOL_MAX must be an integer from 2 to 100');
  return value;
}
