import { Controller, Get, INestApplication, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { SkipThrottle, ThrottlerModule } from '@nestjs/throttler';
import * as request from 'supertest';
import { AppModule } from '../src/app.module';
import { loadAppConfig } from '../src/platform/config/app-config';
import { AppThrottlerGuard } from '../src/platform/security/app-throttler.guard';
import { applyHttpSecurity } from '../src/platform/security/http-security';

@Controller('plain')
class PlainController { @Get() get() { return { ok: true }; } } // no @Throttle, no guard of its own

@SkipThrottle()
@Controller('probe')
class ProbeController { @Get() get() { return { ok: true }; } }

@Module({
  imports: [ThrottlerModule.forRoot([{ ttl: 60000, limit: 2 }])],
  controllers: [PlainController, ProbeController],
  providers: [{ provide: APP_GUARD, useClass: AppThrottlerGuard }],
})
class HarnessModule {}

describe('HTTP security baseline (E0-2)', () => {
  let app: INestApplication;
  beforeAll(async () => {
    const ref = await Test.createTestingModule({ imports: [HarnessModule] }).compile();
    app = ref.createNestApplication();
    applyHttpSecurity(app, loadAppConfig({ NODE_ENV: 'test' }));
    await app.init();
  });
  afterAll(async () => { await app.close(); });

  it('rate limits a route that declares no throttling of its own', async () => {
    await request(app.getHttpServer()).get('/plain').expect(200);
    await request(app.getHttpServer()).get('/plain').expect(200);
    await request(app.getHttpServer()).get('/plain').expect(429);
  });

  it('never rate limits routes marked @SkipThrottle (health probes)', async () => {
    for (let i = 0; i < 5; i++) await request(app.getHttpServer()).get('/probe').expect(200);
  });

  it('sends helmet security headers and hides the framework', async () => {
    const res = await request(app.getHttpServer()).get('/probe');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['strict-transport-security']).toBeUndefined(); // HSTS only when deployed
  });

  it('registers the throttler guard globally in the real AppModule', () => {
    const providers: any[] = Reflect.getMetadata('providers', AppModule) || [];
    expect(providers).toContainEqual({ provide: APP_GUARD, useClass: AppThrottlerGuard });
  });
});
