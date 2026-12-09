import { mkdtempSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Role } from '@kashyap/contracts';
import { CommunityReelService } from '../src/modules/community/community-reel.service';
import { CommunityReelWorkerService } from '../src/modules/community/community-reel-worker.service';
import { ReelPermanentError, ReelTranscoderService, transcodeReelBuffer } from '../src/modules/community/reel-transcoder.service';
import { CommunityService } from '../src/modules/community/community.service';
import { ScanResultStatus } from '../src/modules/profile/malware-scanner.service';

const fakeMp4 = (tag = 'ok') => Buffer.concat([Buffer.from('\x00\x00\x00\x18ftypisom\x00\x00\x02\x00'), Buffer.from(tag)]);

describe('Reel transcoding, worker durability, and access control (E0-3b)', () => {
  const savedEnv = { ...process.env };
  afterEach(() => {
    process.env = { ...savedEnv };
  });

  describe('ReelTranscoderService / transcodeReelBuffer', () => {
    it.each([1, 300])('accepts and transcodes a valid %i-second MP4 via injected runner', async seconds => {
      let seenTempDir = '';
      const runner = jest.fn().mockImplementation(async (cmd: string, args: string[]) => {
        if (cmd === 'ffprobe') {
          const inputPath = args[args.length - 1];
          seenTempDir = join(inputPath, '..');
          return {
            stdout: JSON.stringify({
              format: { duration: String(seconds) },
              streams: [{ codec_type: 'video', codec_name: 'h264', duration: String(seconds), disposition: { attached_pic: 0 } }],
            }),
            stderr: '',
          };
        }
        const outputPath = args[args.length - 1];
        expect(args).toContain('-map_metadata');
        expect(args).toContain('-movflags');
        writeFileSync(outputPath, fakeMp4(`transcoded-${seconds}`));
        return { stdout: '', stderr: '' };
      });

      const result = await transcodeReelBuffer(fakeMp4(), runner);
      expect(result.durationSeconds).toBe(seconds);
      expect(result.buffer).toEqual(fakeMp4(`transcoded-${seconds}`));
      expect(runner).toHaveBeenCalledTimes(2);
      expect(existsSync(seenTempDir)).toBe(false);
    });

    it('rejects a 301-second MP4, attached_pic-only MP4, and non-MP4 bytes with ReelPermanentError', async () => {
      await expect(transcodeReelBuffer(Buffer.from('not a video'))).rejects.toThrow(ReelPermanentError);

      const runner301 = jest.fn().mockResolvedValue({
        stdout: JSON.stringify({
          format: { duration: '301' },
          streams: [{ codec_type: 'video', codec_name: 'h264', duration: '301', disposition: { attached_pic: 0 } }],
        }),
        stderr: '',
      });
      await expect(transcodeReelBuffer(fakeMp4(), runner301)).rejects.toThrow('300 seconds');

      const runnerAttachedPic = jest.fn().mockResolvedValue({
        stdout: JSON.stringify({
          format: { duration: '10' },
          streams: [{ codec_type: 'video', codec_name: 'mjpeg', duration: '10', disposition: { attached_pic: 1 } }],
        }),
        stderr: '',
      });
      await expect(transcodeReelBuffer(fakeMp4(), runnerAttachedPic)).rejects.toThrow(ReelPermanentError);
    });

    it('treats ENOENT as a retryable error rather than ReelPermanentError', async () => {
      const enoent = Object.assign(new Error('spawn ffprobe ENOENT'), { code: 'ENOENT' });
      const runner = jest.fn().mockRejectedValue(enoent);
      const err = await transcodeReelBuffer(fakeMp4(), runner).catch(e => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(ReelPermanentError);
    });
  });

  describe('CommunityReelService upload and playback', () => {
    it('stores original and enqueues a job in one transaction, returning PROCESSING without running ffprobe/ffmpeg', async () => {
      process.env.COMMUNITY_REELS_ENABLED = 'true';
      const id = '1f342bb1-b6bb-4038-bfff-88782a87c6b7';
      const branch = '2f342bb1-b6bb-4038-bfff-88782a87c6b7';
      const user = { id: 'author-1', roles: [Role.VERIFIED_MEMBER], branchIds: [branch], roleAssignments: [{ role: Role.VERIFIED_MEMBER, branchId: branch }] } as any;
      const queries: Array<{ sql: string; params: unknown[] }> = [];
      const query = jest.fn().mockImplementation(async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        if (sql.includes('FROM community_posts p LEFT JOIN community_post_media')) return { rows: [] };
        if (sql.includes('FROM user_accounts')) return { rows: [{ '?column?': 1 }] };
        if (sql.includes('INSERT INTO community_posts')) return { rows: [{ id, version: 1, title: 'Cap', content: 'Cap', category: 'DISCUSSION' }] };
        if (sql.includes('RETURNING source_asset_id')) {
          return { rows: [{ source_asset_id: 'src-1' }] };
        }
        return { rows: [] };
      });
      const db = { query, transaction: async (work: (c: { query: typeof query }) => unknown) => work({ query }) } as any;
      const community = { saveRevision: jest.fn().mockResolvedValue(undefined) } as any;
      const storage = { put: jest.fn().mockResolvedValue('/tmp/community_x.mp4'), remove: jest.fn() } as any;
      const scanner = { scanFile: jest.fn().mockResolvedValue({ status: ScanResultStatus.CLEAN, evidence: { ok: true } }) } as any;
      const audit = { recordAuditIntent: jest.fn().mockResolvedValue(undefined) } as any;

      const service = new CommunityReelService(db, community, storage, scanner, audit);
      const result = await service.upload(
        user,
        { uploadId: id, branchId: branch, caption: 'Fictional reel', commentsEnabled: 'true' },
        { buffer: Buffer.from('not-even-inspected-in-http') },
      );

      expect(result).toMatchObject({ id, status: 'PROCESSING', moderationStatus: 'PENDING' });
      expect(result.assetId).toBeDefined();
      expect(storage.put).toHaveBeenCalledTimes(1);
      expect(queries.some(q => q.sql.includes('INSERT INTO community_post_media') && q.sql.includes("'PROCESSING'"))).toBe(true);
      expect(queries.some(q => q.sql.includes('INSERT INTO community_reel_jobs'))).toBe(true);
    });

    it('supports idempotent upload replay while reel is still PROCESSING', async () => {
      process.env.COMMUNITY_REELS_ENABLED = 'true';
      const id = '1f342bb1-b6bb-4038-bfff-88782a87c6b7';
      const branch = '2f342bb1-b6bb-4038-bfff-88782a87c6b7';
      const buf = fakeMp4('same');
      const { createHash } = await import('node:crypto');
      const checksum = createHash('sha256').update(buf).digest('hex');
      const user = { id: 'author-1', roles: [Role.VERIFIED_MEMBER], branchIds: [branch], roleAssignments: [{ role: Role.VERIFIED_MEMBER, branchId: branch }] } as any;
      const query = jest.fn().mockResolvedValue({
        rows: [{
          id, author_user_id: user.id, deleted_at: null, branch_id: branch,
          content: 'Fictional reel', comments_enabled: true, sha256_checksum: checksum,
          asset_id: 'asset-1', reel_status: 'PROCESSING', reel_duration_seconds: null, status: 'PENDING',
        }],
      });
      const db = { query, transaction: jest.fn() } as any;
      const scanner = { scanFile: jest.fn() } as any;
      const storage = { put: jest.fn() } as any;
      const service = new CommunityReelService(db, {} as any, storage, scanner, {} as any);

      const res = await service.upload(user, { uploadId: id, branchId: branch, caption: 'Fictional reel', commentsEnabled: 'true' }, { buffer: buf });
      expect(res).toEqual({ id, assetId: 'asset-1', status: 'PROCESSING', moderationStatus: 'PENDING' });
      expect(scanner.scanFile).not.toHaveBeenCalled();
      expect(storage.put).not.toHaveBeenCalled();
    });

    it('keeps COMMUNITY_REELS_ENABLED gate unchanged', async () => {
      delete process.env.COMMUNITY_REELS_ENABLED;
      const service = new CommunityReelService({} as any, {} as any, {} as any, {} as any, {} as any);
      await expect(service.upload({ id: 'u' } as any, {}, { buffer: fakeMp4() })).rejects.toThrow('Reels unavailable');
      await expect(service.playback('1f342bb1-b6bb-4038-bfff-88782a87c6b7', { id: 'u' } as any)).rejects.toThrow('Reels unavailable');
    });

    it('checks audience and removal before reading private bytes, and refuses non-READY playback', async () => {
      process.env.COMMUNITY_REELS_ENABLED = 'true';
      const id = '1f342bb1-b6bb-4038-bfff-88782a87c6b7';
      const user = { id: 'reader', roles: [Role.VERIFIED_MEMBER], branchIds: ['a'] } as any;
      let post: { status: string; branch_id: string; author_user_id: string } | undefined = { status: 'PUBLISHED', branch_id: 'a', author_user_id: 'author' };
      let mediaRow: { id: string } | undefined = { id: 'video' };
      const query = jest.fn().mockImplementation(async (sql: string) =>
        ({ rows: sql.includes('FROM community_posts') ? (post ? [post] : []) : (mediaRow ? [mediaRow] : []) }));
      const db = { query, transaction: async (work: (c: { query: typeof query }) => unknown) => work({ query }) } as any;
      const storage = { read: jest.fn().mockResolvedValue(Buffer.from('video')) } as any;
      const service = new CommunityReelService(db, new CommunityService(db, {} as any), storage, {} as any, {} as any);

      await expect(service.playback(id, { ...user, branchIds: ['b'] })).rejects.toThrow();
      expect(storage.read).not.toHaveBeenCalled();
      await expect(service.playback(id, user)).resolves.toEqual(Buffer.from('video'));
      mediaRow = undefined;
      await expect(service.playback(id, user)).rejects.toThrow('Reel unavailable');
      post = undefined;
      await expect(service.playback(id, user)).rejects.toThrow('Post not found');
      expect(storage.read).toHaveBeenCalledTimes(1);
    });
  });

  describe('CommunityReelWorkerService poller and durability', () => {
    let timers: jest.SpyInstance;
    beforeEach(() => {
      process.env = { ...savedEnv, NODE_ENV: 'development' };
      timers = jest.spyOn(global, 'setInterval').mockImplementation((() => ({ unref() {}, ref() {} })) as unknown as typeof setInterval);
    });
    afterEach(() => {
      timers.mockRestore();
    });

    it('starts poller only when runsBackgroundJobs() is true (ROLE=worker|all vs ROLE=api)', () => {
      process.env.ROLE = 'api';
      const apiWorker = new CommunityReelWorkerService({} as any, {} as any, {} as any, {} as any);
      apiWorker.onModuleInit();
      expect(timers).not.toHaveBeenCalled();
      expect(apiWorker.getLifecycle()).toBe('IN_WORKER_PROCESS');

      process.env.ROLE = 'worker';
      const bgWorker = new CommunityReelWorkerService({} as any, {} as any, {} as any, {} as any);
      bgWorker.onModuleInit();
      expect(timers).toHaveBeenCalledTimes(1);
      expect(bgWorker.getLifecycle()).toBe('RUNNING');
    });

    it('claims with SKIP LOCKED, transcodes via injected transcoder, and marks READY; cleans candidate on failure', async () => {
      const queries: string[] = [];
      let jobRow = {
        source_asset_id: 'src-1',
        post_id: 'post-1',
        status: 'PENDING',
        attempts: 0,
        max_attempts: 5,
        bucket: 'private-community',
        file_name: 'community_src-1.mp4',
        storage_key: 'community_src-1.mp4',
        storage_path: '/tmp/src-1.mp4',
        byte_size: 100,
        sha256_checksum: 'abc',
        mime_type: 'video/mp4',
        uploader_user_id: 'author-1',
        quarantine_status: 'CLEAN',
        retention_status: 'ACTIVE',
        post_deleted_at: null,
        media_removed_at: null,
      };
      const query = jest.fn().mockImplementation(async (sql: string) => {
        queries.push(sql);
        if (sql.includes('FOR UPDATE OF j SKIP LOCKED')) {
          return { rows: jobRow.status === 'PENDING' ? [jobRow] : [] };
        }
        if (sql.includes('WHERE source_asset_id = $1') && sql.includes('FOR UPDATE')) {
          return { rows: [{ ...jobRow, status: 'RUNNING', attempts: 1 }] };
        }
        if (sql.includes('FOR SHARE OF a')) {
          return { rows: [{ quarantine_status: 'CLEAN', retention_status: 'ACTIVE', post_deleted_at: null, media_removed_at: null }] };
        }
        if (sql.includes('FROM media_assets WHERE id = $1')) {
          if (sql.includes('RETURNING source_asset_id')) {
          return { rows: [{ source_asset_id: 'src-1' }] };
        }
        return { rows: [] };
        }
        if (sql.includes('RETURNING source_asset_id')) {
          return { rows: [{ source_asset_id: 'src-1' }] };
        }
        return { rows: [] };
      });
      const db = { query, transaction: async (work: (c: { query: typeof query }) => unknown) => work({ query }) } as any;
      const storage = {
        read: jest.fn().mockResolvedValue(fakeMp4('source')),
        put: jest.fn().mockResolvedValue('/tmp/out.mp4'),
        remove: jest.fn().mockResolvedValue(undefined),
      } as any;
      const audit = { recordAuditIntent: jest.fn().mockResolvedValue(undefined) } as any;
      const transcoder = {
        transcode: jest.fn().mockResolvedValue({ buffer: fakeMp4('out'), durationSeconds: 42 }),
      } as unknown as ReelTranscoderService;

      const worker = new CommunityReelWorkerService(db, storage, audit, transcoder);
      const completed = await worker.processPending(1);
      expect(completed).toBe(1);
      expect(queries.some(s => s.includes('FOR UPDATE OF j SKIP LOCKED') && s.includes("j.status = 'RUNNING'") && s.includes('lease_expires_at <= NOW()'))).toBe(true);
      expect(queries.some(s => s.includes("SET reel_status = 'READY'"))).toBe(true);
      expect(storage.remove).not.toHaveBeenCalled();

      // Now simulate storage.put succeeding followed by DB/audit failure -> candidate deleted, attempts incremented
      jobRow = { ...jobRow, status: 'PENDING', attempts: 4, max_attempts: 5 };
      audit.recordAuditIntent.mockRejectedValueOnce(new Error('audit down'));
      const failedCount = await worker.processPending(1);
      expect(failedCount).toBe(0);
      expect(storage.remove).toHaveBeenCalledTimes(1);
      expect(queries.some(s => s.includes("THEN 'FAILED'"))).toBe(true);
      expect(queries.some(s => s.includes("SET reel_status = 'FAILED'"))).toBe(true);
    });
  });

  describe('CommunityService feeds visibility for reels', () => {
    it('enforces READY-only for non-owners while allowing owners to see PROCESSING and FAILED', async () => {
      process.env.COMMUNITY_REELS_ENABLED = 'true';
      let capturedSql = '';
      const query = jest.fn().mockImplementation(async (sql: string) => {
        capturedSql = sql;
        return {
          rows: [{
            id: 'post-1', title: 'Cap', content: 'Cap', category: 'DISCUSSION', branch_id: null,
            author_user_id: 'owner-1', status: 'PENDING', comments_enabled: true, version: 1,
            created_at: new Date(), updated_at: new Date(),
            reel_info: { status: 'PROCESSING', durationSeconds: null, errorCode: null },
          }],
        };
      });
      const service = new CommunityService({ query } as any, {} as any);
      const owner = { id: 'owner-1', roles: [Role.VERIFIED_MEMBER], branchIds: [], roleAssignments: [{ role: Role.VERIFIED_MEMBER, branchId: null }] } as any;
      const items = await service.listPosts(owner, { reels: true });
      expect(capturedSql).toContain("m.reel_status = 'READY'");
      expect(items[0].reel).toEqual({ status: 'PROCESSING' });
    });
  });
});
