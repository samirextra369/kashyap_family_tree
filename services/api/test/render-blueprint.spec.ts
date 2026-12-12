import { readFileSync } from 'fs';
import { join } from 'path';
import { loadAppConfig } from '../src/platform/config/app-config';
import { MediaStorageService } from '../src/media/media-storage.service';

/**
 * The free Render staging Blueprint (render.yaml) must boot in production mode: every env var it sets,
 * plus fictional stand-ins for the secrets the owner types into Render, must pass the real startup checks.
 */
function blueprintEnv(): Record<string, string> {
  const text = readFileSync(join(__dirname, '../../../render.yaml'), 'utf8');
  const env: Record<string, string> = {};
  let key: string | undefined;
  for (const line of text.split('\n')) {
    const k = line.match(/^\s*- key: (\S+)\s*$/);
    if (k) { key = k[1]; continue; }
    const v = line.match(/^\s*value: "?([^"]*)"?\s*$/);
    if (key && v) { env[key] = v[1]; key = undefined; continue; }
    if (key && /^\s*generateValue: true\s*$/.test(line)) { env[key] = 'g'.repeat(44); key = undefined; continue; }
    if (key && /^\s*sync: false\s*$/.test(line)) { env[key] = `__owner_${key}__`; key = undefined; }
  }
  return env;
}

const OWNER_VALUES: Record<string, string> = {
  DATABASE_URL: 'postgresql://fictional:fictional@pooler.example.invalid:5432/postgres?uselibpqcompat=true&sslmode=require',
  REDIS_URL: 'rediss://default:fictional@redis.example.invalid:6379',
  RESEND_API_KEY: 'fictional-key',
  EMAIL_SENDER: 'Fictional <no-reply@example.invalid>',
  AUTH_EMAIL_PILOT_ALLOWLIST: 'tester@example.invalid',
  MEDIA_S3_ENDPOINT: 'https://s3.example.invalid',
  MEDIA_S3_BUCKET: 'kashyap-staging-media',
  MEDIA_S3_REGION: 'auto',
  AWS_ACCESS_KEY_ID: 'fictional',
  AWS_SECRET_ACCESS_KEY: 'fictional',
};

describe('Render free staging Blueprint', () => {
  const raw = blueprintEnv();
  const env = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, v.startsWith('__owner_') ? OWNER_VALUES[k] ?? 'missing' : v]));

  it('lists only owner secrets the test knows about, and keeps decision-gated switches off', () => {
    const ownerKeys = Object.entries(raw).filter(([, v]) => v.startsWith('__owner_')).map(([k]) => k).sort();
    expect(ownerKeys).toEqual(Object.keys(OWNER_VALUES).sort());
    expect(env).toMatchObject({
      NODE_ENV: 'production', AUTH_DEV_LOGIN_ENABLED: 'false', SEED_ADMINS: 'false', MEDIA_STORAGE_BACKEND: 's3',
      CHAT_BREAK_GLASS_ENABLED: 'false', RETENTION_PURGE_ENABLED: 'false', COMMUNITY_REELS_ENABLED: 'false',
      IMPORT_PROMOTION_ENABLED: 'false', COMMUNITY_REACTION_TYPE: 'like', COMMUNITY_REACTION_COUNTS_PUBLIC: 'false',
    });
  });

  it('does not set DB_SSL_CA_FILE (staging uses sslmode in DATABASE_URL; both together refuse to start)', () => {
    expect(raw).not.toHaveProperty('DB_SSL_CA_FILE');
  });

  it('passes the production config checks', () => {
    const config = loadAppConfig(env as NodeJS.ProcessEnv);
    expect(config).toMatchObject({ nodeEnv: 'production', deployed: true });
  });

  it('passes the production media storage checks', () => {
    const saved = { ...process.env };
    try {
      Object.assign(process.env, env);
      expect(() => new MediaStorageService()).not.toThrow();
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  });
});
