import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { createHash, randomBytes, randomUUID } from 'crypto';
import { AppModule } from '../src/app.module';
import { DatabaseService } from '../src/database/database.service';
import { UserRepository } from '../src/database/repositories/user.repository';
import { loadAppConfig } from '../src/platform/config/app-config';
import { PushBatchPolicy, PushBatchService } from '../src/modules/notifications/push-batch.service';
import { NotificationDispatcherService } from '../src/modules/notifications/notification-dispatcher.service';
import { PUSH_NOTIFICATION_PROVIDER } from '../src/modules/notifications/push-provider.interface';
import { sealPushToken } from '../src/modules/notifications/push-token.crypto';
import { calendarNoticeEligibility } from '../src/modules/calendar/calendar-eligibility';
import { FakePushProvider } from './helpers/fake-push-provider';
import { assertDatabaseIsolation, createDisposableDatabase, DisposableDatabase } from './helpers/disposable-db';

/** E0-6 / EVT-04: batched, parallel push sends proven against a real database and a fictional FCM client. */
describe('Batched push lane (real PostgreSQL, fictional FCM)', () => {
  let iso: DisposableDatabase, app: INestApplication, db: DatabaseService, users: UserRepository, dispatcher: NotificationDispatcherService;
  const fake = new FakePushProvider();
  const saved = { active: process.env.PUSH_TOKEN_ACTIVE_KEY_ID, keys: process.env.PUSH_TOKEN_KEYS_JSON, provider: process.env.PUSH_PROVIDER };
  const open: PushBatchPolicy = { noticeEligibility: calendarNoticeEligibility('nr', 'o', 'e', 'cu'), resumeAt: () => null };
  const lane = (batchSize: number, parallel: number) => new PushBatchService(db, fake,
    { push: { batchSize, maxParallelBatches: parallel, idleIntervalMs: 5000, backlogIntervalMs: 250 } } as never);
  let host: string, serial = 0;

  /** Bulk fixture: one event, n invited users with a verified session and one device each, and n due day-reminder dispatches. */
  async function seed(n: number, action = 'CALENDAR_EVENT_DAY_REMINDER') {
    const tag = ++serial;
    const event = (await db.query(`INSERT INTO calendar_events(title,event_type,starts_at,host_user_id,audience_scope)
      VALUES('Fictional reminder event','GENERAL_EVENT',NOW(),$1,'COMMUNITY') RETURNING id`, [host])).rows[0].id as string;
    const phones = Array.from({ length: n }, (_, i) => '+9779' + String(tag).padStart(2, '0') + String(i).padStart(7, '0'));
    const userIds = (await db.query(`INSERT INTO user_accounts(phone_number) SELECT unnest($1::text[]) RETURNING id,phone_number`, [phones])).rows
      .sort((a: { phone_number: string }, b: { phone_number: string }) => a.phone_number.localeCompare(b.phone_number)).map((r: { id: string }) => r.id) as string[];
    await db.query(`INSERT INTO event_invitations(event_id,invited_user_id) SELECT $1,unnest($2::uuid[])`, [event, userIds]);
    await db.query(`INSERT INTO user_sessions(user_id,refresh_token_hash,device_platform,expires_at)
      SELECT unnest($1::uuid[]),'fictional-hash','ANDROID',NOW()+INTERVAL '1 day'`, [userIds]);
    const sessions = (await db.query('SELECT user_id,session_family_id FROM user_sessions WHERE user_id=ANY($1::uuid[])', [userIds])).rows as { user_id: string; session_family_id: string }[];
    const family = new Map(sessions.map(s => [s.user_id, s.session_family_id]));
    const regs = userIds.map(user => {
      const id = randomUUID(), generation = randomUUID(), token = 'fictional-token-' + randomBytes(24).toString('hex');
      return { id, user, generation, token, family: family.get(user)!,
        envelope: sealPushToken(token, JSON.stringify([id, user, family.get(user), 'ANDROID', generation])) };
    });
    await db.query(`INSERT INTO push_token_registrations(id,user_id,session_family_id,platform,token_hash,token_envelope,generation,expires_at)
      SELECT x.id,x.u,x.f,'ANDROID',x.h,x.e,x.g,NOW()+INTERVAL '30 days' FROM unnest($1::uuid[],$2::uuid[],$3::uuid[],$4::text[],$5::text[],$6::uuid[]) x(id,u,f,h,e,g)`,
      [regs.map(r => r.id), userIds, regs.map(r => r.family), regs.map(r => createHash('sha256').update(r.token).digest('hex')), regs.map(r => r.envelope), regs.map(r => r.generation)]);
    const outbox = userIds.map(() => randomUUID());
    await db.query(`INSERT INTO audit_outbox(id,action,entity_type,entity_id,actor_id,notification_status)
      SELECT unnest($1::uuid[]),$2,'CALENDAR_EVENT',$3,$4,'PROCESSED'`, [outbox, action, event, host]);
    await db.query(`INSERT INTO calendar_notification_recipients(outbox_id,user_id,event_id,event_version)
      SELECT x.o,x.u,$3,1 FROM unnest($1::uuid[],$2::uuid[]) x(o,u)`, [outbox, userIds, event]);
    await db.query(`INSERT INTO notification_dispatches(outbox_id,recipient_user_id,channel,event_type,payload,delivery_status)
      SELECT x.o,x.u,'PUSH',$3::text,jsonb_build_object('action',$3::text,'outboxId',x.o),'PENDING' FROM unnest($1::uuid[],$2::uuid[]) x(o,u)`, [outbox, userIds, action]);
    return { event, userIds, tokens: regs.map(r => r.token), outbox };
  }
  /** Moves retry clocks into the past. The evidence trigger forbids editing a RETRY row, so the test lifts it briefly. */
  async function makeRetriesDue() {
    await db.transaction(async client => {
      await client.query('ALTER TABLE push_delivery_attempts DISABLE TRIGGER trg_push_attempt_evidence');
      await client.query("UPDATE push_delivery_attempts SET next_attempt_at=NOW()-INTERVAL '1 second' WHERE status='RETRY'");
      await client.query('ALTER TABLE push_delivery_attempts ENABLE TRIGGER trg_push_attempt_evidence');
      await client.query("UPDATE notification_dispatches SET next_retry_at=NOW()-INTERVAL '1 second' WHERE delivery_status='PENDING'");
    });
  }
  const statuses = async (ids: string[]) => Object.fromEntries((await db.query(
    `SELECT delivery_status,count(*)::int AS n FROM notification_dispatches WHERE recipient_user_id=ANY($1::uuid[]) GROUP BY 1`, [ids])).rows.map((r: { delivery_status: string; n: number }) => [r.delivery_status, r.n]));

  beforeAll(async () => {
    process.env.PUSH_TOKEN_ACTIVE_KEY_ID = 'integration';
    process.env.PUSH_TOKEN_KEYS_JSON = JSON.stringify({ integration: randomBytes(32).toString('base64') });
    process.env.PUSH_PROVIDER = 'fcm';
    iso = await createDisposableDatabase('push_batch'); await assertDatabaseIsolation(iso.client, iso.dbName);
    const module = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(PUSH_NOTIFICATION_PROVIDER).useValue(fake).compile();
    app = module.createNestApplication(); await app.init();
    db = module.get(DatabaseService); users = module.get(UserRepository); dispatcher = module.get(NotificationDispatcherService);
    await assertDatabaseIsolation(db, iso.dbName);
    host = (await users.findOrCreateByPhone('+9779800000001')).id;
  }, 120000);
  beforeEach(() => fake.reset());
  afterEach(async () => { await db.query("UPDATE notification_dispatches SET delivery_status='CANCELLED',worker_id=NULL,lease_expires_at=NULL WHERE delivery_status IN ('PENDING','PROCESSING')"); });
  afterAll(async () => {
    if (app) await app.close(); if (iso) await iso.drop();
    for (const [key, value] of [['PUSH_TOKEN_ACTIVE_KEY_ID', saved.active], ['PUSH_TOKEN_KEYS_JSON', saved.keys], ['PUSH_PROVIDER', saved.provider]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });

  it('EVT-04: dispatches 10,000 due event-day reminders in batches of at most 500 with bounded parallelism', async () => {
    const { userIds } = await seed(10000);
    fake.latencyMs = 50;
    const started = Date.now();
    let runs = 0;
    for (;;) {
      const run = await dispatcher.runPushBatchLane();
      if (!run || !run.claimed) break;
      runs++;
    }
    const seconds = (Date.now() - started) / 1000;
    console.info(`E0-6 throughput: 10000 reminders, ${fake.calls.length} FCM calls, ${runs} runs, ${seconds.toFixed(1)} s, max in flight ${fake.maxInFlight}`);
    expect(await statuses(userIds)).toEqual({ SENT: 10000 });
    expect(fake.calls.reduce((n, c) => n + c.size, 0)).toBe(10000);
    expect(Math.max(...fake.calls.map(c => c.size))).toBeLessThanOrEqual(500);
    expect(fake.calls.length).toBe(20);
    expect(fake.maxInFlight).toBeLessThanOrEqual(4);
    expect(fake.maxInFlight).toBeGreaterThan(1);
    expect([...fake.sent.values()].every(n => n === 1)).toBe(true);
    // 08:00 to 08:15 is 900 s. The lane may use a third of that window on a remote shared database.
    expect(seconds).toBeLessThan(300);
  }, 900000);

  it('never exceeds the configured parallelism and never resends a token across concurrent workers', async () => {
    const { userIds } = await seed(40);
    fake.latencyMs = 30;
    const a = lane(5, 2), b = lane(5, 2);
    await Promise.all([a.runOnce(open), b.runOnce(open), a.runOnce(open), b.runOnce(open)]);
    // Overlapping calls on one worker join one pass, so drain the remainder with bounded extra passes.
    for (let i = 0; i < 5 && (await statuses(userIds)).PENDING; i++) await Promise.all([a.runOnce(open), b.runOnce(open)]);
    expect(await statuses(userIds)).toEqual({ SENT: 40 });
    // Two workers x two lanes. Overlapping runOnce calls on the same worker join one pass (per-process cap);
    // before this fix the two concurrent a.runOnce calls could reach 8 in flight (seen: 7).
    expect(fake.maxInFlight).toBeLessThanOrEqual(4);
    expect(Math.max(...fake.calls.map(c => c.size))).toBeLessThanOrEqual(5);
    expect(fake.sent.size).toBe(40);
    expect([...fake.sent.values()].every(n => n === 1)).toBe(true);
    const single = lane(5, 2); fake.reset(); await seed(20); fake.latencyMs = 20;
    await single.runOnce(open);
    expect(fake.maxInFlight).toBeLessThanOrEqual(2);
  }, 120000);

  it('caps parallelism per process: overlapping runOnce calls on one worker join the same pass', async () => {
    await seed(40);
    fake.latencyMs = 40;
    const worker = lane(5, 2);
    const runs = await Promise.all([worker.runOnce(open), worker.runOnce(open), worker.runOnce(open)]);
    expect(runs[1]).toBe(runs[0]);
    expect(runs[2]).toBe(runs[0]);
    expect(fake.maxInFlight).toBeLessThanOrEqual(2);
  }, 120000);

  it('maps per-token errors: invalid tokens are deactivated, transient ones retry with backoff, accepted ones are never resent', async () => {
    const { userIds, tokens } = await seed(6);
    const [ok, unregistered, invalidArg, unavailable, quota] = tokens;
    fake.outcomes.set(unregistered, 'INVALID_TOKEN'); fake.outcomes.set(invalidArg, 'INVALID_TOKEN');
    fake.outcomes.set(unavailable, 'TRANSIENT'); fake.outcomes.set(quota, 'TRANSIENT');
    const worker = lane(6, 2);
    await worker.runOnce(open);
    expect(fake.sent.get(ok)).toBe(1);
    const attempts = (await db.query(`SELECT a.status,a.retry_count,a.next_attempt_at,d.delivery_status FROM push_delivery_attempts a
      JOIN notification_dispatches d ON d.id=a.dispatch_id WHERE d.recipient_user_id=ANY($1::uuid[])`, [userIds])).rows;
    const count = (s: string) => attempts.filter((r: { status: string }) => r.status === s).length;
    expect(count('ACCEPTED')).toBe(2); expect(count('INVALID_TOKEN')).toBe(2); expect(count('RETRY')).toBe(2);
    expect(attempts.filter((r: { status: string }) => r.status === 'RETRY').every((r: { next_attempt_at: Date; retry_count: number }) => r.retry_count === 1 && r.next_attempt_at.getTime() > Date.now())).toBe(true);
    expect((await db.query('SELECT count(*)::int AS n FROM push_token_registrations WHERE user_id=ANY($1::uuid[])', [userIds])).rows[0].n).toBe(4);
    expect(await statuses(userIds)).toEqual({ SENT: 2, SKIPPED: 2, PENDING: 2 });
    // Backoff holds the dispatch back, so an immediate second run sends nothing.
    fake.calls = []; await worker.runOnce(open); expect(fake.calls).toHaveLength(0);
    // Once due, only the failed devices are sent again; the accepted token is not.
    await makeRetriesDue();
    fake.outcomes.delete(unavailable); fake.outcomes.delete(quota);
    await worker.runOnce(open);
    expect(fake.calls.flatMap(c => c.tokens).sort()).toEqual([unavailable, quota].sort());
    expect(fake.sent.get(ok)).toBe(1);
    expect(await statuses(userIds)).toEqual({ SENT: 4, SKIPPED: 2 });
    const audit = (await db.query("SELECT new_value FROM audit_outbox WHERE action='PUSH_TOKEN_INVALIDATED' AND actor_id=ANY($1::text[])", [userIds])).rows;
    expect(audit).toHaveLength(2);
  }, 120000);

  it('gives up on a persistently transient token after five attempts', async () => {
    const { userIds, tokens } = await seed(1);
    fake.outcomes.set(tokens[0], 'TRANSIENT');
    const worker = lane(10, 1);
    for (let i = 0; i < 5; i++) {
      await worker.runOnce(open);
      await makeRetriesDue();
    }
    expect(fake.sent.get(tokens[0])).toBe(5);
    expect((await db.query('SELECT status FROM push_delivery_attempts a JOIN notification_dispatches d ON d.id=a.dispatch_id WHERE d.recipient_user_id=$1', [userIds[0]])).rows[0].status).toBe('REJECTED');
    expect(await statuses(userIds)).toEqual({ RECONCILIATION_REQUIRED: 1 });
  });

  it('holds a whole-call failure as UNKNOWN and never resends it, including after a crash left SENDING attempts', async () => {
    const { userIds, tokens } = await seed(4);
    fake.failWholeCall = true;
    const worker = lane(4, 1);
    await worker.runOnce(open);
    expect(fake.calls).toHaveLength(1);
    expect(await statuses(userIds)).toEqual({ RECONCILIATION_REQUIRED: 4 });
    expect((await db.query("SELECT status FROM push_delivery_attempts a JOIN notification_dispatches d ON d.id=a.dispatch_id WHERE d.recipient_user_id=ANY($1::uuid[])", [userIds])).rows.every((r: { status: string }) => r.status === 'SENDING' || r.status === 'UNKNOWN')).toBe(true);
    // Simulated crash: lease expiry turns SENDING into UNKNOWN; a re-claimed dispatch does not resend it.
    await db.query("UPDATE notification_dispatches SET delivery_status='PROCESSING',worker_id='dead-worker',lease_expires_at=NOW()-INTERVAL '1 minute' WHERE recipient_user_id=ANY($1::uuid[])", [userIds]);
    await db.query("UPDATE push_delivery_attempts SET status='UNKNOWN' WHERE status='SENDING'");
    fake.failWholeCall = false; fake.calls = [];
    await worker.runOnce(open);
    expect(fake.calls).toHaveLength(0);
    expect(tokens.every(t => !fake.sent.has(t))).toBe(true);
  });

  it('keeps quiet hours, suppress_push, disabled preferences and ended event days exactly as the per-dispatch path', async () => {
    const quiet = await seed(3);
    const resume = new Date(Date.now() + 3600000);
    await lane(10, 2).runOnce({ ...open, resumeAt: () => resume });
    expect(fake.calls).toHaveLength(0);
    const held = (await db.query('SELECT delivery_status,next_retry_at,retry_count FROM notification_dispatches WHERE recipient_user_id=ANY($1::uuid[])', [quiet.userIds])).rows;
    expect(held.every((r: { delivery_status: string; next_retry_at: Date; retry_count: number }) => r.delivery_status === 'PENDING' && r.next_retry_at.getTime() === resume.getTime() && r.retry_count === 0)).toBe(true);
    // Not due until the resume time: nothing is claimed.
    expect((await lane(10, 2).runOnce(open)).claimed).toBe(0);

    const mixed = await seed(5);
    await db.query('UPDATE calendar_notification_recipients SET suppress_push=TRUE WHERE outbox_id=$1', [mixed.outbox[0]]);
    await db.query('INSERT INTO notification_preferences(user_id,push_enabled) VALUES($1,false)', [mixed.userIds[1]]);
    await db.query('INSERT INTO notification_preferences(user_id,family_events_enabled) VALUES($1,false)', [mixed.userIds[2]]);
    await db.query("UPDATE user_accounts SET is_suspended=TRUE WHERE id=$1", [mixed.userIds[3]]);
    await lane(10, 2).runOnce(open);
    const reasons = (await db.query(`SELECT d.recipient_user_id,d.delivery_status,d.provider_response->>'reason' AS reason FROM notification_dispatches d WHERE d.recipient_user_id=ANY($1::uuid[])`, [mixed.userIds])).rows as { recipient_user_id: string; delivery_status: string; reason: string | null }[];
    const of = (i: number) => reasons.find(r => r.recipient_user_id === mixed.userIds[i])!;
    expect(of(0)).toMatchObject({ delivery_status: 'SKIPPED', reason: 'Coalesced with publication push' });
    expect(of(1)).toMatchObject({ delivery_status: 'SKIPPED', reason: 'Delivery channel disabled' });
    expect(of(2)).toMatchObject({ delivery_status: 'SKIPPED', reason: 'Notification category disabled' });
    expect(of(3)).toMatchObject({ delivery_status: 'SKIPPED', reason: 'Account is no longer active' });
    expect(of(4)).toMatchObject({ delivery_status: 'SENT' });
    expect(fake.calls.flatMap(c => c.tokens)).toEqual([mixed.tokens[4]]);

    const stale = await seed(2);
    await db.query("UPDATE calendar_events SET starts_at=NOW()-INTERVAL '3 days' WHERE id=$1", [stale.event]);
    fake.calls = []; await lane(10, 2).runOnce(open);
    expect(fake.calls).toHaveLength(0);
    expect(await statuses(stale.userIds)).toEqual({ SKIPPED: 2 });
  }, 120000);

  it('calendar pushes created by the outbox wait for the batched lane instead of sending one by one', async () => {
    const seeded = await seed(2);
    const rec = (await db.query("SELECT * FROM audit_outbox WHERE id=$1", [seeded.outbox[0]])).rows[0];
    await db.query('DELETE FROM notification_dispatches WHERE outbox_id=$1', [rec.id]);
    await db.query('INSERT INTO notification_preferences(user_id,push_enabled,in_app_enabled) VALUES($1,true,true) ON CONFLICT(user_id) DO UPDATE SET push_enabled=true', [seeded.userIds[0]]);
    const results = await dispatcher.processRecord(rec);
    expect(results.filter(r => r.channel === 'PUSH')).toEqual([expect.objectContaining({ status: 'PENDING' })]);
    expect(fake.calls).toHaveLength(0);
    expect((await db.query("SELECT delivery_status FROM notification_dispatches WHERE outbox_id=$1 AND channel='PUSH'", [rec.id])).rows[0].delivery_status).toBe('PENDING');
    await dispatcher.runPushBatchLane();
    expect((await db.query("SELECT delivery_status FROM notification_dispatches WHERE outbox_id=$1 AND channel='PUSH'", [rec.id])).rows[0].delivery_status).toBe('SENT');
    expect(fake.calls).toHaveLength(1);
  }, 60000);

  it('never writes a token or message text into evidence, audit rows or dispatch responses', async () => {
    const { userIds, tokens } = await seed(3);
    await lane(10, 1).runOnce(open);
    const dump = JSON.stringify({
      a: (await db.query('SELECT * FROM push_delivery_attempts a JOIN notification_dispatches d ON d.id=a.dispatch_id WHERE d.recipient_user_id=ANY($1::uuid[])', [userIds])).rows,
      o: (await db.query('SELECT o.* FROM push_provider_observations o JOIN push_delivery_attempts a ON a.id=o.attempt_id JOIN notification_dispatches d ON d.id=a.dispatch_id WHERE d.recipient_user_id=ANY($1::uuid[])', [userIds])).rows,
      u: (await db.query("SELECT * FROM audit_outbox WHERE action='PUSH_PROVIDER_OUTCOME' AND actor_id=ANY($1::text[])", [userIds])).rows,
    });
    for (const t of tokens) expect(dump).not.toContain(t);
  });
});
