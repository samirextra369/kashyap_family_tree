import { CanActivate, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { APP_CONFIG, AppConfig } from '../../platform/config/app-config';

/** Runs before authentication so that, with the flag off, the endpoints look absent (404) to everyone. */
@Injectable()
export class ChatBreakGlassEnabledGuard implements CanActivate {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}
  canActivate(): boolean {
    if (!this.config.chatBreakGlass.enabled) throw new NotFoundException();
    return true;
  }
}
