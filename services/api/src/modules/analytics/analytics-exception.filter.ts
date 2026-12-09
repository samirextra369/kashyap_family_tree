import { ArgumentsHost, Catch, Optional } from '@nestjs/common';
import { BaseExceptionFilter, HttpAdapterHost } from '@nestjs/core';
import { AnalyticsEventName } from '@kashyap/contracts';
import { AnalyticsService } from './analytics.service';
import { extractErrorCode, mapPathToScreen } from './analytics.schemas';

interface HttpRequestLike {
  originalUrl?: string;
  url?: string;
  user?: { id?: string };
}

@Catch()
export class AnalyticsExceptionFilter extends BaseExceptionFilter {
  constructor(
    adapterHost: HttpAdapterHost,
    @Optional() private readonly analytics?: AnalyticsService,
  ) {
    super(adapterHost?.httpAdapter);
  }

  override catch(exception: unknown, host: ArgumentsHost): void {
    if (host.getType() === 'http' && this.analytics) {
      const req = host.switchToHttp().getRequest<HttpRequestLike>();
      const screen = mapPathToScreen(req?.originalUrl ?? req?.url);
      const code = extractErrorCode(exception);
      const userId = typeof req?.user?.id === 'string' ? req.user.id : null;
      this.analytics.record(AnalyticsEventName.ERROR_SHOWN, userId, { screen, code });
    }
    super.catch(exception, host);
  }
}
