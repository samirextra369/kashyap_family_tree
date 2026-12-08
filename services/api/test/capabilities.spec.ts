import { GUARDS_METADATA } from '@nestjs/common/constants';
import { CapabilitiesController } from '../src/modules/capabilities/capabilities.controller';
import { capabilities } from '../src/modules/capabilities/capabilities';
import { JwtAuthGuard } from '../src/modules/auth/guards/jwt-auth.guard';

describe('Server-driven capabilities (ADR-0010)', () => {
  const env = process.env;
  afterEach(() => { process.env = env; });

  it('reports features off unless the server flag is exactly "true"', () => {
    expect(capabilities({})).toEqual({ communityReels: false, chatCalls: false });
    expect(capabilities({ COMMUNITY_REELS_ENABLED: 'TRUE', CHAT_CALLS_ENABLED: '1' }))
      .toEqual({ communityReels: false, chatCalls: false });
    expect(capabilities({ COMMUNITY_REELS_ENABLED: 'true', CHAT_CALLS_ENABLED: 'true' }))
      .toEqual({ communityReels: true, chatCalls: true });
  });

  it('serves the live server flags to signed-in members only, uncached', () => {
    process.env = { ...env, COMMUNITY_REELS_ENABLED: 'true', CHAT_CALLS_ENABLED: 'false' };
    expect(new CapabilitiesController().get()).toEqual({ communityReels: true, chatCalls: false });
    expect(Reflect.getMetadata(GUARDS_METADATA, CapabilitiesController)).toContain(JwtAuthGuard);
    const headers = Reflect.getMetadata('__headers__', CapabilitiesController.prototype.get);
    expect(headers).toContainEqual({ name: 'Cache-Control', value: 'private, no-store' });
  });
});
