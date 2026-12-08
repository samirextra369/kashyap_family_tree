/**
 * Resolves the Redis connection target. REDIS_URL (redis:// or rediss://) wins over
 * REDIS_HOST/REDIS_PORT/REDIS_PASSWORD so TLS-only hosted Redis (e.g. Upstash) works.
 * `display` is safe to log: it never contains credentials.
 */
export type RedisTarget =
  | { url: string; display: string }
  | { host: string; port: number; password?: string; display: string };

export function resolveRedisTarget(env: NodeJS.ProcessEnv = process.env): RedisTarget {
  const raw = env.REDIS_URL?.trim();
  if (!raw) {
    const host = env.REDIS_HOST || '127.0.0.1';
    const port = parseInt(env.REDIS_PORT || '6379', 10);
    return { host, port, password: env.REDIS_PASSWORD || undefined, display: `${host}:${port}` };
  }
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error('REDIS_URL is not a valid URL'); }
  if (url.protocol !== 'redis:' && url.protocol !== 'rediss:') throw new Error('REDIS_URL must use redis:// or rediss://');
  const local = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname);
  if (url.protocol === 'redis:' && !local && ['production', 'staging'].includes(env.NODE_ENV || '')) {
    throw new Error('REDIS_URL must use rediss:// (TLS) for remote Redis in production and staging');
  }
  const port = url.port || '6379';
  return { url: raw, display: `${url.protocol === 'rediss:' ? 'tls ' : ''}${url.hostname}:${port}` };
}
