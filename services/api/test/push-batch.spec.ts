import { createHash, generateKeyPairSync, randomUUID } from 'crypto';
import { FcmPushProvider } from '../src/modules/notifications/fcm-push.provider';
import { NotificationDispatcherService } from '../src/modules/notifications/notification-dispatcher.service';
import { loadAppConfig } from '../src/platform/config/app-config';

describe('E0-6 push batching: configuration', () => {
  const base = { NODE_ENV: 'test' };
  it('defaults to 500 per call, 4 parallel batches, 5 s idle and 250 ms backlog polling', () => {
    expect(loadAppConfig(base).push).toEqual({ batchSize: 500, maxParallelBatches: 4, idleIntervalMs: 5000, backlogIntervalMs: 250 });
  });
  it('rejects a batch above the FCM limit and out-of-range values without echoing them', () => {
    expect(() => loadAppConfig({ ...base, PUSH_BATCH_SIZE: '501' })).toThrow(/PUSH_BATCH_SIZE must be between 1 and 500/);
    expect(() => loadAppConfig({ ...base, PUSH_MAX_PARALLEL_BATCHES: '0' })).toThrow(/PUSH_MAX_PARALLEL_BATCHES/);
    expect(() => loadAppConfig({ ...base, NOTIFICATION_IDLE_INTERVAL_MS: 'fast' })).toThrow(/NOTIFICATION_IDLE_INTERVAL_MS/);
    expect(loadAppConfig({ ...base, PUSH_BATCH_SIZE: '200', PUSH_MAX_PARALLEL_BATCHES: '8', NOTIFICATION_BACKLOG_INTERVAL_MS: '0' }).push)
      .toMatchObject({ batchSize: 200, maxParallelBatches: 8, backlogIntervalMs: 0 });
  });
});

