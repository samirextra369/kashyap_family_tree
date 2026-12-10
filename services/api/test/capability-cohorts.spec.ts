import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { APP_CONFIG } from '../src/platform/config/app-config';
import { CapabilitiesController } from '../src/modules/capabilities/capabilities.controller';
import { capabilities, capabilitiesEtag, cohortAllows } from '../src/modules/capabilities/capabilities';
import { CapabilityCohortService } from '../src/modules/capabilities/capability-cohort.service';
import { JwtAuthGuard } from '../src/modules/auth/guards/jwt-auth.guard';

describe('Capability cohorts (R1-4)', () => {
  const env = process.env;
  afterEach(() => { process.env = env; });

  it('cohortAllows: no rollout and GLOBAL allow everyone; COHORTS allows members only', () => {
    expect(cohortAllows(undefined)).toBe(true);
    expect(cohortAllows({ mode: 'GLOBAL', member: false })).toBe(true);
    expect(cohortAllows({ mode: 'COHORTS', member: false })).toBe(false);
    expect(cohortAllows({ mode: 'COHORTS', member: true })).toBe(true);
  });

  it('the server flag wins: a cohort never turns on a capability whose flag is off', () => {
    expect(capabilities({}, '1.0.0', false, true).communityReels).toBe(false);
    expect(capabilities({ COMMUNITY_REELS_ENABLED: 'true' }, '1.0.0', false, false).communityReels).toBe(false);
    expect(capabilities({ COMMUNITY_REELS_ENABLED: 'true' }, '1.0.0', false, true).communityReels).toBe(true);
  });

  it('never lets a cohort touch gated capabilities (calls, BS conversion)', () => {
    const p = capabilities({ COMMUNITY_REELS_ENABLED: 'true' }, '1.0.0', false, true);
    expect(p.chatCalls).toBe(false);
    expect(p.bsConversionApproved).toBe(false);
  });

  it('communityReelsFor: flag off short-circuits without a query; otherwise uses the rollout row', async () => {
    const query = jest.fn();
    const svc = new CapabilityCohortService({ query } as any, {} as any);
    process.env = { ...env, COMMUNITY_REELS_ENABLED: 'false' };
    expect(await svc.communityReelsFor('u1')).toBe(false);
    expect(query).not.toHaveBeenCalled();
    process.env = { ...env, COMMUNITY_REELS_ENABLED: 'true' };
    query.mockResolvedValueOnce({ rows: [] });
    expect(await svc.communityReelsFor('u1')).toBe(true);
    query.mockResolvedValueOnce({ rows: [{ mode: 'COHORTS', member: false }] });
    expect(await svc.communityReelsFor('u1')).toBe(false);
    query.mockResolvedValueOnce({ rows: [{ mode: 'COHORTS', member: true }] });
    expect(await svc.communityReelsFor('u1')).toBe(true);
  });

  it('GET /capabilities: ETag changes when membership changes the result, and holds for a non-member', async () => {
    process.env = { ...env, COMMUNITY_REELS_ENABLED: 'true' };
    let member = false;
    const cohorts = { communityReelsFor: async () => member };
    const moduleRef = await Test.createTestingModule({
      controllers: [CapabilitiesController],
      providers: [
        { provide: APP_CONFIG, useValue: { minAppVersion: '2.0.0' } },
        { provide: CapabilityCohortService, useValue: cohorts },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: (ctx: any) => { ctx.switchToHttp().getRequest().user = { id: 'u1' }; return true; } })
      .compile();
    const app: INestApplication = moduleRef.createNestApplication();
    await app.init();
    const server = app.getHttpServer();

    const before = await request(server).get('/capabilities').expect(200);
    expect(before.body.communityReels).toBe(false);
    await request(server).get('/capabilities').set('If-None-Match', before.headers.etag).expect(304);

    member = true;
    const after = await request(server).get('/capabilities').set('If-None-Match', before.headers.etag).expect(200);
    expect(after.body.communityReels).toBe(true);
    expect(after.headers.etag).not.toBe(before.headers.etag);
    expect(after.headers.etag).toBe(capabilitiesEtag(after.body));
    expect(JSON.stringify(after.body)).not.toMatch(/cohort/i);
    await app.close();
  });
});
