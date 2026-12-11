import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { AppModule } from '../src/app.module';
import { DatabaseService } from '../src/database/database.service';
import { UserRepository } from '../src/database/repositories/user.repository';
import { RetentionService } from '../src/modules/retention';
import { createDisposableDatabase, DisposableDatabase, assertDatabaseIsolation } from './helpers/disposable-db';

describe('R1-9 retention gaps (real PostgreSQL)', () => {
  let iso: DisposableDatabase;
  let app: INestApplication;
  let db: DatabaseService;
  let retention: RetentionService;
  let author: string;
  let reviewer: string;
  let conv: string;
  const q = (sql: string, p: unknown[] = []) => db.query(sql, p);
  const days = (n: number) => `now() - interval '${n} days'`;
  const count = async (table: string, where = 'TRUE') => Number((await q(`SELECT count(*)::int n FROM ${table} WHERE ${where}`)).rows[0].n);

  beforeAll(async () => {
    iso = await createDisposableDatabase('retgaps');
    await assertDatabaseIsolation(iso.client, iso.dbName);
    process.env.DB_NAME = iso.dbName;
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    db = moduleRef.get(DatabaseService);
    retention = moduleRef.get(RetentionService);
    const users = moduleRef.get(UserRepository);
    author = (await users.findOrCreateByPhone('+9779848200001')).id;
    reviewer = (await users.findOrCreateByPhone('+9779848200002')).id;
    conv = (await q('INSERT INTO chat_conversations(is_group,created_by) VALUES(FALSE,$1) RETURNING id', [author])).rows[0].id;
    await q("INSERT INTO audit_outbox(action, entity_type, entity_id) VALUES ('TEST','x','1')");
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await iso?.cleanup?.();
  });

  const asset = async (bucket: string, quarantine: string, ageDays: number, retentionStatus = 'ACTIVE') => (await q(
    `INSERT INTO media_assets(uploader_user_id,storage_key,bucket,file_name,mime_type,byte_size,is_private,quarantine_status,retention_status,storage_path,created_at)
     VALUES($1,$2::varchar,$3,'f.png','image/png',10,TRUE,$4,$5,$2::varchar,${days(ageDays)}) RETURNING id`,
    [author, `k/${Math.random().toString(36).slice(2)}`, bucket, quarantine, retentionStatus])).rows[0].id as string;
  const intent = async (state: string, expiresDaysAgo: number, createdDaysAgo: number, assetId: string | null = null) => (await q(
    `INSERT INTO chat_attachment_uploads(conversation_id,user_id,mime_type,declared_byte_size,state,asset_id,expires_at,created_at)
     VALUES($1,$2,'image/png',10,$3,$4,${days(expiresDaysAgo)},${days(createdDaysAgo)}) RETURNING id`, [conv, author, state, assetId])).rows[0].id as string;
  const post = async (removedDaysAgo: number | null) => (await q(
    `INSERT INTO community_posts(author_user_id,content,title,status,deleted_at) VALUES($1,'fictional','t',$2,${removedDaysAgo === null ? 'NULL' : days(removedDaysAgo)}) RETURNING id`,
    [author, removedDaysAgo === null ? 'PUBLISHED' : 'DELETED'])).rows[0].id as string;
  const postMedia = async (postId: string, assetId: string) => q(
    `INSERT INTO community_post_media(asset_id,post_id,client_upload_id,submitted_version,change_reason) VALUES($1,$2,gen_random_uuid(),1,'fictional reason')`, [assetId, postId]);
  const decision = (postId: string, ageDays: number) => q(
    `INSERT INTO community_moderation_decisions(post_id,version,reviewer_user_id,decision,notes,created_at) VALUES($1,1,$2,'REJECTED','fictional note',${days(ageDays)}) RETURNING id`, [postId, reviewer]);

  it('dry run changes nothing; purge removes only eligible rows and queues media', async () => {
    const ids: Record<string, string> = {};
    // posts
    ids.live = await post(null);
    ids.recent = await post(30);
    ids.old = await post(200);
    ids.oldMedia = await post(200);
    ids.oldAsset = await asset('private-community', 'CLEAN', 300);
    await postMedia(ids.oldMedia, ids.oldAsset);
    await q(`INSERT INTO community_comments(post_id,author_user_id,content) VALUES($1,$2,'x')`, [ids.old, reviewer]);
    await q(`INSERT INTO community_reactions(post_id,user_id) VALUES($1,$2)`, [ids.old, reviewer]);
    ids.openReport = await post(200);
    await q(`INSERT INTO community_reports(post_id,reporter_user_id,reason,status) VALUES($1,$2,'fictional reason','OPEN')`, [ids.openReport, reviewer]);
    ids.openAppeal = await post(200);
    const dec = (await decision(ids.openAppeal, 100)).rows[0].id;
    await q(`INSERT INTO community_post_appeals(decision_id,post_id,author_user_id,reason,status) VALUES($1,$2,$3,'fictional reason','OPEN')`, [dec, ids.openAppeal, author]);
    ids.recentDecision = await post(200);
    await decision(ids.recentDecision, 100);
    ids.oldDecision = await post(1000);
    await decision(ids.oldDecision, 900);
    ids.legalHold = await post(200);
    await postMedia(ids.legalHold, await asset('private-community', 'CLEAN', 300, 'LEGAL_HOLD'));

    // chat
    ids.pending = await intent('PENDING', 3, 4);
    ids.receiving = await intent('RECEIVING', 3, 4);
    ids.pendingFresh = await intent('PENDING', 0, 0);
    ids.uploadedAsset = await asset('private-chat', 'CLEAN', 3);
    ids.uploaded = await intent('UPLOADED', 2, 3, ids.uploadedAsset);
    ids.uploadedFreshAsset = await asset('private-chat', 'CLEAN', 0);
    ids.uploadedFresh = await intent('UPLOADED', -1, 0, ids.uploadedFreshAsset);
    ids.quarAsset = await asset('private-chat', 'QUARANTINED', 40);
    ids.quar = await intent('UPLOADED', 39, 40, ids.quarAsset);
    ids.failedAsset = await asset('private-chat', 'SCANNER_FAILED', 40);
    ids.quarYoungAsset = await asset('private-chat', 'QUARANTINED', 10);
    ids.attachedAsset = await asset('private-chat', 'CLEAN', 100);
    ids.attachedIntent = await intent('ATTACHED', 99, 100, ids.attachedAsset);
    const msg = (await q(`INSERT INTO chat_messages(conversation_id,sender_id,message_text) VALUES($1,$2,'fictional') RETURNING id`, [conv, author])).rows[0].id;
    await q('INSERT INTO chat_message_attachments(message_id,asset_id) VALUES($1,$2)', [msg, ids.attachedAsset]);
    ids.attachedQuarAsset = await asset('private-chat', 'QUARANTINED', 60);
    await q('INSERT INTO chat_message_attachments(message_id,asset_id) VALUES($1,$2)', [(await q(`INSERT INTO chat_messages(conversation_id,sender_id,message_text) VALUES($1,$2,'fictional') RETURNING id`, [conv, author])).rows[0].id, ids.attachedQuarAsset]);

    const tables = ['community_posts', 'community_comments', 'community_reactions', 'community_post_media', 'community_moderation_decisions',
      'community_reports', 'community_post_appeals', 'chat_attachment_uploads', 'media_assets', 'media_deletion_queue', 'persons', 'parent_links', 'audit_outbox'];
    const before: Record<string, number> = {};
    for (const t of tables) before[t] = await count(t);

    const dry = await retention.dryRun();
    expect(dry).toMatchObject({
      removed_community_posts: 3, // old, oldMedia, oldDecision
      removed_community_posts_held: 4, // openReport, openAppeal, recentDecision, legalHold
      chat_upload_intents_expired: 2,
      chat_uploaded_never_attached: 1,
      chat_assets_quarantined_stale: 2,
    });
    for (const t of tables) expect(await count(t)).toBe(before[t]);
    expect((await retention.status()).lastDryRun?.counts.removed_community_posts).toBe(3);

    const purged = await retention.purge();
    expect(purged).toMatchObject({ removed_community_posts: 3, chat_upload_intents_expired: 2, chat_uploaded_never_attached: 1, chat_assets_quarantined_stale: 2 });

    const exists = (id: string) => count('community_posts', `id='${id}'`);
    for (const k of ['live', 'recent', 'openReport', 'openAppeal', 'recentDecision', 'legalHold']) expect(await exists(ids[k])).toBe(1);
    for (const k of ['old', 'oldMedia', 'oldDecision']) expect(await exists(ids[k])).toBe(0);
    expect(await count('community_comments', `post_id='${ids.old}'`)).toBe(0);
    expect(await count('community_reactions', `post_id='${ids.old}'`)).toBe(0);
    // moderation evidence kept for held posts
    expect(await count('community_moderation_decisions')).toBe(2);
    expect(await count('community_post_appeals')).toBe(1);
    expect(await count('community_reports')).toBe(1);
    // removed post media queued, bytes not deleted inline
    expect(await count('media_assets', `id='${ids.oldAsset}' AND retention_status='DELETED'`)).toBe(1);
    expect(await count('media_deletion_queue', `asset_id='${ids.oldAsset}' AND status='PENDING'`)).toBe(1);
    expect(await count('media_assets', "retention_status='LEGAL_HOLD'")).toBe(1);

    // chat
    for (const k of ['pending', 'receiving', 'uploaded', 'quar']) expect(await count('chat_attachment_uploads', `id='${ids[k]}'`)).toBe(0);
    for (const k of ['pendingFresh', 'uploadedFresh', 'attachedIntent']) expect(await count('chat_attachment_uploads', `id='${ids[k]}'`)).toBe(1);
    for (const k of ['uploadedAsset', 'quarAsset', 'failedAsset']) {
      expect(await count('media_assets', `id='${ids[k]}' AND retention_status='DELETED'`)).toBe(1);
      expect(await count('media_deletion_queue', `asset_id='${ids[k]}' AND status='PENDING'`)).toBe(1);
    }
    for (const k of ['uploadedFreshAsset', 'quarYoungAsset', 'attachedAsset', 'attachedQuarAsset']) {
      expect(await count('media_assets', `id='${ids[k]}' AND retention_status='ACTIVE'`)).toBe(1);
      expect(await count('media_deletion_queue', `asset_id='${ids[k]}'`)).toBe(0);
    }
    expect(await count('chat_message_attachments')).toBe(2);

    // genealogy and audit untouched, and the second run is idempotent
    expect(await count('persons')).toBe(before.persons);
    expect(await count('parent_links')).toBe(before.parent_links);
    expect(await count('audit_outbox')).toBe(before.audit_outbox);
    const again = await retention.purge();
    expect(again).toMatchObject({ removed_community_posts: 0, chat_upload_intents_expired: 0, chat_uploaded_never_attached: 0, chat_assets_quarantined_stale: 0 });
  }, 120_000);
});
