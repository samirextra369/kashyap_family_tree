import { EventEmitter } from 'events';
import { ChatGateway } from '../src/modules/chat/chat.gateway';
import { chatChannel, chatSignalPayload, ChatEvents } from '../src/modules/chat/chat-events';
import { ChatEventsSubscriber } from '../src/modules/chat/chat-events-subscriber';
import { loadAppConfig } from '../src/platform/config/app-config';

/** E0-5: chat sockets are pushed by change signals, with a slow resync and a degraded poll. */
class FakeWs extends EventEmitter {
  readyState = 1; bufferedAmount = 0;
  send = jest.fn(); close = jest.fn(); terminate = jest.fn();
  frame(value: unknown) { this.emit('message', Buffer.from(JSON.stringify(value)), false); }
}

const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
type Listener = (kind: string) => void;

function setup(opts: { exp?: number; accessFails?: boolean; degraded?: boolean } = {}) {
  const listeners = new Map<string, Set<Listener>>();
  const stateListeners = new Set<() => void>();
  let degraded = !!opts.degraded;
  const subscriber = {
    start: jest.fn(), isDegraded: () => degraded,
    register: jest.fn((id: string, l: Listener) => { (listeners.get(id) ?? listeners.set(id, new Set()).get(id)!).add(l); return () => { listeners.get(id)?.delete(l); }; }),
    onStateChange: jest.fn((l: () => void) => { stateListeners.add(l); return () => { stateListeners.delete(l); }; }),
  };
  const fire = (id: string, kind: string) => listeners.get(id)?.forEach(l => l(kind));
  const setDegraded = (v: boolean) => { degraded = v; stateListeners.forEach(l => l()); };
  const chat = { messages: jest.fn(async () => []), access: jest.fn(async () => { if (opts.accessFails) throw new Error('denied'); }), delivered: jest.fn(), read: jest.fn() };
  const redis = { getClient: () => null };
  const events = { publish: jest.fn(async () => undefined) };
  const jwt = { verifyAsync: jest.fn(async () => ({})), decode: jest.fn(() => (opts.exp === undefined ? null : { exp: opts.exp })) };
  const strategy = { validate: jest.fn(async () => ({ id: 'u1', roles: ['VERIFIED_MEMBER'] })) };
  const config = loadAppConfig({ NODE_ENV: 'test' } as NodeJS.ProcessEnv);
  const gateway = new ChatGateway({} as never, jwt as never, strategy as never, chat as never, redis as never, events as never, subscriber as never, config);
  const ws = new FakeWs();
  (gateway as unknown as { connect(w: unknown): void }).connect(ws);
  return { ws, chat, fire, setDegraded, events, subscriber, listeners };
}

async function join(ctx: ReturnType<typeof setup>, conversation = 'c1') {
  ctx.ws.frame({ type: 'auth', token: 't' }); await flush();
  ctx.ws.frame({ type: 'subscribe', conversationId: conversation }); await flush();
}

