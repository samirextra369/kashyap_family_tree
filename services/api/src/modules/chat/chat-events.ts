import { Injectable, Logger } from '@nestjs/common';
import { RedisService } from '../../redis/redis.service';

/**
 * Chat change signals (E0-5). A signal says only THAT something changed in a
 * conversation, never what. Every socket re-reads through ChatService as its own
 * viewer, so history, removal and blocking rules still apply.
 */
export type ChatSignalKind = 'message' | 'receipt' | 'typing' | 'membership' | 'conversation';
export const CHAT_SIGNAL_KINDS: readonly ChatSignalKind[] = ['message', 'receipt', 'typing', 'membership', 'conversation'];

/** Exactly these keys are ever published: no text, names or tokens. */
export interface ChatSignal { k: ChatSignalKind; seq?: number }

/** The DB name prefix keeps disposable test databases isolated, like the typing keys. */
export const chatChannelPrefix = (): string => `chat:${process.env.DB_NAME}:conv:`;
export const chatChannel = (conversationId: string): string => `${chatChannelPrefix()}${conversationId}`;

export function chatSignalPayload(kind: ChatSignalKind, seq?: number): string {
  const signal: ChatSignal = Number.isSafeInteger(seq) ? { k: kind, seq } : { k: kind };
  return JSON.stringify(signal);
}

/** Returns the signal kind from a raw payload, or null when it is not a valid signal. */
export function parseChatSignal(raw: string): ChatSignalKind | null {
  try {
    const value: unknown = JSON.parse(raw);
    const kind = typeof value === 'object' && value !== null ? (value as { k?: unknown }).k : undefined;
    return (CHAT_SIGNAL_KINDS as readonly unknown[]).includes(kind) ? (kind as ChatSignalKind) : null;
  } catch { return null; }
}

/** Publishes after commit. Best effort: a lost signal is repaired by the socket's safety resync. */
@Injectable()
export class ChatEvents {
  private readonly logger = new Logger(ChatEvents.name);
  constructor(private readonly redis: RedisService) {}

  async publish(conversationId: string, kind: ChatSignalKind, seq?: number): Promise<void> {
    const client = this.redis.getClient();
    if (!client || !this.redis.isReady()) return;
    try { await client.publish(chatChannel(conversationId), chatSignalPayload(kind, seq)); }
    catch { this.logger.warn('CHAT_PUSH_PUBLISH_FAILED'); }
  }
}
