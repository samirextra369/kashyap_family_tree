import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Optional,
} from '@nestjs/common';
import { ErrorCode } from '@kashyap/contracts';
import type { Request, Response } from 'express';
import { APP_CONFIG, AppConfig } from '../../platform/config/app-config';
import { RedisService } from '../../redis/redis.service';

const RUNTIME_PER_IP_LIMIT = 20;
const WINDOW_SECONDS = 60;
const MAX_FALLBACK_ENTRIES = 10_000;

interface IpWindowEntry {
  count: number;
  resetAtMs: number;
}

/**
 * Per-IP rate-limit guard for Find my family (E3-2, doc 07 §4, doc 05 §1).
 * Uses Redis atomic counters when available, falling back to a bounded in-memory window.
 * Reads configuration exclusively through APP_CONFIG.
 */
@Injectable()
export class FamilySuggestionsIpThrottleGuard implements CanActivate {
  private readonly fallbackWindows = new Map<string, IpWindowEntry>();

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Optional() private readonly redis?: RedisService,
  ) {}

  private effectiveLimit(): number {
    if (this.config.nodeEnv === 'test') {
      return this.config.throttle.limit >= 1_000_000 ? 1_000_000 : this.config.throttle.limit;
    }
    return Math.min(this.config.throttle.limit, RUNTIME_PER_IP_LIMIT);
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return true;
    const http = context.switchToHttp();
    const req = http.getRequest<Request>();
    const res = http.getResponse<Response>();
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const limit = this.effectiveLimit();

    const { count, retryAfterSeconds } = await this.increment(ip);
    if (count > limit) {
      res.setHeader('Retry-After', String(Math.max(1, retryAfterSeconds)));
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          errorCode: ErrorCode.RATE_LIMIT_EXCEEDED,
          message: 'Too many requests. Please try again later.',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    return true;
  }

  private async increment(ip: string): Promise<{ count: number; retryAfterSeconds: number }> {
    if (this.redis?.isReady()) {
      try {
        const result = (await this.redis.eval(
          `
          local attempts = redis.call('INCR', KEYS[1])
          local ttl = redis.call('TTL', KEYS[1])
          if attempts == 1 or ttl < 0 then
            redis.call('EXPIRE', KEYS[1], ARGV[1])
            ttl = tonumber(ARGV[1])
          end
          return {attempts, ttl}
        `,
          1,
          `family-suggestions:ratelimit:ip:${ip}`,
          WINDOW_SECONDS,
        )) as [number, number];
        const count = Number(result?.[0]);
        const ttl = Number(result?.[1]);
        if (Number.isSafeInteger(count) && count >= 1 && Number.isInteger(ttl) && ttl >= 0) {
          return { count, retryAfterSeconds: Math.max(1, ttl) };
        }
      } catch {
        // Fall back to process-local window if Redis eval errors transiently.
      }
    }

    const now = Date.now();
    const existing = this.fallbackWindows.get(ip);
    if (!existing || existing.resetAtMs <= now) {
      if (this.fallbackWindows.size >= MAX_FALLBACK_ENTRIES) {
        for (const [key, entry] of this.fallbackWindows) {
          if (entry.resetAtMs <= now) this.fallbackWindows.delete(key);
        }
        if (this.fallbackWindows.size >= MAX_FALLBACK_ENTRIES) {
          this.fallbackWindows.clear();
        }
      }
      this.fallbackWindows.set(ip, { count: 1, resetAtMs: now + WINDOW_SECONDS * 1000 });
      return { count: 1, retryAfterSeconds: WINDOW_SECONDS };
    }

    existing.count += 1;
    return {
      count: existing.count,
      retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAtMs - now) / 1000)),
    };
  }
}
