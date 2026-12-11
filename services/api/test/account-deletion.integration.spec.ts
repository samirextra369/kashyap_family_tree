import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createHmac, randomUUID } from 'crypto';
import { AppModule } from '../src/app.module';
import { CaptureEmailProvider, EmailProvider } from '../src/modules/auth/email/email-provider';
import { AccountDeletionService } from '../src/modules/profile/account-deletion.service';
import { RedisService } from '../src/redis/redis.service';
import { createDisposableDatabase, DisposableDatabase } from './helpers/disposable-db';

const DAY = 86400000;

/** PRF-09 / doc 19 section 2: OTP request, 30-day grace, cancel by sign-in, worker completion. Fictional data only. */
describe('Account deletion flow (PRF-09)', () => {
  let app: INestApplication;
  let db: DisposableDatabase;
  let base: string;
  let redis: RedisService;
  let job: AccountDeletionService;
  const capture = new CaptureEmailProvider();
  const post = async (path: string, body: unknown, token?: string) => {
    const response = await fetch(base + path, { method: 'POST', headers: {
      'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}),
    }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as any };
  };
  const signIn = async (email: string) => {
    const destination = createHmac('sha256', process.env.EMAIL_OTP_HASH_KEY!).update('destination:' + email).digest('hex');
    await redis.del('email:cooldown:' + destination, 'email:budget:' + destination);
    const begun = await post('/auth/email/request', { email });
    expect(begun.status).toBe(200);
    const code = capture.takeCode(email)!;
    return post('/auth/email/native/verify', { otpSessionId: begun.body.otpSessionId, code,
      deviceInfo: { deviceId: 'synthetic-device', platform: 'android', appVersion: '1.0.0' } });
  };
  const requestDeletion = async (email: string, token: string) => {
    await db.client.query("DELETE FROM auth_challenges WHERE action='ACCOUNT_DELETION'");
    const challenge = await post('/profile/delete-challenge', {}, token);
    expect(challenge.status).toBe(201);
    const otp = capture.takeCode(email)!;
    expect(otp).toMatch(/^\d{6}$/);
    return post('/profile/delete', { challengeId: challenge.body.challengeId, otp }, token);
  };
  const user = async (id: string) => (await db.client.query('SELECT * FROM user_accounts WHERE id=$1', [id])).rows[0];
  const auditRows = async (id: string, action: string) =>
    (await db.client.query('SELECT * FROM audit_outbox WHERE entity_id=$1 AND action=$2', [id, action])).rows;

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.EMAIL_OTP_HASH_KEY = 'isolated-deletion-test-key-at-least-32-characters';
    db = await createDisposableDatabase('account_deletion');
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(EmailProvider).useValue(capture).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    await app.init();
    await app.listen(0);
    base = 'http://127.0.0.1:' + app.getHttpServer().address().port;
    redis = app.get(RedisService);
    job = app.get(AccountDeletionService);
  }, 60000);

  afterAll(async () => { await app?.close(); await db?.cleanup(); });

  it('requests with OTP, cancels on sign-in, ignores early runs, then completes once and stays idempotent', async () => {
    const email = 'deletion-' + randomUUID() + '@example.org';
    const first = await signIn(email);
    expect(first.status).toBe(200);
    expect(first.body.accountDeletionCancelled).toBeUndefined();
    const userId: string = first.body.user.id;

    // Fixture: a claimed Person with a parent edge, one chat message, one community post.
    const q = (text: string, params: unknown[] = []) => db.client.query(text, params);
    const person = (await q("INSERT INTO persons(generation,gender,living_status,is_claimed,claimed_user_id) VALUES(2,'FEMALE','LIVING',TRUE,$1) RETURNING id", [userId])).rows[0].id;
    const parent = (await q("INSERT INTO persons(generation,gender,living_status) VALUES(1,'MALE','LIVING') RETURNING id")).rows[0].id;
    await q("INSERT INTO person_names(person_id,language,first_name,last_name,full_name,is_primary) VALUES($1,'en','Fictional','Member','Fictional Member',TRUE)", [person]);
    await q("INSERT INTO parent_links(parent_id,child_id,confidence) VALUES($1,$2,'VERIFIED')", [parent, person]);
    await q('UPDATE user_accounts SET person_id=$2 WHERE id=$1', [userId, person]);
    const claim = (await q("INSERT INTO profile_claims(target_person_id,claimant_user_id,relationship_description,status) VALUES($1,$2,'Fictional claim','APPROVED') RETURNING id", [person, userId])).rows[0].id;
    const conversation = (await q('INSERT INTO chat_conversations(is_group,title,created_by) VALUES(TRUE,$1,$2) RETURNING id', ['Fictional group', userId])).rows[0].id;
    await q('INSERT INTO chat_participants(conversation_id,user_id) VALUES($1,$2)', [conversation, userId]);
    await q("INSERT INTO chat_messages(conversation_id,sender_id,message_text) VALUES($1,$2,'fictional message text')", [conversation, userId]);
    await q("INSERT INTO community_posts(author_user_id,content) VALUES($1,'fictional post')", [userId]);
    const before = (await q('SELECT gender,living_status,generation FROM persons WHERE id=$1', [person])).rows[0];

    // 1. Request confirmed by OTP. A wrong OTP schedules nothing.
    const wrong = await post('/profile/delete', { otp: '000000' }, first.body.accessToken);
    expect(wrong.status).toBe(401);
    expect((await user(userId)).deletion_effective_at).toBeNull();
    const requested = await requestDeletion(email, first.body.accessToken);
    expect(requested.status).toBe(201);
    expect(requested.body).toMatchObject({ success: true, scheduled: true, genealogyPreserved: true });
    const row = await user(userId);
    expect(new Date(row.deletion_effective_at).getTime() - new Date(row.deletion_requested_at).getTime()).toBe(30 * DAY);
    expect(row.deleted_at).toBeNull();
    expect((await q('SELECT 1 FROM user_sessions WHERE user_id=$1', [userId])).rows).toHaveLength(0);
    expect(await auditRows(userId, 'ACCOUNT_DELETION_REQUESTED')).toHaveLength(1);

    // 2. Signing in during the grace period cancels and tells the client.
    const again = await signIn(email);
    expect(again.status).toBe(200);
    expect(again.body.accountDeletionCancelled).toBe(true);
    expect((await user(userId)).deletion_effective_at).toBeNull();
    expect(await auditRows(userId, 'ACCOUNT_DELETION_CANCELLED')).toHaveLength(1);
    expect((await job.runDue(new Date(Date.now() + 40 * DAY))).completed).toBe(0);

    // 3. A second request. The job before the grace period ended does nothing.
    expect((await requestDeletion(email, again.body.accessToken)).status).toBe(201);
    expect(await job.runDue(new Date(Date.now() + 29 * DAY))).toEqual({ completed: 0, skipped: 0 });
    expect((await user(userId)).deleted_at).toBeNull();
    expect((await q('SELECT 1 FROM account_email_identities WHERE user_id=$1', [userId])).rows).toHaveLength(1);

    // 4. After the grace period the job completes every step.
    expect((await job.runDue(new Date(Date.now() + 31 * DAY))).completed).toBe(1);
    const gone = await user(userId);
    expect(gone.deleted_at).not.toBeNull();
    expect(gone).toMatchObject({ is_active: false, phone_number: null, person_id: null, avatar_asset_id: null });
    expect((await q('SELECT 1 FROM account_email_identities WHERE user_id=$1 OR email=$2', [userId, email])).rows).toHaveLength(0);
    for (const table of ['user_sessions', 'push_token_registrations', 'devices', 'notification_preferences', 'user_roles']) {
      expect((await q(`SELECT 1 FROM ${table} WHERE user_id=$1`, [userId])).rows).toHaveLength(0);
    }
    const kept = (await q('SELECT * FROM persons WHERE id=$1', [person])).rows[0];
    expect(kept).toMatchObject({ is_claimed: false, claimed_user_id: null, ...before });
    expect((await q('SELECT 1 FROM person_names WHERE person_id=$1', [person])).rows).toHaveLength(1);
    expect((await q('SELECT 1 FROM parent_links WHERE parent_id=$1 AND child_id=$2', [parent, person])).rows).toHaveLength(1);
    expect((await q('SELECT status,review_notes FROM profile_claims WHERE id=$1', [claim])).rows[0])
      .toEqual({ status: 'REVOKED', review_notes: 'account_deleted' });
    expect((await q('SELECT message_text,deleted_at FROM chat_messages WHERE sender_id=$1', [userId])).rows[0])
      .toMatchObject({ message_text: '', deleted_at: expect.any(Date) });
    expect((await q('SELECT status FROM community_posts WHERE author_user_id=$1', [userId])).rows[0].status).toBe('DELETED');

    // 5. Confirmation email went to the former address through the provider.
    expect(capture.notices).toEqual([email]);

    // 6. Audit row has ids and counts only.
    const audit = await auditRows(userId, 'ACCOUNT_DELETION_COMPLETED');
    expect(audit).toHaveLength(1);
    const text = JSON.stringify(audit[0]);
    expect(text).not.toContain(email);
    expect(text).not.toContain('Fictional');
    expect(audit[0].new_value).toMatchObject({ genealogyPreserved: true, personUnclaimed: true, claimsClosed: 1 });

    // Idempotent second run; the address can register again as a new account.
    expect(await job.runDue(new Date(Date.now() + 32 * DAY))).toEqual({ completed: 0, skipped: 0 });
    expect(capture.notices).toHaveLength(1);
    expect(await auditRows(userId, 'ACCOUNT_DELETION_COMPLETED')).toHaveLength(1);
    const reborn = await signIn(email);
    expect(reborn.status).toBe(200);
    expect(reborn.body.user.id).not.toBe(userId);
  }, 120000);
});
