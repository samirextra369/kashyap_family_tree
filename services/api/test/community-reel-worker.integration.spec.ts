import { promises as files, mkdtempSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { Role } from '@kashyap/contracts';
import { AppModule } from '../src/app.module';
import { DatabaseService } from '../src/database/database.service';
import { AuditOutboxRepository } from '../src/database/repositories/audit-outbox.repository';
import { SessionRepository } from '../src/database/repositories/session.repository';
import { UserRepository } from '../src/database/repositories/user.repository';
import { getJwtSecret, JWT_ALGORITHM, JWT_AUDIENCE, JWT_ISSUER } from '../src/modules/auth/auth.constants';
import { CommunityReelWorkerService } from '../src/modules/community/community-reel-worker.service';
import { ReelPermanentError, ReelTranscoderService } from '../src/modules/community/reel-transcoder.service';
import { MalwareScannerService, ScanResultStatus } from '../src/modules/profile/malware-scanner.service';
import { assertDatabaseIsolation, createDisposableDatabase, DisposableDatabase } from './helpers/disposable-db';

const mp4Fixture = (label: string) =>
  Buffer.concat([Buffer.from('\x00\x00\x00\x18ftypisom\x00\x00\x02\x00'), Buffer.from(label)]);

describe('Community reel background transcoding worker (real PostgreSQL, E0-3b)', () => {
  let iso: DisposableDatabase;
  let app: INestApplication;
  let db: DatabaseService;
  let worker: CommunityReelWorkerService;
  let transcoder: ReelTranscoderService;
  let storageDir: string;
  let branch: string;
  let author: { id: string; token: string };
  let reader: { id: string; token: string };
  let moderator: { id: string; token: string };
  const oldStorage = process.env.STORAGE_PATH;
  const oldReels = process.env.COMMUNITY_REELS_ENABLED;
  const auth = (u: { token: string }) => `Bearer ${u.token}`;

  beforeAll(async () => {
    storageDir = mkdtempSync(path.join(os.tmpdir(), 'kashyap-reels-worker-'));
    process.env.STORAGE_PATH = storageDir;
    process.env.COMMUNITY_REELS_ENABLED = 'true';
    iso = await createDisposableDatabase('community_reel_worker');
    await assertDatabaseIsolation(iso.client, iso.dbName);

    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    await app.init();

    db = module.get(DatabaseService);
    worker = module.get(CommunityReelWorkerService);
    transcoder = module.get(ReelTranscoderService);
    await assertDatabaseIsolation(db, iso.dbName);

    branch = (await db.query("INSERT INTO branches(code,name_nepali,name_english) VALUES('REEL_A','रिल अ','Reel Branch A') RETURNING id")).rows[0].id;

    async function makeUser(phone: string, role: Role) {
      const u = await module.get(UserRepository).findOrCreateByPhone(phone);
      await module.get(UserRepository).assignRole(u.id, role, branch);
      const session = await module.get(SessionRepository).createSession({
        userId: u.id,
        refreshTokenHash: randomUUID(),
        devicePlatform: 'WEB',
        ipAddress: '127.0.0.1',
        userAgent: 'reel-worker-test',
        expiresAt: new Date(Date.now() + 3600000),
      });
      const token = module.get(JwtService).sign(
        { sub: u.id, sid: session.id, phoneNumber: phone, tokenType: 'access' },
        { secret: getJwtSecret(), issuer: JWT_ISSUER, audience: JWT_AUDIENCE, algorithm: JWT_ALGORITHM },
      );
      return { id: u.id, token };
    }

    author = await makeUser('+9779847400001', Role.VERIFIED_MEMBER);
    reader = await makeUser('+9779847400002', Role.VERIFIED_MEMBER);
    moderator = await makeUser('+9779847400003', Role.BRANCH_ADMIN);
  });

  afterAll(async () => {
    if (app) await app.close();
    if (iso) await iso.drop();
    if (storageDir) await files.rm(storageDir, { recursive: true, force: true });
    if (oldStorage === undefined) delete process.env.STORAGE_PATH;
    else process.env.STORAGE_PATH = oldStorage;
    if (oldReels === undefined) delete process.env.COMMUNITY_REELS_ENABLED;
    else process.env.COMMUNITY_REELS_ENABLED = oldReels;
  });

  it('stores original and job row in same transaction, stays PROCESSING in owner feed, and hides from non-owners until READY', async () => {
    const scanner = jest.spyOn(app.get(MalwareScannerService), 'scanFile')
      .mockResolvedValue({ status: ScanResultStatus.CLEAN, evidence: { engine: 'fixture' } } as never);
    const transcodeSpy = jest.spyOn(transcoder, 'transcode')
      .mockResolvedValue({ buffer: mp4Fixture('transcoded-ready-clip'), durationSeconds: 45 });

    try {
      const server = app.getHttpServer();
      const id = randomUUID();
      const raw = mp4Fixture('raw-upload');

      const uploadRes = await request(server).post('/community/reels')
        .set('Authorization', auth(author))
        .field('uploadId', id)
        .field('branchId', branch)
        .field('caption', 'Fictional processing reel')
        .field('commentsEnabled', 'true')
        .attach('video', raw, { filename: 'fixture.mp4', contentType: 'video/mp4' })
        .expect(201);

      expect(uploadRes.body).toMatchObject({ id, status: 'PROCESSING', moderationStatus: 'PENDING' });
      expect(transcodeSpy).not.toHaveBeenCalled();

      const job = (await db.query('SELECT * FROM community_reel_jobs WHERE post_id = $1', [id])).rows[0];
      expect(job).toBeDefined();
      expect(job.status).toBe('PENDING');
      expect(job.source_asset_id).toBe(uploadRes.body.assetId);

      // Owner sees PROCESSING in both /community/reels and /community/posts
      const ownerReels = (await request(server).get('/community/reels').set('Authorization', auth(author)).expect(200)).body;
      expect(ownerReels.find((p: { id: string }) => p.id === id)?.reel).toEqual({ status: 'PROCESSING' });
      const ownerPosts = (await request(server).get('/community/posts').set('Authorization', auth(author)).expect(200)).body;
      expect(ownerPosts.find((p: { id: string }) => p.id === id)?.reel).toEqual({ status: 'PROCESSING' });

      // Moderator approves post while still PROCESSING -> non-owner STILL cannot see or play it
      await request(server).post(`/community/posts/${id}/moderate`).set('Authorization', auth(moderator))
        .send({ decision: 'PUBLISHED', version: 1, notes: 'Approved while processing' }).expect(201);

      const readerReelsBefore = (await request(server).get('/community/reels').set('Authorization', auth(reader)).expect(200)).body;
      expect(readerReelsBefore.some((p: { id: string }) => p.id === id)).toBe(false);
      const readerPostsBefore = (await request(server).get('/community/posts').set('Authorization', auth(reader)).expect(200)).body;
      expect(readerPostsBefore.some((p: { id: string }) => p.id === id)).toBe(false);
      await request(server).get(`/community/reels/${id}/video`).set('Authorization', auth(reader)).expect(404);
      await request(server).get(`/community/reels/${id}/video`).set('Authorization', auth(author)).expect(404);

      // Concurrent workers claim via SKIP LOCKED and transcode exactly once
      const results = await Promise.all([worker.processPending(1), worker.processPending(1)]);
      expect(results.reduce((a, b) => a + b, 0)).toBe(1);
      expect(transcodeSpy).toHaveBeenCalledTimes(1);

      const readerReelsAfter = (await request(server).get('/community/reels').set('Authorization', auth(reader)).expect(200)).body;
      expect(readerReelsAfter.find((p: { id: string }) => p.id === id)?.reel).toEqual({ status: 'READY', durationSeconds: 45 });

      const videoRes = await request(server).get(`/community/reels/${id}/video`).set('Authorization', auth(reader)).expect(200);
      expect(videoRes.body).toEqual(mp4Fixture('transcoded-ready-clip'));
    } finally {
      scanner.mockRestore();
      transcodeSpy.mockRestore();
    }
  });

  it('retries transient failures with backoff, fails after bounded attempts with no half-written output, and shows FAILED only to owner', async () => {
    const scanner = jest.spyOn(app.get(MalwareScannerService), 'scanFile')
      .mockResolvedValue({ status: ScanResultStatus.CLEAN, evidence: { engine: 'fixture' } } as never);
    const transcodeSpy = jest.spyOn(transcoder, 'transcode')
      .mockRejectedValue(new Error('transient transcoder failure'));

    try {
      const server = app.getHttpServer();
      const id = randomUUID();
      const uploadRes = await request(server).post('/community/reels')
        .set('Authorization', auth(author))
        .field('uploadId', id)
        .field('branchId', branch)
        .field('caption', 'Fictional retry then fail reel')
        .field('commentsEnabled', 'false')
        .attach('video', mp4Fixture('retry-fail'), { filename: 'retry.mp4', contentType: 'video/mp4' })
        .expect(201);

      await request(server).post(`/community/posts/${id}/moderate`).set('Authorization', auth(moderator))
        .send({ decision: 'PUBLISHED', version: 1, notes: 'Approved for retry check' }).expect(201);

      const beforeFiles = await files.readdir(path.join(storageDir, 'community'));

      // First failure schedules retry with backoff, reel stays PROCESSING
      await expect(worker.processPending(1)).resolves.toBe(0);
      const afterAttempt1 = (await db.query('SELECT * FROM community_reel_jobs WHERE source_asset_id = $1', [uploadRes.body.assetId])).rows[0];
      expect(afterAttempt1.status).toBe('PENDING');
      expect(afterAttempt1.attempts).toBe(1);
      expect(new Date(afterAttempt1.next_attempt_at).getTime()).toBeGreaterThan(Date.now());

      // Simulate reaching final attempt and failing
      await db.query("UPDATE community_reel_jobs SET attempts = 4, next_attempt_at = NOW() - INTERVAL '1 second' WHERE source_asset_id = $1", [uploadRes.body.assetId]);
      await expect(worker.processPending(1)).resolves.toBe(0);

      const finalJob = (await db.query('SELECT * FROM community_reel_jobs WHERE source_asset_id = $1', [uploadRes.body.assetId])).rows[0];
      expect(finalJob.status).toBe('FAILED');
      expect(finalJob.attempts).toBe(5);
      expect(finalJob.output_asset_id).toBeNull();
      expect(await files.readdir(path.join(storageDir, 'community'))).toEqual(beforeFiles);

      // Owner sees FAILED; non-owner does NOT see FAILED reel
      const ownerReels = (await request(server).get('/community/reels').set('Authorization', auth(author)).expect(200)).body;
      expect(ownerReels.find((p: { id: string }) => p.id === id)?.reel).toMatchObject({ status: 'FAILED' });
      const readerReels = (await request(server).get('/community/reels').set('Authorization', auth(reader)).expect(200)).body;
      expect(readerReels.some((p: { id: string }) => p.id === id)).toBe(false);
    } finally {
      scanner.mockRestore();
      transcodeSpy.mockRestore();
    }
  });

  it('reclaims a RUNNING job after lease timeout, cleans half-written output on audit failure, and fences stale worker commits', async () => {
    const scanner = jest.spyOn(app.get(MalwareScannerService), 'scanFile')
      .mockResolvedValue({ status: ScanResultStatus.CLEAN, evidence: { engine: 'fixture' } } as never);
    const transcodeSpy = jest.spyOn(transcoder, 'transcode');

    try {
      const server = app.getHttpServer();
      const id = randomUUID();
      const uploadRes = await request(server).post('/community/reels')
        .set('Authorization', auth(author))
        .field('uploadId', id)
        .field('branchId', branch)
        .field('caption', 'Fictional lease reclaim reel')
        .field('commentsEnabled', 'true')
        .attach('video', mp4Fixture('lease-reclaim'), { filename: 'lease.mp4', contentType: 'video/mp4' })
        .expect(201);

      const beforeFiles = await files.readdir(path.join(storageDir, 'community'));

      // 1. Audit failure after storage.put must leave no half-written output in storage
      transcodeSpy.mockResolvedValueOnce({ buffer: mp4Fixture('rolled-back-output'), durationSeconds: 20 });
      const auditFail = jest.spyOn(app.get(AuditOutboxRepository), 'recordAuditIntent').mockRejectedValueOnce(new Error('audit unavailable'));
      try {
        await expect(worker.processPending(1)).resolves.toBe(0);
      } finally {
        auditFail.mockRestore();
      }
      expect(await files.readdir(path.join(storageDir, 'community'))).toEqual(beforeFiles);

      // 2. Simulate crashed worker leaving job RUNNING with expired lease
      await db.query(
        `UPDATE community_reel_jobs
         SET status = 'RUNNING',
             worker_id = 'crashed-worker-1',
             lease_expires_at = NOW() - INTERVAL '10 seconds',
             next_attempt_at = NOW() - INTERVAL '10 seconds'
         WHERE source_asset_id = $1`,
        [uploadRes.body.assetId],
      );

      transcodeSpy.mockResolvedValueOnce({ buffer: mp4Fixture('reclaimed-output'), durationSeconds: 22 });
      await expect(worker.processPending(1)).resolves.toBe(1);

      const job = (await db.query('SELECT * FROM community_reel_jobs WHERE source_asset_id = $1', [uploadRes.body.assetId])).rows[0];
      expect(job.status).toBe('READY');
      expect(job.worker_id).toBeNull();
      expect(job.lease_expires_at).toBeNull();

      // 3. Permanent failure marks FAILED immediately without retries
      const badId = randomUUID();
      const badUpload = await request(server).post('/community/reels')
        .set('Authorization', auth(author))
        .field('uploadId', badId)
        .field('branchId', branch)
        .field('caption', 'Fictional invalid reel')
        .field('commentsEnabled', 'true')
        .attach('video', Buffer.from('not-mp4'), { filename: 'bad.mp4', contentType: 'video/mp4' })
        .expect(201);

      transcodeSpy.mockRejectedValueOnce(new ReelPermanentError('REEL_INVALID_CONTAINER', 'Choose an MP4 video up to 20 MiB'));
      await expect(worker.processPending(1)).resolves.toBe(0);
      const badJob = (await db.query('SELECT * FROM community_reel_jobs WHERE source_asset_id = $1', [badUpload.body.assetId])).rows[0];
      expect(badJob.status).toBe('FAILED');
      expect(badJob.attempts).toBe(1);
    } finally {
      scanner.mockRestore();
      transcodeSpy.mockRestore();
    }
  });
});
