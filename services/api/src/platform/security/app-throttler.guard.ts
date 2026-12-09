import { ExecutionContext, Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';

/**
 * Global per-IP rate limit for every HTTP route (backlog E0-2, review A-9).
 * Routes can tighten it with @Throttle or opt out with @SkipThrottle.
 * Non-HTTP contexts are skipped; the chat socket has its own controls.
 * Behind a proxy, set TRUST_PROXY so req.ip is the client, not the proxy.
 */
@Injectable()
export class AppThrottlerGuard extends ThrottlerGuard {
  protected override async shouldSkip(context: ExecutionContext): Promise<boolean> {
    return context.getType() !== 'http' || super.shouldSkip(context);
  }
}
