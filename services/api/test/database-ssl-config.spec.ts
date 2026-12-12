import { Logger } from '@nestjs/common';
import { DatabaseService } from '../src/database/database.service';

/** A bad TLS setup must fail with the TLS reason, not a later "pool is not initialized" from other startup hooks. */
describe('DatabaseService TLS configuration errors', () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; jest.restoreAllMocks(); });

  const start = async (env: Record<string, string>) => {
    Object.assign(process.env, { NODE_ENV: 'production', USE_PG_MEM: '', ...env });
    const errors: string[] = [];
    jest.spyOn(Logger.prototype, 'error').mockImplementation((m: unknown) => { errors.push(String(m)); });
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    await expect(new DatabaseService().onModuleInit()).rejects.toThrow('DATABASE_SSL_CONFIG_INVALID');
    return errors.join('\n');
  };

  it('reports sslmode in DATABASE_URL clashing with DB_SSL_CA_FILE', async () => {
    const log = await start({ DATABASE_URL: 'postgresql://fictional:fictional@db.example.invalid:5432/postgres?sslmode=require', DB_SSL_CA_FILE: '/etc/secrets/missing.crt' });
    expect(log).toContain('Remove sslmode from DATABASE_URL');
    expect(log).not.toContain('fictional:fictional');
  });

  it('reports a missing CA file without leaking the connection string', async () => {
    const log = await start({ DATABASE_URL: 'postgresql://fictional:fictional@db.example.invalid:5432/postgres', DB_SSL_CA_FILE: '/etc/secrets/does-not-exist.crt' });
    expect(log).toContain('DB_SSL_CA_FILE not found');
    expect(log).not.toContain('fictional:fictional');
  });
});
