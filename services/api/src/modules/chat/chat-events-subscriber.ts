import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import type Redis from 'ioredis';
import { RedisService } from '../../redis/redis.service';
import { ChatSignalKind, chatChannelPrefix, parseChatSignal } from './chat-events';

/** `resync` is raised for every listener when pub/sub recovers, since signals may have been lost. */
export type ChatSignalListener = (kind: ChatSignalKind | 'resync') => void;

/**
 * One Redis subscriber connection per process (E0-5). Fans change signals out to
 * the sockets registered per conversation and reports whether push is degraded.
 */
@Injectable()
export class ChatEventsSubscriber implements OnModuleDestroy {
  private readonly logger = new Logger(ChatEventsSubscriber.name);
  private sub: Redis | null = null;
  private ready = false;
  private readonly byConversation = new Map<string, Set<ChatSignalListener>>();
  private readonly stateListeners = new Set<() => void>();
  constructor(private readonly redis: RedisService) {}

  /** Idempotent. Without Redis the subscriber stays degraded and sockets poll slowly. */
  start(): void {
    if (this.sub) return;
    const client = this.redis.getClient();
    if (!client) return;
    const prefix = chatChannelPrefix();
    const pattern = `${prefix}*`;
    const sub = client.duplicate({
      lazyConnect: true, enableOfflineQueue: true, maxRetriesPerRequest: null,
      retryStrategy: (times: number) => Math.min(times * 200, 3000),
    });
    this.sub = sub;
    sub.on('error', () => this.setReady(false));
    sub.on('close', () => this.setReady(false));
    // Subscribe again on every (re)connect; it is idempotent and tells us when push is live.
    sub.on('ready', () => { sub.psubscribe(pattern).then(() => this.setReady(true), () => this.setReady(false)); });
    sub.on('pmessage', (_pattern: string, channel: string, message: string) => {
      const kind = parseChatSignal(message);
      if (kind) this.dispatch(channel.slice(prefix.length), kind);
    });
    sub.connect().catch(() => this.setReady(false));
  }

  async onModuleDestroy(): Promise<void> {
    const sub = this.sub;
    this.sub = null;
    this.byConversation.clear();
    this.stateListeners.clear();
    if (!sub) return;
    try { await sub.quit(); } catch { sub.disconnect(); }
  }

  isDegraded(): boolean { return !this.ready; }

  register(conversationId: string, listener: ChatSignalListener): () => void {
    let set = this.byConversation.get(conversationId);
    if (!set) { set = new Set(); this.byConversation.set(conversationId, set); }
    set.add(listener);
    return () => {
      const current = this.byConversation.get(conversationId);
      current?.delete(listener);
      if (current && current.size === 0) this.byConversation.delete(conversationId);
    };
  }

  /** Notified whenever degraded mode starts or ends. */
  onStateChange(listener: () => void): () => void {
    this.stateListeners.add(listener);
    return () => { this.stateListeners.delete(listener); };
  }

  private dispatch(conversationId: string, kind: ChatSignalKind | 'resync'): void {
    this.byConversation.get(conversationId)?.forEach(listener => { try { listener(kind); } catch { /* one socket must not stop the rest */ } });
  }

  private setReady(ready: boolean): void {
    if (this.ready === ready) return;
    this.ready = ready;
    if (ready) this.logger.log('CHAT_PUSH_RECOVERED'); else this.logger.warn('CHAT_PUSH_DEGRADED');
    this.stateListeners.forEach(listener => { try { listener(); } catch { /* ignore */ } });
    if (ready) this.byConversation.forEach((_set, id) => this.dispatch(id, 'resync'));
  }
}