describe('E0-6 FCM batch provider: per-token outcomes', () => {
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const credentials = { type: 'service_account', project_id: 'fictional-family', client_email: 'push@fictional-family.iam.gserviceaccount.com',
    private_key: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
  const saved = process.env.FCM_SERVICE_ACCOUNT_JSON;
  const id = randomUUID();
  const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const oauth = () => response({ access_token: 'fictional-access-token', token_type: 'Bearer', expires_in: 3600 });
  const fcmError = (code: string, status: number) => response({ error: { details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: code }] } }, status);
  const receipt = 'projects/fictional-family/messages/0:fictional-accepted';
  let fetchSpy: jest.SpyInstance, provider: FcmPushProvider;
  const tok = (n: number) => 'fictional-device-token-' + String(n).padStart(4, '0');
  beforeEach(() => { process.env.FCM_SERVICE_ACCOUNT_JSON = JSON.stringify(credentials); provider = new FcmPushProvider(); fetchSpy = jest.spyOn(global, 'fetch'); });
  afterEach(() => fetchSpy.mockRestore());
  afterAll(() => { if (saved === undefined) delete process.env.FCM_SERVICE_ACCOUNT_JSON; else process.env.FCM_SERVICE_ACCOUNT_JSON = saved; });

  it('uses one OAuth exchange for the whole batch and answers per token in input order', async () => {
    fetchSpy.mockResolvedValueOnce(oauth())
      .mockResolvedValueOnce(response({ name: receipt }))
      .mockResolvedValueOnce(fcmError('UNREGISTERED', 404))
      .mockResolvedValueOnce(fcmError('INVALID_ARGUMENT', 400))
      .mockResolvedValueOnce(fcmError('UNAVAILABLE', 503))
      .mockResolvedValueOnce(fcmError('INTERNAL', 500))
      .mockResolvedValueOnce(fcmError('QUOTA_EXCEEDED', 429))
      .mockResolvedValueOnce(response({ error: {} }, 400))
      .mockRejectedValueOnce(new Error('socket hang up'));
    const out = await provider.sendBatch(Array.from({ length: 8 }, (_, i) => ({ token: tok(i), deliveryId: id })));
    expect(out).toEqual([
      { status: 'ACCEPTED', receiptHash: createHash('sha256').update(receipt).digest('hex') },
      // INVALID_ARGUMENT keeps the token (it can be a payload error): rejected, not deactivated.
      { status: 'INVALID_TOKEN' }, { status: 'REJECTED' },
      { status: 'TRANSIENT' }, { status: 'TRANSIENT' }, { status: 'TRANSIENT' },
      { status: 'REJECTED' }, { status: 'UNKNOWN' },
    ]);
    expect(fetchSpy.mock.calls.filter(([url]) => String(url).includes('oauth2')).length).toBe(1);
  });

  it('refuses more than 500 tokens, holds bad credentials and retries an OAuth outage later', async () => {
    await expect(provider.sendBatch(Array.from({ length: 501 }, (_, i) => ({ token: tok(i), deliveryId: id })))).rejects.toThrow('PUSH_BATCH_TOO_LARGE');
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRejectedValueOnce(new Error('network down'));
    expect(await provider.sendBatch([{ token: tok(1), deliveryId: id }])).toEqual([{ status: 'TRANSIENT' }]);
    process.env.FCM_SERVICE_ACCOUNT_JSON = '{}';
    expect(await new FcmPushProvider().sendBatch([{ token: tok(1), deliveryId: id }])).toEqual([{ status: 'REJECTED' }]);
  });

  it('rejects malformed tokens and delivery ids locally without contacting FCM for them', async () => {
    fetchSpy.mockResolvedValueOnce(oauth());
    expect(await provider.sendBatch([{ token: 'short', deliveryId: id }, { token: tok(1), deliveryId: 'not-a-uuid' }])).toEqual([{ status: 'REJECTED' }, { status: 'REJECTED' }]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe('E0-6 dispatcher polling interval', () => {
  const originalEnv = { ...process.env };
  beforeEach(() => { jest.useFakeTimers(); process.env.NODE_ENV = 'development'; });
  afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); process.env = { ...originalEnv }; });
  const config = { push: { batchSize: 500, maxParallelBatches: 1, idleIntervalMs: 5000, backlogIntervalMs: 250 } };
  function setup() {
    const batchLane = { enabled: () => true, runOnce: jest.fn() };
    const service = new NotificationDispatcherService({} as never, undefined, undefined, undefined, undefined, undefined, undefined, batchLane as never, config as never);
    const outbox = jest.spyOn(service, 'processOutboxBatch').mockResolvedValue([]);
    jest.spyOn(service, 'recoverStrandedJobs').mockResolvedValue(0);
    jest.spyOn(service, 'retryFailedDispatches').mockResolvedValue(0);
    return { service, batchLane, outbox };
  }

  it('polls every 250 ms while the push lane reports a backlog and returns to 5 s when drained', async () => {
    const { service, batchLane } = setup();
    batchLane.runOnce.mockResolvedValueOnce({ claimed: 2000, backlog: true }).mockResolvedValueOnce({ claimed: 2000, backlog: true })
      .mockResolvedValueOnce({ claimed: 10, backlog: false }).mockResolvedValue({ claimed: 0, backlog: false });
    await service.onModuleInit();
    await jest.advanceTimersByTimeAsync(5000);           // first cycle, backlog
    expect(batchLane.runOnce).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(250);            // fast follow-up
    expect(batchLane.runOnce).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(250);
    expect(batchLane.runOnce).toHaveBeenCalledTimes(3);  // last cycle reports no backlog
    await jest.advanceTimersByTimeAsync(4000);
    expect(batchLane.runOnce).toHaveBeenCalledTimes(3);  // back to idle: nothing before 5 s
    await jest.advanceTimersByTimeAsync(1000);
    expect(batchLane.runOnce).toHaveBeenCalledTimes(4);
    await service.onModuleDestroy();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('runs the configured number of parallel outbox claimers per cycle', async () => {
    const { service, batchLane, outbox } = setup();
    batchLane.runOnce.mockResolvedValue({ claimed: 0, backlog: false });
    let claims = 0;
    outbox.mockImplementation(async () => { (service as unknown as { lastOutboxClaimed: number }).lastOutboxClaimed += claims++ < 1 ? 20 : 0; return []; });
    const lanes = { ...config, push: { ...config.push, maxParallelBatches: 2 } };
    (service as unknown as { config: unknown }).config = lanes;
    await service.onModuleInit();
    await jest.advanceTimersByTimeAsync(5000);
    expect(outbox).toHaveBeenCalledTimes(2); // two parallel claimers
    await service.onModuleDestroy();
  });

  it('keeps the previous 5 s behavior when no lane is active and nothing is configured', async () => {
    const service = new NotificationDispatcherService({} as never);
    const outbox = jest.spyOn(service, 'processOutboxBatch').mockResolvedValue([]);
    jest.spyOn(service, 'recoverStrandedJobs').mockResolvedValue(0);
    jest.spyOn(service, 'retryFailedDispatches').mockResolvedValue(0);
    await service.onModuleInit();
    await jest.advanceTimersByTimeAsync(5000); expect(outbox).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(4999); expect(outbox).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1); expect(outbox).toHaveBeenCalledTimes(2);
    await service.onModuleDestroy();
  });
});
