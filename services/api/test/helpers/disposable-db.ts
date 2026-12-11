import { Client } from 'pg';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { execSync } from 'child_process';

export interface DisposableDatabase {
  dbName: string;
  client: Client;
  databaseUrl: string;
  drop: () => Promise<void>;
  cleanup: () => Promise<void>;
}

export function getDatabaseHost(): string {
  // Explicit configuration wins, including Docker Desktop's loopback ports.
  // WSL discovery is only a fallback for an unconfigured development machine.
  if (process.env.DB_HOST) {
    return process.env.DB_HOST;
  }
  if (process.platform === 'win32') {
    try {
      const wslIp = execSync('wsl hostname -I', { stdio: ['pipe', 'pipe', 'ignore'] }).toString().trim().split(' ')[0];
      if (wslIp && /^\d+\.\d+\.\d+\.\d+$/.test(wslIp)) {
        return wslIp;
      }
    } catch { /* best effort */ }
  }
  return process.env.DB_HOST || '127.0.0.1';
}

const MIGRATIONS_DIR = path.resolve(__dirname, '../../../../database/migrations');
const TEMPLATE_PREFIX = 'kashyap_tpl_';
const STALE_TEMPLATE_MS = 6 * 60 * 60 * 1000;

function templatesEnabled(): boolean {
  return process.env.INTEGRATION_DB_TEMPLATE !== 'off' && fs.existsSync(MIGRATIONS_DIR);
}

function upMigrationFiles(): string[] {
  return fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql') && !f.endsWith('.down.sql')).sort();
}

/** Hash of every up-migration's name and content: any change gives a new template. */
export function migrationSetHash(): string {
  const h = crypto.createHash('sha256');
  for (const file of upMigrationFiles()) h.update(file).update('\0').update(fs.readFileSync(path.join(MIGRATIONS_DIR, file))).update('\0');
  return h.digest('hex').slice(0, 16);
}

