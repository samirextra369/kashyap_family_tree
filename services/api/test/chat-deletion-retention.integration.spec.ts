import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { AppModule } from '../src/app.module';
import { DatabaseService } from '../src/database/database.service';
import { UserRepository } from '../src/database/repositories/user.repository';
import { Role } from '@kashyap/contracts';
import { ChatService } from '../src/modules/chat/chat.service';
import { RetentionService } from '../src/modules/retention';
import { createDisposableDatabase, DisposableDatabase, assertDatabaseIsolation } from './helpers/disposable-db';

describe('R1-11 chat deletion and retention (MSG-08, real PostgreSQL)', () => {
  let iso: DisposableDatabase;
  let app: INestApplication;
  let db: DatabaseService;
  let chat: ChatService;
  let retention: RetentionService;
  let a: string;
  let b: string;
  let c: string;
  const q = (sql: string, p: unknown[] = []) => db.query(sql, p);
  const count = async (table: string, where = 'TRUE') => Number((await q(`SELECT count(*)::int n FROM ${table} WHERE ${where}`)).rows[0].n);
  const user = (id: string) => ({ id, roles: [Role.VERIFIED_MEMBER], branchIds: [branch], roleAssignments: [{ role: Role.VERIFIED_MEMBER, branchId: branch }] }) as never;
  let branch: string;

  beforeAll(async () => {
    iso = await createDisposableDatabase('chatdel');
    await assertDatabaseIsolation(iso.client, iso.dbName);
    process.env.DB_NAME = iso.dbName;
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    db = moduleRef.get(DatabaseService);
    chat = moduleRef.get(ChatService);
    retention = moduleRef.get(RetentionService);
    const users = moduleRef.get(UserRepository);
    a = (await users.findOrCreateByPhone('+9779848300001')).id;
    b = (await users.findOrCreateByPhone('+9779848300002')).id;
    c = (await users.findOrCreateByPhone('+9779848300003')).id;
    branch = (await q("INSERT INTO branches(code,name_nepali,name_english) VALUES('DEL_A','परीक्षण','Fictional A') RETURNING id")).rows[0].id;
    for (const u of [a, b, c]) {
      await users.assignRole(u, Role.VERIFIED_MEMBER, branch);
      const person = (await q("INSERT INTO persons(gender,living_status,generation,branch_id,birth_year_bs,is_claimed,claimed_user_id) VALUES('MALE','LIVING',3,$1,2040,true,$2) RETURNING id", [branch, u])).rows[0];
      await q('UPDATE user_accounts SET person_id=$2 WHERE id=$1', [u, person.id]);
    }
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await iso?.cleanup?.();
  });

  const asset = async (status = 'ACTIVE') => (await q(
    `INSERT INTO media_assets(uploader_user_id,storage_key,bucket,file_name,mime_type,byte_size,is_private,quarantine_status,retention_status,storage_path)
     VALUES($1,$2::varchar,'private-chat','f.png','image/png',10,TRUE,'CLEAN',$3,$2::varchar) RETURNING id`,
    [a, `k/${Math.random().toString(36).slice(2)}`, status])).rows[0].id as string;
  const convo = async (opts: { direct?: boolean; closedDaysAgo?: number; key?: string }) => {
    const id = (await q(
      `INSERT INTO chat_conversations(conversation_type,is_group,direct_key,created_by,closed_at)
       VALUES($1,$2,$3,$4,${opts.closedDaysAgo === undefined ? 'NULL' : `now() - interval '${opts.closedDaysAgo} days'`}) RETURNING id`,
      [opts.direct ? 'DIRECT' : 'GROUP', !opts.direct, opts.direct ? opts.key ?? `${a}:${b}` : null, a])).rows[0].id as string;
    for (const u of opts.direct ? [a, b] : [a, b, c]) await q('INSERT INTO chat_participants(conversation_id,user_id) VALUES($1,$2)', [id, u]);
    return id;
  };
  const message = async (conv: string, withAsset?: string) => {
    const id = (await q(`INSERT INTO chat_messages(conversation_id,sender_id,message_text) VALUES($1,$2,'fictional') RETURNING id`, [conv, a])).rows[0].id as string;
    if (withAsset) await q('INSERT INTO chat_message_attachments(message_id,asset_id) VALUES($1,$2)', [id, withAsset]);
    return id;
  };
  const exists = (conv: string) => count('chat_conversations', `id='${conv}'`);

  it('one side deleting keeps everything for the other; both sides deleting hard-deletes after the run', async () => {
    const conv = await convo({ direct: true });
    const asset1 = await asset();
    await message(conv, asset1);
    await message(conv);
    await chat.deleteConversation(conv, user(a));
    expect((await chat.list(user(a))).map((r: { id: string }) => r.id)).not.toContain(conv);
    expect((await chat.list(user(b))).map((r: { id: string }) => r.id)).toContain(conv);
    expect(await chat.messages(conv, user(a))).toHaveLength(0);
    expect(await chat.messages(conv, user(b))).toHaveLength(2);

    expect(await retention.purge()).toMatchObject({ chat_conversations_deleted: 0 });
    expect(await count('chat_messages', `conversation_id='${conv}'`)).toBe(2);

    // The other side writing again brings it back for a, with only the new message.
    await chat.send(conv, user(b), { content: 'new fictional', clientMessageId: '11111111-1111-4111-8111-111111111111' });
    expect((await chat.list(user(a))).map((r: { id: string }) => r.id)).toContain(conv);
    expect((await chat.messages(conv, user(a))).map((m) => m.content)).toEqual(['new fictional']);

    await chat.deleteConversation(conv, user(a));
    await chat.deleteConversation(conv, user(b));
    const dry = await retention.dryRun();
    expect(dry.chat_conversations_deleted).toBe(1);
    expect(await exists(conv)).toBe(1);

    const purged = await retention.purge();
    expect(purged.chat_conversations_deleted).toBe(1);
    expect(await exists(conv)).toBe(0);
    expect(await count('chat_messages', `conversation_id='${conv}'`)).toBe(0);
    expect(await count('chat_message_attachments', `asset_id='${asset1}'`)).toBe(0);
    expect(await count('media_assets', `id='${asset1}' AND retention_status='DELETED'`)).toBe(1);
    expect(await count('media_deletion_queue', `asset_id='${asset1}' AND status='PENDING'`)).toBe(1);
    expect(await count('audit_outbox', "action='CHAT_CONVERSATION_DELETED_FOR_MEMBER'")).toBeGreaterThanOrEqual(3);

    const again = await retention.purge(); // idempotent
    expect(again.chat_conversations_deleted).toBe(0);
    expect(await count('media_deletion_queue', `asset_id='${asset1}'`)).toBe(1);
  });

  it('closed group: deleted after 90 days, kept before; open report and legal hold keep it', async () => {
    const young = await convo({ closedDaysAgo: 30 });
    const old = await convo({ closedDaysAgo: 100 });
    const open = await convo({ closedDaysAgo: 100 });
    const hold = await convo({ closedDaysAgo: 100 });
    const live = await convo({});
    const oldAsset = await asset();
    for (const id of [young, old, open, live]) await message(id, id === old ? oldAsset : undefined);
    const reported = await message(open);
    await q(`INSERT INTO chat_message_reports(message_id,reporter_id,reason) VALUES($1,$2,'fictional reason')`, [reported, b]);
    await message(hold, await asset('LEGAL_HOLD'));

    const dry = await retention.dryRun();
    expect(dry).toMatchObject({ chat_conversations_deleted: 1, chat_conversations_held: 2 });
    expect(await exists(old)).toBe(1);

    await retention.purge();
    expect(await exists(old)).toBe(0);
    expect(await count('media_deletion_queue', `asset_id='${oldAsset}'`)).toBe(1);
    for (const id of [young, open, hold, live]) expect(await exists(id)).toBe(1);
    expect(await count('chat_message_reports')).toBe(1);
    expect((await retention.status()).lastPurge?.counts.chat_conversations_held).toBe(2);
  });
});
