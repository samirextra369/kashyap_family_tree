import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { AppModule } from '../src/app.module';
import { DatabaseService } from '../src/database/database.service';
import { UserRepository } from '../src/database/repositories/user.repository';
import { RetentionService } from '../src/modules/retention';
import { createDisposableDatabase, DisposableDatabase, assertDatabaseIsolation } from './helpers/disposable-db';

describe('R1-10 evidence retention (real PostgreSQL)', () => {
  let iso: DisposableDatabase;
  let app: INestApplication;
  let db: DatabaseService;
  let retention: RetentionService;
  let user: string;
  let users: UserRepository;
  const q = (sql: string, p: unknown[] = []) => db.query(sql, p);
  const days = (n: number) => `now() - interval '${n} days'`;
  const OLD = 800;

  beforeAll(async () => {
    iso = await createDisposableDatabase('retevid');
    await assertDatabaseIsolation(iso.client, iso.dbName);
    process.env.DB_NAME = iso.dbName;
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    db = moduleRef.get(DatabaseService);
    retention = moduleRef.get(RetentionService);
    users = moduleRef.get(UserRepository);
    user = (await users.findOrCreateByPhone('+9779848300001')).id;
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await iso?.cleanup?.();
  });

  const asset = async (retentionStatus = 'ACTIVE') => (await q(
    `INSERT INTO media_assets(uploader_user_id,storage_key,bucket,file_name,mime_type,byte_size,sha256_checksum,is_private,quarantine_status,retention_status,storage_path)
     VALUES($1,$2::varchar,'private-profiles','e.png','image/png',10,$3,TRUE,'CLEAN',$4,$2::varchar) RETURNING id`,
    [user, `k/${Math.random().toString(36).slice(2)}`, 'a'.repeat(64), retentionStatus])).rows[0].id as string;
  let phoneSeq = 0;
  const claimant = async () => (await users.findOrCreateByPhone(`+97798483${String(10000 + ++phoneSeq)}`)).id;
  const person = async () => (await q(`INSERT INTO persons(gender) VALUES('UNKNOWN') RETURNING id`)).rows[0].id as string;
  const claim = async (status: string, decidedDaysAgo: number | null) => (await q(
    `INSERT INTO profile_claims(target_person_id,claimant_user_id,status,relationship_description,reviewed_at,updated_at)
     VALUES($1,$2,$3,'fictional',${decidedDaysAgo === null ? 'NULL' : days(decidedDaysAgo)},${days(decidedDaysAgo ?? 1)}) RETURNING id`, [await person(), await claimant(), status])).rows[0].id as string;
  const attach = (claimId: string, assetId: string) => q(
    `INSERT INTO claim_evidence_attachments(claim_id,media_asset_id,document_type) VALUES($1,$2,'other')`, [claimId, assetId]);
  const state = async (id: string) => (await q('SELECT retention_status FROM media_assets WHERE id=$1', [id])).rows[0].retention_status as string;
  const queued = async (id: string) => Number((await q(`SELECT count(*)::int n FROM media_deletion_queue WHERE asset_id=$1`, [id])).rows[0].n);
  const evCount = async () => Number((await q('SELECT count(*)::int n FROM claim_evidence_attachments')).rows[0].n);

  it('dry run changes nothing; purge queues only old decided undisputed evidence and keeps metadata', async () => {
    const ids: Record<string, string> = {};
    const mk = async (key: string, status: string, decided: number | null, retentionStatus = 'ACTIVE') => {
      ids[key] = await asset(retentionStatus);
      const c = await claim(status, decided);
      await attach(c, ids[key]);
      return c;
    };
    await mk('old', 'APPROVED', OLD);
    await mk('oldRejected', 'REJECTED', OLD);
    await mk('recent', 'APPROVED', 100);
    await mk('undecided', 'PENDING_TIER1', null);
    await mk('legalHold', 'REJECTED', OLD, 'LEGAL_HOLD');
    const openDispute = await mk('openDispute', 'APPROVED', OLD);
    await q(`INSERT INTO claim_disputes(claim_id,disputant_user_id,reason,status) VALUES($1,$2,'fictional','OPEN')`, [openDispute, user]);
    const recentDispute = await mk('recentDispute', 'APPROVED', OLD);
    await q(`INSERT INTO claim_disputes(claim_id,disputant_user_id,reason,status,resolved_at) VALUES($1,$2,'fictional','RESOLVED',${days(100)})`, [recentDispute, user]);
    // shared asset: one old decided claim, one still pending
    ids.shared = await asset();
    await attach(await claim('APPROVED', OLD), ids.shared);
    await attach(await claim('PENDING_TIER1', null), ids.shared);

    const before = await evCount();
    const dry = await retention.dryRun();
    expect(dry.evidence_assets_expired).toBe(2);
    expect(await state(ids.old)).toBe('ACTIVE');
    expect(await queued(ids.old)).toBe(0);

    const purged = await retention.purge();
    expect(purged.evidence_assets_expired).toBe(2);
    for (const k of ['old', 'oldRejected']) {
      expect(await state(ids[k])).toBe('DELETED');
      expect(await queued(ids[k])).toBe(1);
    }
    expect((await q('SELECT sha256_checksum, byte_size FROM media_assets WHERE id=$1', [ids.old])).rows[0].sha256_checksum).toBe('a'.repeat(64));
    for (const k of ['recent', 'undecided', 'openDispute', 'recentDispute', 'shared']) {
      expect(await state(ids[k])).toBe('ACTIVE');
      expect(await queued(ids[k])).toBe(0);
    }
    expect(await state(ids.legalHold)).toBe('LEGAL_HOLD');
    expect(await queued(ids.legalHold)).toBe(0);
    expect(await evCount()).toBe(before);

    const again = await retention.purge();
    expect(again.evidence_assets_expired).toBe(0);
    expect(await queued(ids.old)).toBe(1);
    const status = await retention.status();
    expect(status.lastPurge?.counts.evidence_assets_expired).toBe(0);
  });
});
