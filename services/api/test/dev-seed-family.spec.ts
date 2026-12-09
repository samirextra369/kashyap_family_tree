import { assertDatabaseUrl, assertDevelopmentEnvironment } from '../scripts/seed-dev-family';

describe('seed-dev-family guards (Phase 0 dev tooling)', () => {
  it('refuses to run outside development', () => {
    for (const nodeEnv of ['production', 'staging', 'test', '', undefined]) {
      expect(() => assertDevelopmentEnvironment({ NODE_ENV: nodeEnv } as NodeJS.ProcessEnv)).toThrow(
        /must be "development"/,
      );
    }
  });

  it('allows development', () => {
    expect(() => assertDevelopmentEnvironment({ NODE_ENV: 'development' })).not.toThrow();
  });

  it('requires an explicit postgres DATABASE_URL', () => {
    expect(() => assertDatabaseUrl({} as NodeJS.ProcessEnv)).toThrow(/DATABASE_URL/);
    expect(() => assertDatabaseUrl({ DATABASE_URL: 'mysql://localhost/db' })).toThrow(/postgres/);
    expect(assertDatabaseUrl({ DATABASE_URL: 'postgresql://u:p@h:5432/d' })).toMatch(/^postgresql:/);
    expect(assertDatabaseUrl({ DATABASE_URL: 'postgres://u:p@h:5432/d' })).toMatch(/^postgres:/);
  });
});