async function applyMigrations(client: Client, upTo?: string): Promise<void> {
  if (!fs.existsSync(MIGRATIONS_DIR)) return;
  await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version VARCHAR(100) PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        applied_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        checksum VARCHAR(64) NOT NULL,
        execution_time_ms INT NOT NULL
      );
    `);
  for (const file of upMigrationFiles()) {
    const version = file.split('_')[0];
    if (upTo && version > upTo) break;
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
    const checksum = crypto.createHash('sha256').update(sql).digest('hex');
    await client.query(sql);
    await client.query(
      'INSERT INTO schema_migrations (version, name, checksum, execution_time_ms) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING;',
      [version, file, checksum, 1],
    );
  }
}

/**
 * Returns the name of a fully migrated template for the current migration set, building it once.
 * A session advisory lock makes parallel suites (and other worktrees) build it only once. The
 * template is built under a temporary name and renamed when complete, so a half-built template
 * is never copied. Templates for other migration sets are dropped once they are 6 hours old.
 */
async function ensureTemplate(admin: Client, conn: { host: string; port: number; user: string; password: string }): Promise<string> {
  const hash = migrationSetHash();
  await admin.query(`SELECT pg_advisory_lock(hashtext('kashyap_integration_template'))`);
  try {
    const existing = await admin.query<{ datname: string }>(
      `SELECT datname FROM pg_database WHERE datname LIKE $1 ORDER BY datname DESC LIMIT 1`, [`${TEMPLATE_PREFIX}${hash}_%`]);
    if (existing.rows[0]) return existing.rows[0].datname;

    const now = Date.now();
    const finalName = `${TEMPLATE_PREFIX}${hash}_${now}`;
    const buildName = `kashyap_tplbuild_${hash}_${now}`;
    await admin.query(`CREATE DATABASE "${buildName}";`);
    const build = new Client({ ...conn, database: buildName });
    try {
      await build.connect();
      await applyMigrations(build);
    } catch (error) {
      try { await build.end(); } catch { /* best effort */ }
      await admin.query(`DROP DATABASE IF EXISTS "${buildName}" WITH (FORCE);`);
      throw error;
    }
    await build.end();
    // A closed connection can linger briefly on a hosted server: end our own leftover sessions
    // on the build database, then rename (retrying a few times).
    for (let attempt = 1; ; attempt++) {
      try {
        await admin.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [buildName]);
        await admin.query(`ALTER DATABASE "${buildName}" RENAME TO "${finalName}";`);
        break;
      } catch (error) {
        if (attempt >= 10) {
          try { await admin.query(`DROP DATABASE IF EXISTS "${buildName}" WITH (FORCE);`); } catch { /* best effort */ }
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
      }
    }

    const stale = await admin.query<{ datname: string }>(
      `SELECT datname FROM pg_database WHERE (datname LIKE $1 OR datname LIKE $2) AND datname NOT LIKE $3`,
      [`${TEMPLATE_PREFIX}%`, 'kashyap_tplbuild_%', `${TEMPLATE_PREFIX}${hash}_%`]);
    for (const { datname } of stale.rows) {
      const age = now - Number(datname.split('_').pop());
      if (Number.isFinite(age) && age > STALE_TEMPLATE_MS) {
        try { await admin.query(`DROP DATABASE IF EXISTS "${datname}" WITH (FORCE);`); } catch { /* best effort */ }
      }
    }
    return finalName;
  } finally {
    await admin.query(`SELECT pg_advisory_unlock(hashtext('kashyap_integration_template'))`);
  }
}

export async function createDisposableDatabase(
  prefix: string,
  applyMigrationsUpToOrOptions?: string | { applyMigrationsUpTo?: string; skipMigrations?: boolean },
): Promise<DisposableDatabase> {
  const options =
    typeof applyMigrationsUpToOrOptions === 'string'
      ? { applyMigrationsUpTo: applyMigrationsUpToOrOptions }
      : applyMigrationsUpToOrOptions;
  const applyMigrationsUpTo = options?.applyMigrationsUpTo;
  const skipMigrations = options?.skipMigrations === true;

  const host = getDatabaseHost();
  const port = parseInt(process.env.DB_PORT || '5434', 10);
  const user = process.env.DB_USER || 'kashyap_user';
  const password = process.env.DB_PASSWORD || 'kashyap_secure_dev_password';

  const isoDbName = `kashyap_iso_${prefix}_${Date.now()}_${Math.floor(Math.random() * 100000)}`;

  // 1. Connect to maintenance db 'postgres'
  const adminClient = new Client({ host, port, user, password, database: 'postgres' });
  await adminClient.connect();

  // 2. Create isolated database: a copy of the migrated template when the full set is wanted
  //    (seconds instead of applying every migration over the network), else empty.
  let fromTemplate = false;
  if (!skipMigrations && !applyMigrationsUpTo && templatesEnabled()) {
    try {
      const template = await ensureTemplate(adminClient, { host, port, user, password });
      await adminClient.query(`CREATE DATABASE "${isoDbName}" TEMPLATE "${template}";`);
      fromTemplate = true;
    } catch (error) {
      // Fall back to the slow path; never fail a suite because the template could not be used.
      process.stderr.write(`disposable-db: template unavailable (${(error as Error).message?.slice(0, 120)}); migrating directly\n`);
    }
  }
  if (!fromTemplate) await adminClient.query(`CREATE DATABASE "${isoDbName}";`);
  await adminClient.end();

  // Synchronize DB_HOST, DB_NAME, and DATABASE_URL environment variables
  const isoDatabaseUrl = `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${isoDbName}`;
  process.env.DB_HOST = host;
  process.env.DB_NAME = isoDbName;
  process.env.DATABASE_URL = isoDatabaseUrl;
  process.env.USE_REAL_POSTGRES = 'true';
  delete process.env.USE_PG_MEM;

  // 3. Connect to newly created isolated database
  const isoClient = new Client({ host, port, user, password, database: isoDbName });
  await isoClient.connect();

  // 4. Strict identity verification: MUST be exact match to isoDbName
  const verifyRes = await isoClient.query('SELECT current_database() as db_name;');
  const currentDb = verifyRes.rows[0].db_name;
  if (currentDb !== isoDbName) {
    throw new Error(`SAFETY_VIOLATION: Expected exact connection to ${isoDbName}, but got ${currentDb}`);
  }

  // 5. Apply migrations unless skipMigrations is set (already present when copied from the template)
  if (!skipMigrations && !fromTemplate) {
    await applyMigrations(isoClient, applyMigrationsUpTo);
  }

  const drop = async () => {
    try {
      await isoClient.end();
    } catch { /* best effort */ }

    // Strict safety verification before drop: must match exact isoDbName
    if (!isoDbName.startsWith('kashyap_iso_') || isoDbName === 'kashyap_db') {
      throw new Error(`REFUSING_DROP: Target database ${isoDbName} is not disposable!`);
    }

    const cleanupClient = new Client({ host, port, user, password, database: 'postgres' });
    try {
      await cleanupClient.connect();
      await cleanupClient.query(`DROP DATABASE IF EXISTS "${isoDbName}" WITH (FORCE);`);
    } catch {
      /* best effort */
    } finally {
      try {
        await cleanupClient.end();
      } catch { /* best effort */ }
      process.env.DB_NAME = 'kashyap_db';
      delete process.env.DATABASE_URL;
    }
  };

  return {
    dbName: isoDbName,
    client: isoClient,
    databaseUrl: isoDatabaseUrl,
    drop,
    cleanup: drop,
  };
}

export async function assertDatabaseIsolation(clientOrDb: any, expectedExactDbName: string) {
  const res = await clientOrDb.query('SELECT current_database() as db_name;');
  const dbName = res.rows ? res.rows[0].db_name : res[0]?.db_name;
  if (dbName !== expectedExactDbName) {
    throw new Error(`SAFETY_VIOLATION: Destructive test target mismatch! Expected exact disposable database '${expectedExactDbName}', but connection is targeting '${dbName}'!`);
  }
}
