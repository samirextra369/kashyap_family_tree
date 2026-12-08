import { assertDatabaseUrl, assertDevelopmentEnvironment } from '../scripts/seed-dev-family';

describe('seed-dev-family environment guard', () => {
  it.each([
    ['production', 'production'],
    ['staging', 'staging'],
    ['test', 'test'],
    ['unset', undefined],
    ['empty', ''],
  ])('refuses to run when NODE_ENV is %s', (_label, nodeEnv) => {
    expect(() => assertDevelopmentEnvironment({ NODE_ENV: nodeEnv } as NodeJS.ProcessEnv)).toThrow(
      /refuses to run/,
    );
  });

  it('runs when NODE_ENV is development', () => {
    expect(() => assertDevelopmentEnvironment({ NODE_ENV: 'development' } as NodeJS.ProcessEnv)).not.toThrow();
  });
});

describe('seed-dev-family database guard', () => {
  it('requires DATABASE_URL', () => {
    expect(() => assertDatabaseUrl({ NODE_ENV: 'development' } as NodeJS.ProcessEnv)).toThrow(/DATABASE_URL/);
  });

  it('rejects a non-postgres DATABASE_URL', () => {
    expect(() => assertDatabaseUrl({ DATABASE_URL: 'mysql://example' } as NodeJS.ProcessEnv)).toThrow(
      /postgres/,
    );
  });

  it('accepts a postgres DATABASE_URL', () => {
    expect(
      assertDatabaseUrl({ DATABASE_URL: 'postgresql://user:pass@example.test:5432/db' } as NodeJS.ProcessEnv),
    ).toBe('postgresql://user:pass@example.test:5432/db');
  });
});
