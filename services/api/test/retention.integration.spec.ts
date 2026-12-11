import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { AppModule } from '../src/app.module';
import { DatabaseService } from '../src/database/database.service';
import { UserRepository } from '../src/database/repositories/user.repository';
import { RetentionService } from '../src/modules/retention';
import { createDisposableDatabase, DisposableDatabase, assertDatabaseIsolation } from './helpers/disposable-db';

describe('R1-2 retention jobs (real PostgreSQL)', () => {
  let iso: DisposableDatabase;
  let app: INestApplication;
  let db: DatabaseService;
  let retention: RetentionService;
  let u: string;
  let u2: string;
  let personId: string;
  let parentLinkIds = 0;
  const hash = (n: number) => String(n).padStart(64, 'a').replace(/[^a-f0-9]/g, 'a');

  const q = (sql: string, p: unknown[] = []) => db.query(sql, p);
  const days = (n: number) => `now() - interval '${n} days'`;
  const count = async (table: string, where = 'TRUE') => Number((await q(`SELECT count(*)::int n FROM ${table} WHERE ${where}`)).rows[0].n);

  beforeAll(async () => {
    iso = await createDisposableDatabase('retention');
    await assertDatabaseIsolation(iso.client, iso.dbName);
    process.env.DB_NAME = iso.dbName;
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    db = moduleRef.get(DatabaseService);
    retention = moduleRef.get(RetentionService);
    const users = moduleRef.get(UserRepository);
    u = (await users.findOrCreateByPhone('+9779848100001')).id;
    u2 = (await users.findOrCreateByPhone('+9779848100002')).id;
    const branch = (await q("INSERT INTO branches(code,name_nepali,name_english) VALUES ('RET1','परीक्षण','Fictional Retention') RETURNING id")).rows[0].id;
    personId = (await q(
      `INSERT INTO persons(branch_id, generation, gender, living_status, birth_year_bs, birth_date_ad, is_claimed)
       VALUES($1,1,'MALE','LIVING',2030,'1973-05-01',FALSE) RETURNING id`, [branch])).rows[0].id;
    await q("INSERT INTO person_names(person_id, language, first_name, last_name, full_name, is_primary) VALUES($1,'en','Fictional','Elder','Fictional Elder',TRUE)", [personId]);
    await q("INSERT INTO audit_outbox(action, entity_type, entity_id) VALUES ('TEST','x','1')");
    parentLinkIds = await count('parent_links');
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await iso?.cleanup?.();
  });

  async function seed() {
    // user_sessions: old revoked / old expired / fresh
    for (const [rev, exp] of [[days(40), days(-5)], [null, days(40)], [null, days(-5)], [days(5), days(-5)]] as const) {
      await q(`INSERT INTO user_sessions(user_id, refresh_token_hash, device_platform, expires_at, revoked_at)
               VALUES ($1, $2, 'web', ${exp}, ${rev ?? 'NULL'})`, [u, randomUUID()]);
    }
    // push tokens
    await q(`INSERT INTO push_token_registrations(user_id, session_family_id, platform, token_hash, token_envelope, generation, expires_at, created_at, updated_at)
             VALUES ($1,$2,'ANDROID',$3,'env',$4, now() + interval '1 day', ${days(200)}, ${days(100)})`, [u, randomUUID(), hash(1), randomUUID()]);
    await q(`INSERT INTO push_token_registrations(user_id, session_family_id, platform, token_hash, token_envelope, generation, expires_at)
             VALUES ($1,$2,'ANDROID',$3,'env',$4, now() + interval '1 day')`, [u2, randomUUID(), hash(2), randomUUID()]);
    await q(`INSERT INTO devices(user_id, push_token, device_platform, last_active_at) VALUES ($1,'fictional-old','android',${days(100)}),($1,'fictional-new','android',${days(1)})`, [u]);
    // access invites: old used (cutoff by used_at), recent used, old open-but-expired, open fresh
    await q(`INSERT INTO access_invites(destination_hash, destination_hint, channel, issuer_kind, status, expires_at, used_by, used_at, created_at)
             VALUES ($1,'f***@example.test','email','system','used', ${days(100)}, $2, ${days(100)}, ${days(200)})`, [hash(10), u]);
    await q(`INSERT INTO access_invites(destination_hash, destination_hint, channel, issuer_kind, status, expires_at, used_by, used_at, created_at)
             VALUES ($1,'g***@example.test','email','system','used', ${days(10)}, $2, ${days(10)}, ${days(20)})`, [hash(11), u]);
    await q(`INSERT INTO access_invites(destination_hash, destination_hint, channel, issuer_kind, status, expires_at, created_at)
             VALUES ($1,'h***@example.test','email','system','issued', ${days(100)}, ${days(200)})`, [hash(12)]);
    await q(`INSERT INTO access_invites(destination_hash, destination_hint, channel, issuer_kind, status, expires_at)
             VALUES ($1,'i***@example.test','email','system','issued', now() + interval '10 days')`, [hash(13)]);
    // dispatches + inbox share an outbox row
    const ob = (await q("INSERT INTO audit_outbox(action, entity_type, entity_id) VALUES ('NOTE','x','2') RETURNING id")).rows[0].id;
    const ob2 = (await q("INSERT INTO audit_outbox(action, entity_type, entity_id) VALUES ('NOTE','x','3') RETURNING id")).rows[0].id;
    for (const [o, age, st] of [[ob, 100, 'SENT'], [ob2, 100, 'PENDING'], [ob, 10, 'SENT']] as const) {
      await q(`INSERT INTO notification_dispatches(outbox_id, recipient_user_id, channel, event_type, payload, delivery_status, created_at)
               VALUES ($1,$2,$3,'X','{}',$4, ${days(age)})`, [o, u, `ch${age}${st}`, st]);
    }
    await q(`INSERT INTO notification_inbox(outbox_id, recipient_user_id, category, action, message, destination, created_at)
             VALUES ($1,$2,'EVENT','X','m','/calendar', now() - interval '400 days'), ($3,$2,'EVENT','X','m','/calendar', now() - interval '10 days')`, [ob, u, ob2]);
    // reports
    const post = (await q(`INSERT INTO community_posts(author_user_id, content, title) VALUES ($1,'fictional','t') RETURNING id`, [u2])).rows[0].id;
    await q(`INSERT INTO community_reports(post_id, reporter_user_id, reason, status, resolved_at, created_at)
             VALUES ($1,$2,'fictional reason','RESOLVED', ${days(900)}, ${days(950)})`, [post, u]);
    await q(`INSERT INTO community_reports(post_id, reporter_user_id, reason, status, resolved_at, created_at)
             VALUES ($1,$2,'fictional reason','RESOLVED', ${days(30)}, ${days(60)})`, [post, u2]);
    // comments: old removed (purgeable), recent removed, old removed with a report (kept)
    const cOld = (await q(`INSERT INTO community_comments(post_id, author_user_id, content, deleted_at) VALUES ($1,$2,'x', ${days(200)}) RETURNING id`, [post, u])).rows[0].id;
    await q(`INSERT INTO community_comments(post_id, author_user_id, content, deleted_at) VALUES ($1,$2,'x', ${days(20)})`, [post, u]);
    const cRep = (await q(`INSERT INTO community_comments(post_id, author_user_id, content, deleted_at) VALUES ($1,$2,'x', ${days(200)}) RETURNING id`, [post, u])).rows[0].id;
    await q(`INSERT INTO community_comment_reports(comment_id, reporter_user_id, category, reason, status, resolved_at, created_at)
             VALUES ($1,$2,'ABUSE','fictional reason','KEPT', ${days(900)}, ${days(950)})`, [cRep, u2]);
    void cOld;
    // chat report
    const conv = (await q("INSERT INTO chat_conversations(is_group, created_by) VALUES (FALSE,$1) RETURNING id", [u])).rows[0].id;
    const msg = (await q("INSERT INTO chat_messages(conversation_id, sender_id, message_text) VALUES ($1,$2,'fictional') RETURNING id", [conv, u2])).rows[0].id;
    await q(`INSERT INTO chat_message_reports(message_id, reporter_id, reason, status, created_at, resolved_by, resolved_at, resolution_note)
             VALUES ($1,$2,'fictional','DISMISSED', ${days(900)}, $3, ${days(900)}, 'ok')`, [msg, u, u2]);
    // claims / change requests / link requests
    for (const [age, st] of [[900, 'APPROVED'], [30, 'APPROVED'], [900, 'PENDING_TIER1']] as const) {
      await q(`INSERT INTO profile_claims(target_person_id, claimant_user_id, status, relationship_description, known_family_members, review_notes, updated_at)
               VALUES ($1,$2,$3,'fictional relation','{"k":1}','fictional note', ${days(age)})`, [personId, u, st]);
      await q(`INSERT INTO genealogy_change_requests(target_person_id, requester_user_id, request_type, status, proposed_changes, reason, updated_at)
               VALUES ($1,$2,'UPDATE_PERSON',$3,'{"a":1}','fictional reason', ${days(age)})`, [personId, u, st]);
    }
    const p2 = (await q(`INSERT INTO persons(branch_id, generation, gender, living_status, is_claimed)
                         SELECT branch_id, 2, 'FEMALE','LIVING',FALSE FROM persons WHERE id=$1 RETURNING id`, [personId])).rows[0].id;
    for (const [age, st] of [[900, 'declined'], [30, 'declined']] as const) {
      await q(`INSERT INTO link_requests(parent_person_id, parent_account_id, child_account_id, proposer_account_id, proposer_relation, status, expires_at, review_reason, updated_at)
               VALUES ($1,$2,$3,$2,'CHILD_OF_ME',$4, now(), 'fictional reason', ${days(age)})`, [personId, u, age === 900 ? u2 : u, st]);
    }
    void p2;
  }

  it('dry run counts expired rows per category and deletes nothing; enabled run purges only expired rows', async () => {
    await seed();
    const tables = ['user_sessions', 'push_token_registrations', 'devices', 'access_invites', 'notification_dispatches', 'notification_inbox',
      'community_reports', 'community_comment_reports', 'chat_message_reports', 'community_comments', 'profile_claims', 'genealogy_change_requests', 'link_requests'];
    const before: Record<string, number> = {};
    for (const t of tables) before[t] = await count(t);
    const personsBefore = await count('persons');
    const namesBefore = await count('person_names');
    const auditBefore = await count('audit_outbox');

    const dry = await retention.dryRun();
    expect(dry).toEqual({
      sessions: 2, push_tokens: 1, device_push_tokens: 1, access_invite_destinations: 2, notification_dispatches: 1,
      inbox_items: 1, community_post_report_reporters: 1, community_comment_report_reporters: 1, chat_report_reporters: 1,
      removed_community_comments: 1, closed_claim_payloads: 1, closed_change_request_payloads: 1, closed_link_request_payloads: 1,
      removed_community_posts: 0, removed_community_posts_held: 0, chat_upload_intents_expired: 0, chat_uploaded_never_attached: 0, chat_assets_quarantined_stale: 0, evidence_assets_expired: 0, chat_conversations_deleted: 0, chat_conversations_held: 0,
    });
    for (const t of tables) expect(await count(t)).toBe(before[t]);
    expect(await count('access_invites', 'destination_hash IS NOT NULL')).toBe(4);
    const status = await retention.status();
    expect(status.lastDryRun?.counts.sessions).toBe(2);

    const purged = await retention.purge();
    expect(purged).toEqual(dry);
    expect(await count('user_sessions')).toBe(before.user_sessions - 2);
    expect(await count('push_token_registrations')).toBe(before.push_token_registrations - 1);
    expect(await count('devices')).toBe(before.devices);
    expect(await count('devices', "push_token = 'fictional-new'")).toBe(1);
    expect(await count('devices', 'push_token IS NULL')).toBe(1);
    expect(await count('access_invites')).toBe(before.access_invites);
    expect(await count('access_invites', 'destination_hash IS NULL')).toBe(2);
    expect(await count('access_invites', "destination_hash IS NOT NULL AND destination_hint <> ''")).toBe(2);
    expect(await count('notification_dispatches')).toBe(before.notification_dispatches - 1);
    expect(await count('notification_dispatches', "delivery_status = 'PENDING'")).toBe(1);
    expect(await count('notification_inbox')).toBe(before.notification_inbox - 1);
    for (const [t, col] of [['community_reports', 'reporter_user_id'], ['community_comment_reports', 'reporter_user_id'], ['chat_message_reports', 'reporter_id']] as const) {
      expect(await count(t)).toBe(before[t]);
      expect(await count(t, `${col} IS NULL`)).toBe(1);
    }
    expect(await count('community_reports', 'reporter_user_id IS NOT NULL')).toBe(1);
    expect(await count('community_comments')).toBe(before.community_comments - 1);
    expect(await count('profile_claims', "relationship_description = '' AND known_family_members IS NULL")).toBe(1);
    expect(await count('profile_claims', "relationship_description = 'fictional relation'")).toBe(2);
    expect(await count('genealogy_change_requests', "reason = '' AND proposed_changes = '{}'::jsonb")).toBe(1);
    expect(await count('link_requests', 'review_reason IS NULL AND personal_data_redacted_at IS NOT NULL')).toBe(1);
    expect(await count('link_requests', "review_reason = 'fictional reason'")).toBe(1);

    // I-1 and audit are untouched.
    expect(await count('persons')).toBe(personsBefore);
    expect(await count('person_names')).toBe(namesBefore);
    expect(await count('parent_links')).toBe(parentLinkIds);
    expect(await count('audit_outbox')).toBe(auditBefore);

    // Idempotent: a second purge finds nothing.
    const again = await retention.purge();
    expect(Object.values(again).every((n) => n === 0)).toBe(true);
  }, 120_000);
});
