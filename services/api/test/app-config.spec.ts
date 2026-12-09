import { ConfigValidationError, loadAppConfig } from '../src/platform/config/app-config';

const S = 'x'.repeat(32);
const deployed = (NODE_ENV: string, extra: Record<string, string> = {}) =>
  ({ NODE_ENV, JWT_SECRET: S, DATABASE_URL: 'postgresql://u:p@db.example:5432/app', REDIS_URL: 'rediss://u:p@r.example:6379', ...extra });
const problems = (env: NodeJS.ProcessEnv): string[] => {
  try { loadAppConfig(env); return []; } catch (e) { return (e as ConfigValidationError).problems; }
};

describe('Typed app config (E0-2)', () => {
  it('provides safe defaults for local development', () => {
    expect(loadAppConfig({})).toMatchObject({ nodeEnv: 'development', deployed: false, port: 3000, trustProxy: false,
      minAppVersion: '0.0.0', throttle: { limit: 300, ttlMs: 60000 }, devLoginEnabled: false, devHeuristicOnlyScan: false });
  });
  it('accepts a semantic MIN_APP_VERSION and defaults to 0.0.0', () => {
    expect(loadAppConfig({}).minAppVersion).toBe('0.0.0');
    expect(loadAppConfig({ MIN_APP_VERSION: '1.4.2' }).minAppVersion).toBe('1.4.2');
    expect(loadAppConfig({ MIN_APP_VERSION: '2.0.0-beta.1+build.5' }).minAppVersion).toBe('2.0.0-beta.1+build.5');
  });
  it('rejects a non-semver MIN_APP_VERSION at boot', () => {
    for (const value of ['v1.2.3', '1.2', '1.2.3.4', '01.2.3', 'latest']) {
      expect(problems({ MIN_APP_VERSION: value })).toEqual([expect.stringContaining('MIN_APP_VERSION')]);
    }
  });
  it('keeps test runs effectively unthrottled unless a limit is set', () => {
    expect(loadAppConfig({ NODE_ENV: 'test' }).throttle.limit).toBe(1_000_000);
    expect(loadAppConfig({ NODE_ENV: 'test', THROTTLE_LIMIT: '2' }).throttle.limit).toBe(2);
  });
  it('parses typed values', () => {
    expect(loadAppConfig({ PORT: '8080', TRUST_PROXY: '1', CORS_ORIGINS: 'https://a.example, https://b.example' }))
      .toMatchObject({ port: 8080, trustProxy: 1, corsOrigins: ['https://a.example', 'https://b.example'] });
  });
  it('requires a strong JWT secret in staging too, not only production', () => {
    for (const env of ['staging', 'production']) {
      expect(problems(deployed(env, { JWT_SECRET: '' }))).toEqual([expect.stringContaining('JWT_SECRET is required')]);
      expect(problems(deployed(env))).toEqual([]);
    }
  });
  it('rejects unsafe flags and missing database config when deployed', () => {
    const p = problems({ NODE_ENV: 'production', JWT_SECRET: S, USE_PG_MEM: 'true', SIMULATE_SCANNER_FAILURE: 'true' });
    expect(p).toEqual(expect.arrayContaining([
      'USE_PG_MEM is not allowed in production', 'SIMULATE_SCANNER_FAILURE is not allowed in production',
      expect.stringContaining('DATABASE_URL'),
    ]));
  });
  it('rejects dev-only switches outside development', () => {
    expect(problems(deployed('production', { AUTH_DEV_LOGIN_ENABLED: 'true', MALWARE_SCAN_DEV_HEURISTIC_ONLY: 'true' })))
      .toEqual([expect.stringContaining('AUTH_DEV_LOGIN_ENABLED'), expect.stringContaining('MALWARE_SCAN_DEV_HEURISTIC_ONLY')]);
  });
  it('reports every typo at once and never echoes values', () => {
    const p = problems({ NODE_ENV: 'prod', PORT: 'eighty', USE_PG_MEM: 'yes', CORS_ORIGINS: 'https://a.example/path',
      DATABASE_URL: 'mysql://user:hunter2@h/db', THROTTLE_LIMIT: '0', REDIS_URL: 'http://x' });
    expect(p.length).toBeGreaterThanOrEqual(7);
    expect(p.join(' ')).not.toMatch(/hunter2|eighty|prod\b|yes/);
  });
  it('IAM-08: minimum age enforcement defaults off at 16 and validates its inputs', () => {
    expect(loadAppConfig({}).minAge).toEqual({ enforcementEnabled: false, years: 16 });
    expect(loadAppConfig({ MIN_AGE_ENFORCEMENT_ENABLED: 'true', MIN_AGE_YEARS: '18' }).minAge).toEqual({ enforcementEnabled: true, years: 18 });
    expect(problems({ MIN_AGE_YEARS: '12' }).join()).toContain('MIN_AGE_YEARS');
    expect(problems({ MIN_AGE_YEARS: '22' }).join()).toContain('MIN_AGE_YEARS');
    expect(problems({ MIN_AGE_ENFORCEMENT_ENABLED: 'yes' }).join()).toContain('MIN_AGE_ENFORCEMENT_ENABLED');
  });
  it('IAM-09: access invite enforcement defaults off and requires a 32+ char ACCESS_INVITE_HASH_KEY when on', () => {
    expect(loadAppConfig({}).auth.accessInvites).toEqual({ enforced: false, hashKey: '' });
    expect(problems({ AUTH_ACCESS_INVITES_ENFORCED: 'true' }).join()).toContain('ACCESS_INVITE_HASH_KEY');
    expect(problems({ AUTH_ACCESS_INVITES_ENFORCED: 'true', ACCESS_INVITE_HASH_KEY: 'short' }).join()).toContain('ACCESS_INVITE_HASH_KEY');
    expect(problems({ AUTH_ACCESS_INVITES_ENFORCED: 'yes' }).join()).toContain('AUTH_ACCESS_INVITES_ENFORCED');
    expect(loadAppConfig({ AUTH_ACCESS_INVITES_ENFORCED: 'true', ACCESS_INVITE_HASH_KEY: S }).auth.accessInvites).toEqual({
      enforced: true,
      hashKey: S,
    });
  });
  it('E4-7 / D-12: calendar reminder edge cases switch defaults off and rejects invalid values', () => {
    expect(loadAppConfig({}).calendar).toEqual({ reminderEdgesEnabled: false });
    expect(loadAppConfig({ CALENDAR_REMINDER_EDGES_ENABLED: 'true' }).calendar).toEqual({ reminderEdgesEnabled: true });
    expect(loadAppConfig({ CALENDAR_REMINDER_EDGES_ENABLED: 'false' }).calendar).toEqual({ reminderEdgesEnabled: false });
    expect(problems({ CALENDAR_REMINDER_EDGES_ENABLED: 'yes' }).join()).toContain('CALENDAR_REMINDER_EDGES_ENABLED');
  });
});
