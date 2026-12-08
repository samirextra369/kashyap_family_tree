import { resolveRedisTarget } from '../src/redis/redis-connection';
import { databasePoolMax, databaseSsl } from '../src/database/pool-config';

const PEM = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n';

describe('Hosted Redis (Upstash) connection target', () => {
  it('keeps host/port/password behaviour when REDIS_URL is absent', () => {
    expect(resolveRedisTarget({ REDIS_HOST: 'r.local', REDIS_PORT: '6380', REDIS_PASSWORD: 'x' }))
      .toEqual({ host: 'r.local', port: 6380, password: 'x', display: 'r.local:6380' });
  });
  it('uses a rediss:// URL and never exposes credentials in the display string', () => {
    const t = resolveRedisTarget({ REDIS_URL: 'rediss://default:s3cret@fictional-1.upstash.io:6379' });
    expect(t).toMatchObject({ url: 'rediss://default:s3cret@fictional-1.upstash.io:6379' });
    expect(t.display).toBe('tls fictional-1.upstash.io:6379');
    expect(t.display).not.toContain('s3cret');
  });
  it('rejects other schemes and malformed URLs', () => {
    expect(() => resolveRedisTarget({ REDIS_URL: 'http://x:1' })).toThrow('redis:// or rediss://');
    expect(() => resolveRedisTarget({ REDIS_URL: 'not a url' })).toThrow('not a valid URL');
  });
  it('requires TLS for remote Redis in production and staging', () => {
    for (const NODE_ENV of ['production', 'staging']) {
      expect(() => resolveRedisTarget({ NODE_ENV, REDIS_URL: 'redis://u:p@remote.example:6379' })).toThrow('rediss://');
      expect(resolveRedisTarget({ NODE_ENV, REDIS_URL: 'redis://localhost:6379' }).display).toBe('localhost:6379');
    }
  });
});

describe('Hosted Postgres (Supabase) TLS and pool size', () => {
  it('leaves TLS off unless a CA file is configured', () => {
    expect(databaseSsl({})).toBeUndefined();
  });
  it('verifies the server certificate against the configured CA', () => {
    expect(databaseSsl({ DB_SSL_CA_FILE: '/ca.pem' }, () => PEM)).toEqual({ ca: PEM, rejectUnauthorized: true });
  });
  it('refuses a URL sslmode that would silently override the CA option', () => {
    expect(() => databaseSsl({ DB_SSL_CA_FILE: '/ca.pem', DATABASE_URL: 'postgresql://u:p@h:5432/db?sslmode=require' }, () => PEM))
      .toThrow('Remove sslmode');
  });
  it('rejects a CA file that is not PEM', () => {
    expect(() => databaseSsl({ DB_SSL_CA_FILE: '/ca.pem' }, () => 'junk')).toThrow('PEM');
  });
  it('defaults the pool to 20 and validates DB_POOL_MAX', () => {
    expect(databasePoolMax({})).toBe(20);
    expect(databasePoolMax({ DB_POOL_MAX: '8' })).toBe(8);
    for (const bad of ['1', '101', '4.5', 'x']) expect(() => databasePoolMax({ DB_POOL_MAX: bad })).toThrow('DB_POOL_MAX');
  });
});