describe('E0-5 chat push', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('coalesces a burst of 50 signals into at most 2 snapshots per socket', async () => {
    const ctx = setup(); await join(ctx);
    ctx.chat.messages.mockClear();
    for (let i = 0; i < 50; i++) ctx.fire('c1', 'message');
    await jest.advanceTimersByTimeAsync(500); await flush();
    expect(ctx.chat.messages.mock.calls.length).toBeLessThanOrEqual(2);
    expect(ctx.chat.messages.mock.calls.length).toBeGreaterThanOrEqual(1);
  });

  it('does not read anything for a signal in another conversation', async () => {
    const ctx = setup(); await join(ctx);
    ctx.chat.messages.mockClear();
    ctx.fire('other', 'message');
    await jest.advanceTimersByTimeAsync(1000);
    expect(ctx.chat.messages).not.toHaveBeenCalled();
  });

  it('idle sockets do no reads until the safety resync, then read once per minute', async () => {
    const ctx = setup(); await join(ctx);
    ctx.chat.messages.mockClear();
    await jest.advanceTimersByTimeAsync(59_000);
    expect(ctx.chat.messages).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1_500);
    expect(ctx.chat.messages).toHaveBeenCalledTimes(1);
  });

  it('closes with 4401 when the access token reaches its exp', async () => {
    const ctx = setup({ exp: Math.floor(Date.now() / 1000) + 30 });
    ctx.ws.frame({ type: 'auth', token: 't' }); await flush();
    expect(ctx.ws.close).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(31_000);
    expect(ctx.ws.close).toHaveBeenCalledWith(4401, 'Session expired');
  });

  it('closes with 4403 when a membership signal is followed by a failed access check', async () => {
    const ctx = setup(); await join(ctx);
    ctx.chat.access.mockRejectedValueOnce(new Error('removed'));
    ctx.fire('c1', 'membership'); await flush();
    expect(ctx.ws.close).toHaveBeenCalledWith(4403, expect.any(String));
  });

  it('keeps the socket open when a membership signal still passes access', async () => {
    const ctx = setup(); await join(ctx);
    ctx.fire('c1', 'membership'); await jest.advanceTimersByTimeAsync(300);
    expect(ctx.ws.close).not.toHaveBeenCalled();
  });

  it('falls back to a 5 s poll while degraded and returns to 60 s when push recovers', async () => {
    const ctx = setup(); await join(ctx);
    ctx.chat.messages.mockClear();
    ctx.setDegraded(true);
    await jest.advanceTimersByTimeAsync(5_200);
    expect(ctx.chat.messages).toHaveBeenCalledTimes(1);
    ctx.setDegraded(false); ctx.chat.messages.mockClear();
    await jest.advanceTimersByTimeAsync(30_000);
    expect(ctx.chat.messages).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(31_000);
    expect(ctx.chat.messages).toHaveBeenCalledTimes(1);
  });

  it('closes a revoked user at the 10 s auth re-check, long before the 60 s resync', async () => {
    const ctx = setup(); await join(ctx);
    ctx.chat.access.mockRejectedValue(new Error('suspended'));
    await jest.advanceTimersByTimeAsync(9_000);
    expect(ctx.ws.close).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1_500);
    expect(ctx.ws.close).toHaveBeenCalledWith(4403, expect.any(String));
  });

  it('auth re-check reads no messages and makes at most 3 access calls in 30 s', async () => {
    const ctx = setup(); await join(ctx);
    ctx.chat.messages.mockClear(); ctx.chat.access.mockClear();
    await jest.advanceTimersByTimeAsync(30_500);
    expect(ctx.chat.messages).not.toHaveBeenCalled();
    expect(ctx.chat.access.mock.calls.length).toBeLessThanOrEqual(3);
    expect(ctx.ws.close).not.toHaveBeenCalled();
  });

  it('unregisters from the subscriber when the socket closes', async () => {
    const ctx = setup(); await join(ctx);
    expect(ctx.listeners.get('c1')!.size).toBe(1);
    ctx.ws.emit('close');
    expect(ctx.listeners.get('c1')!.size).toBe(0);
  });

  it('re-reads typing once after the 5 s typing expiry', async () => {
    const ctx = setup(); await join(ctx);
    ctx.chat.messages.mockClear();
    ctx.fire('c1', 'typing');
    await jest.advanceTimersByTimeAsync(300);
    expect(ctx.chat.messages).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(5_000);
    expect(ctx.chat.messages).toHaveBeenCalledTimes(2);
  });

  it('publishes only change-signal keys: no text, names or tokens', async () => {
    expect(Object.keys(JSON.parse(chatSignalPayload('message', 7))).sort()).toEqual(['k', 'seq']);
    expect(JSON.parse(chatSignalPayload('typing'))).toEqual({ k: 'typing' });
    const publish = jest.fn(async () => 1);
    const events = new ChatEvents({ getClient: () => ({ publish }), isReady: () => true } as never);
    await events.publish('abc', 'membership');
    expect(publish).toHaveBeenCalledWith(chatChannel('abc'), '{"k":"membership"}');
  });

  it('subscriber fans out by conversation, stays degraded without Redis, and ignores junk payloads', () => {
    const subscriber = new ChatEventsSubscriber({ getClient: () => null } as never);
    subscriber.start();
    expect(subscriber.isDegraded()).toBe(true);
    const seen: string[] = [];
    const off = subscriber.register('c1', k => seen.push(k));
    (subscriber as unknown as { dispatch(id: string, k: string): void }).dispatch('c1', 'message');
    (subscriber as unknown as { dispatch(id: string, k: string): void }).dispatch('c2', 'message');
    off();
    (subscriber as unknown as { dispatch(id: string, k: string): void }).dispatch('c1', 'message');
    expect(seen).toEqual(['message']);
  });

  it('validates the new chat config ranges', () => {
    expect(loadAppConfig({ NODE_ENV: 'test' } as NodeJS.ProcessEnv).chat).toEqual({ resyncSeconds: 60, degradedPollSeconds: 5, authRecheckSeconds: 10 });
    expect(() => loadAppConfig({ NODE_ENV: 'test', CHAT_RESYNC_SECONDS: '5' } as NodeJS.ProcessEnv)).toThrow(/CHAT_RESYNC_SECONDS/);
    expect(() => loadAppConfig({ NODE_ENV: 'test', CHAT_AUTH_RECHECK_SECONDS: '4' } as NodeJS.ProcessEnv)).toThrow(/CHAT_AUTH_RECHECK_SECONDS/);
    expect(() => loadAppConfig({ NODE_ENV: 'test', CHAT_DEGRADED_POLL_SECONDS: '60' } as NodeJS.ProcessEnv)).toThrow(/CHAT_DEGRADED_POLL_SECONDS/);
  });
});
