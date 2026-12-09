import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AnalyticsEventName, ErrorCode, EventType } from '@kashyap/contracts';
import { ConfigValidationError, loadAppConfig } from '../src/platform/config/app-config';
import {
  AnalyticsService,
  computeAnalyticsActorKey,
  validateAnalyticsEvent,
} from '../src/modules/analytics';
import { AnalyticsController } from '../src/modules/analytics/analytics.controller';
import { AnalyticsExceptionFilter } from '../src/modules/analytics/analytics-exception.filter';
import { NotificationInboxService } from '../src/modules/notifications/notification-inbox.service';
import { RolesGuard } from '../src/modules/auth';

const HASH_KEY = 'a'.repeat(32);

describe('E5-5 Pilot Analytics (A-14)', () => {
  describe('APP_CONFIG analytics flags', () => {
    const problems = (env: NodeJS.ProcessEnv): string[] => {
      try {
        loadAppConfig(env);
        return [];
      } catch (e) {
        return (e as ConfigValidationError).problems;
      }
    };

    it('defaults ANALYTICS_ENABLED to false with empty hashKey and 395-day (13-month) retention', () => {
      expect(loadAppConfig({}).analytics).toEqual({
        enabled: false,
        hashKey: '',
        retentionDays: 395,
      });
    });

    it('requires a 32+ char ANALYTICS_HASH_KEY when ANALYTICS_ENABLED=true and validates inputs', () => {
      expect(problems({ ANALYTICS_ENABLED: 'true' }).join()).toContain('ANALYTICS_HASH_KEY');
      expect(problems({ ANALYTICS_ENABLED: 'true', ANALYTICS_HASH_KEY: 'too-short' }).join()).toContain('ANALYTICS_HASH_KEY');
      expect(problems({ ANALYTICS_ENABLED: 'yes' }).join()).toContain('ANALYTICS_ENABLED');
      expect(problems({ ANALYTICS_RETENTION_DAYS: '0' }).join()).toContain('ANALYTICS_RETENTION_DAYS');
      expect(problems({ ANALYTICS_RETENTION_DAYS: '5000' }).join()).toContain('ANALYTICS_RETENTION_DAYS');
      expect(
        problems({
          NODE_ENV: 'production',
          JWT_SECRET: HASH_KEY,
          DATABASE_URL: 'postgresql://u:p@db.example:5432/app',
          REDIS_URL: 'rediss://u:p@r.example:6379',
          ANALYTICS_HASH_KEY: 'short',
        }).join(),
      ).toContain('ANALYTICS_HASH_KEY');
      expect(loadAppConfig({ ANALYTICS_ENABLED: 'true', ANALYTICS_HASH_KEY: HASH_KEY, ANALYTICS_RETENTION_DAYS: '180' }).analytics).toEqual({
        enabled: true,
        hashKey: HASH_KEY,
        retentionDays: 180,
      });
    });
  });

  describe('Schema validation & pseudonymous actor keys', () => {
    it('hashes account IDs deterministically with HMAC-SHA256 and never echoes raw IDs', () => {
      const accountId = '11111111-1111-4111-8111-111111111111';
      const key1 = computeAnalyticsActorKey(accountId, HASH_KEY);
      const key2 = computeAnalyticsActorKey(accountId, HASH_KEY);
      expect(key1).toBe(key2);
      expect(key1).toMatch(/^[0-9a-f]{64}$/);
      expect(key1).not.toContain(accountId);
      expect(computeAnalyticsActorKey(accountId, 'b'.repeat(32))).not.toBe(key1);
    });

    it('validates all 12 allowlisted doc 18 §4 events', () => {
      const validCases: Array<[AnalyticsEventName, Record<string, unknown>]> = [
        [AnalyticsEventName.OTP_REQUESTED, { channel: 'sms' }],
        [AnalyticsEventName.OTP_VERIFIED, { channel: 'email', attempt_no: 2 }],
        [AnalyticsEventName.PROFILE_SAVED, { dob_calendar: 'BS', has_parent_hint: true }],
        [AnalyticsEventName.LINK_PATH_STARTED, { path: 'find_my_family' }],
        [AnalyticsEventName.LINK_COMPLETED, { path: 'review', days_since_profile: 3 }],
        [AnalyticsEventName.CALENDAR_OPENED, { entry: 'tab' }],
        [
          AnalyticsEventName.EVENT_PUBLISHED,
          { type: EventType.BRATABANDHA, audience_preset: 'FAMILY', recipient_bucket: '11-50' },
        ],
        [
          AnalyticsEventName.EVENT_PUBLISHED,
          { type: EventType.KUL_PUJA, audience_preset: 'GENEALOGY_DEFAULT', recipient_bucket: '1-10' },
        ],
        [
          AnalyticsEventName.EVENT_PUBLISHED,
          { type: EventType.BIWAHA, audience_preset: 'GENEALOGY_BOTH_FAMILIES', recipient_bucket: '51+' },
        ],
        [AnalyticsEventName.PUSH_RECEIVED, { kind: 'reminder', lag_bucket: '< 1 min' }],
        [AnalyticsEventName.PUSH_OPENED, { kind: 'event' }],
        [AnalyticsEventName.RSVP_SUBMITTED, { response: 'GOING', via: 'self', first_or_change: 'first' }],
        [AnalyticsEventName.CHAT_FROM_EVENT, { action: 'group_created' }],
        [AnalyticsEventName.ERROR_SHOWN, { screen: 'calendar', code: ErrorCode.FORBIDDEN }],
      ];
      for (const [event, props] of validCases) {
        expect(validateAnalyticsEvent(event, props)).toEqual(props);
      }
    });

    it('rejects unknown properties, free text, and PII fields on every event', () => {
      expect(() =>
        validateAnalyticsEvent(AnalyticsEventName.EVENT_PUBLISHED, {
          type: EventType.BIWAHA,
          audience_preset: 'FAMILY',
          recipient_bucket: '1-10',
          title: 'Secret Wedding Title',
        }),
      ).toThrow();
      expect(() =>
        validateAnalyticsEvent(AnalyticsEventName.PROFILE_SAVED, {
          dob_calendar: 'AD',
          has_parent_hint: false,
          phone: '+9779800000000',
        }),
      ).toThrow();
      expect(() =>
        validateAnalyticsEvent(AnalyticsEventName.ERROR_SHOWN, {
          screen: 'auth',
          code: 'Arbitrary free text error message with user email@example.com',
        }),
      ).toThrow();
      expect(() =>
        validateAnalyticsEvent('arbitrary_event' as AnalyticsEventName, { foo: 'bar' }),
      ).toThrow();
    });
  });

  describe('AnalyticsService privacy, gating, best-effort recording & worker retention', () => {
    const makeService = (overrides?: {
      enabled?: boolean;
      isMinor?: boolean;
      analyticsOptOut?: boolean;
      dbImpl?: jest.Mock;
      minorThrows?: boolean;
    }) => {
      const query =
        overrides?.dbImpl ??
        jest.fn(async (sql: string) => {
          if (sql.includes('analytics_opt_out')) {
            return { rows: [{ analytics_opt_out: overrides?.analyticsOptOut ?? false }], rowCount: 1 };
          }
          return { rows: [], rowCount: 1 };
        });
      const db = { query };
      const minorPolicy = {
        isKnownMinor: overrides?.minorThrows
          ? jest.fn().mockRejectedValue(new Error('DB connection lost'))
          : jest.fn().mockResolvedValue(overrides?.isMinor ?? false),
      };
      const config = loadAppConfig({
        NODE_ENV: 'test',
        ANALYTICS_ENABLED: overrides?.enabled === false ? 'false' : 'true',
        ANALYTICS_HASH_KEY: HASH_KEY,
      });
      const service = new AnalyticsService(db as never, config, minorPolicy as never);
      return { service, db, minorPolicy };
    };

    it('writes zero rows when ANALYTICS_ENABLED is false', async () => {
      const { service, db } = makeService({ enabled: false });
      service.record(AnalyticsEventName.CALENDAR_OPENED, 'u-1', { entry: 'tab' });
      await service.flush();
      expect(db.query).not.toHaveBeenCalled();
    });

    it('excludes minor accounts via MinorPolicyService', async () => {
      const { service, db, minorPolicy } = makeService({ enabled: true, isMinor: true });
      service.record(AnalyticsEventName.CALENDAR_OPENED, 'minor-user-id', { entry: 'tab' });
      await service.flush();
      expect(minorPolicy.isKnownMinor).toHaveBeenCalledWith('minor-user-id');
      expect(db.query).not.toHaveBeenCalled();
    });

    it('drops authenticated events when the minor policy is unavailable (fail closed)', async () => {
      const db = { query: jest.fn().mockResolvedValue({ rows: [], rowCount: 1 }) };
      const config = loadAppConfig({ NODE_ENV: 'test', ANALYTICS_ENABLED: 'true', ANALYTICS_HASH_KEY: HASH_KEY });
      const service = new AnalyticsService(db as never, config);
      service.record(AnalyticsEventName.CALENDAR_OPENED, 'u-unknown-policy', { entry: 'tab' });
      await service.flush();
      expect(db.query).not.toHaveBeenCalled();
    });

    it('records adult events with HMAC actor_key and validated properties', async () => {
      const { service, db } = makeService({ enabled: true, isMinor: false });
      const userId = '22222222-2222-4222-8222-222222222222';
      service.record(AnalyticsEventName.RSVP_SUBMITTED, userId, {
        response: 'GOING',
        via: 'self',
        first_or_change: 'first',
      });
      await service.flush();
      const insertCalls = db.query.mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO analytics_events'));
      expect(insertCalls).toHaveLength(1);
      const [sql, params] = insertCalls[0];
      expect(sql).toContain('INSERT INTO analytics_events');
      expect(params[0]).toBe(AnalyticsEventName.RSVP_SUBMITTED);
      expect(params[1]).toBe(computeAnalyticsActorKey(userId, HASH_KEY));
      expect(params[1]).not.toBe(userId);
      expect(JSON.parse(params[2])).toEqual({
        response: 'GOING',
        via: 'self',
        first_or_change: 'first',
      });
    });

    it('never throws or slows caller on DB/policy errors and logs only neutral codes', async () => {
      const dbImpl = jest.fn().mockRejectedValue(new Error('sensitive postgres detail user=alice@example.com'));
      const { service } = makeService({ enabled: true, dbImpl });
      const warnSpy = jest.spyOn((service as unknown as { logger: { warn: jest.Mock } }).logger, 'warn').mockImplementation();

      expect(() =>
        service.record(AnalyticsEventName.OTP_REQUESTED, null, { channel: 'sms' }),
      ).not.toThrow();
      await service.flush();
      expect(warnSpy).toHaveBeenCalledWith('ANALYTICS_RECORD_UNAVAILABLE');
      expect(warnSpy.mock.calls[0].join(' ')).not.toContain('alice');
    });

    it('starts purge loop only when runsBackgroundJobs() is true (worker/all, never api)', async () => {
      const prevRole = process.env.ROLE;
      const prevEnv = process.env.NODE_ENV;
      const setIntervalSpy = jest.spyOn(global, 'setInterval');
      try {
        process.env.NODE_ENV = 'production';
        process.env.ROLE = 'api';
        const api = makeService({ enabled: true });
        await api.service.onModuleInit();
        expect(setIntervalSpy).not.toHaveBeenCalled();
        await api.service.onModuleDestroy();

        process.env.ROLE = 'worker';
        const worker = makeService({ enabled: true });
        await worker.service.onModuleInit();
        expect(setIntervalSpy).toHaveBeenCalledTimes(1);
        await worker.service.onModuleDestroy();
      } finally {
        setIntervalSpy.mockRestore();
        process.env.ROLE = prevRole;
        process.env.NODE_ENV = prevEnv;
      }
    });

    it('deletes expired rows in bounded batches using retentionDays cutoff', async () => {
      const dbImpl = jest.fn().mockResolvedValueOnce({ rowCount: 3, rows: [] });
      const { service, db } = makeService({ enabled: true, dbImpl });
      const now = new Date('2026-12-09T00:00:00.000Z');
      const deleted = await service.purgeExpired(now);
      expect(deleted).toBe(3);
      const [sql, params] = db.query.mock.calls[0];
      expect(sql).toContain('DELETE FROM analytics_events');
      const expectedCutoff = new Date(now.getTime() - 395 * 86_400_000).toISOString();
      expect(params[0]).toBe(expectedCutoff);
    });

    it('F-2: drops events for opted-out accounts and records again when toggled back', async () => {
      let optedOut = true;
      const dbImpl = jest.fn(async (sql: string) => {
        if (sql.includes('analytics_opt_out')) {
          return { rows: [{ analytics_opt_out: optedOut }], rowCount: 1 };
        }
        return { rows: [], rowCount: 1 };
      });
      const { service, db } = makeService({ enabled: true, isMinor: false, dbImpl });
      const userId = '66666666-6666-4666-8666-666666666666';

      service.record(AnalyticsEventName.CALENDAR_OPENED, userId, { entry: 'tab' });
      await service.flush();
      expect(db.query.mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO analytics_events'))).toHaveLength(0);

      optedOut = false;
      service.record(AnalyticsEventName.CALENDAR_OPENED, userId, { entry: 'tab' });
      await service.flush();
      expect(db.query.mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO analytics_events'))).toHaveLength(1);
    });

    it('F-2: keeps anonymous (null actor) events unaffected and fails closed when account lookup returns no row', async () => {
      const dbImpl = jest.fn(async (sql: string) => {
        if (sql.includes('analytics_opt_out')) {
          return { rows: [], rowCount: 0 };
        }
        return { rows: [], rowCount: 1 };
      });
      const { service, db } = makeService({ enabled: true, isMinor: false, dbImpl });

      service.record(AnalyticsEventName.OTP_REQUESTED, null, { channel: 'sms' });
      await service.flush();
      const anonInserts = db.query.mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO analytics_events'));
      expect(anonInserts).toHaveLength(1);
      expect(anonInserts[0][1][1]).toBeNull();

      service.record(AnalyticsEventName.CALENDAR_OPENED, '77777777-7777-4777-8777-777777777777', { entry: 'tab' });
      await service.flush();
      expect(db.query.mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO analytics_events'))).toHaveLength(1);
    });

    it('F-2: deleteAccountEvents deletes rows by HMAC actor_key and skips when hashKey is unconfigured', async () => {
      const { service, db } = makeService({ enabled: true });
      const userId = '88888888-8888-4888-8888-888888888888';
      const deleted = await service.deleteAccountEvents(userId);
      expect(deleted).toBe(1);
      expect(db.query).toHaveBeenCalledWith(
        'DELETE FROM analytics_events WHERE actor_key = $1',
        [computeAnalyticsActorKey(userId, HASH_KEY)],
      );

      const noKeyConfig = loadAppConfig({ NODE_ENV: 'test', ANALYTICS_ENABLED: 'false' });
      const noKeyDb = { query: jest.fn() };
      const noKeyService = new AnalyticsService(noKeyDb as never, noKeyConfig);
      expect(await noKeyService.deleteAccountEvents(userId)).toBe(0);
      expect(noKeyDb.query).not.toHaveBeenCalled();
    });
  });

  describe('AnalyticsExceptionFilter & Super-Admin aggregate read guard', () => {
    it('maps exception path and code strictly to allowlists without leaking URL params or message', () => {
      const record = jest.fn();
      const mockAdapter = { reply: jest.fn(), isHeadersSent: jest.fn().mockReturnValue(false), getRequestUrl: jest.fn() };
      const filter = new AnalyticsExceptionFilter(
        { httpAdapter: mockAdapter } as never,
        { record } as never,
      );
      const superCatch = jest.spyOn(Object.getPrototypeOf(AnalyticsExceptionFilter.prototype), 'catch').mockImplementation();
      const host = {
        getType: () => 'http',
        switchToHttp: () => ({
          getRequest: () => ({
            originalUrl: '/calendar/events/99999999-9999-4999-8999-999999999999?token=secret',
            user: { id: '33333333-3333-4333-8333-333333333333' },
          }),
          getResponse: () => ({}),
        }),
      };

      filter.catch(new ForbiddenException({ errorCode: ErrorCode.FORBIDDEN, message: 'private reason' }), host as never);
      expect(record).toHaveBeenCalledWith(
        AnalyticsEventName.ERROR_SHOWN,
        '33333333-3333-4333-8333-333333333333',
        { screen: 'calendar', code: ErrorCode.FORBIDDEN },
      );
      expect(superCatch).toHaveBeenCalled();
      superCatch.mockRestore();
    });

    it('restricts AnalyticsController to SUPER_ADMIN via RolesGuard', () => {
      const guard = new RolesGuard(new Reflector());
      const ctx = {
        getHandler: () => AnalyticsController.prototype.daily,
        getClass: () => AnalyticsController,
        switchToHttp: () => ({ getRequest: () => ({ user: { id: 'u1', roles: ['VERIFIED_MEMBER'] } }) }),
      };
      expect(() => guard.canActivate(ctx as never)).toThrow(ForbiddenException);
    });

    it('returns daily aggregate counts without actor keys and rejects invalid date ranges', async () => {
      const dbImpl = jest.fn().mockResolvedValueOnce({
        rows: [{ day: '2026-12-09', event_name: AnalyticsEventName.CALENDAR_OPENED, count: 4 }],
      });
      const config = loadAppConfig({ NODE_ENV: 'test', ANALYTICS_ENABLED: 'true', ANALYTICS_HASH_KEY: HASH_KEY });
      const service = new AnalyticsService({ query: dbImpl } as never, config);
      const summary = await service.dailySummary('2026-12-01', '2026-12-09');
      expect(summary).toEqual({
        timezone: 'Asia/Kathmandu',
        from: '2026-12-01',
        to: '2026-12-09',
        items: [{ day: '2026-12-09', eventName: AnalyticsEventName.CALENDAR_OPENED, count: 4 }],
      });
      await expect(service.dailySummary('2026-12-10', '2026-12-01')).rejects.toThrow();
    });

    it('records push_received only on first device receipt via NotificationInboxService.recordDeviceReceipt', async () => {
      const now = new Date('2026-12-09T10:02:00.000Z');
      const dispatched = new Date('2026-12-09T10:00:00.000Z');
      const intentId = '44444444-4444-4444-8444-444444444444';
      const userId = '55555555-5555-4555-8555-555555555555';
      const db = {
        query: jest
          .fn()
          .mockResolvedValueOnce({
            rows: [
              {
                id: intentId,
                device_received_at: now,
                prev_device_received_at: null,
                event_type: 'CALENDAR_EVENT_DAY_REMINDER',
                dispatched_at: dispatched,
                created_at: dispatched,
              },
            ],
          })
          .mockResolvedValueOnce({
            rows: [
              {
                id: intentId,
                device_received_at: now,
                prev_device_received_at: now,
                event_type: 'CALENDAR_EVENT_DAY_REMINDER',
                dispatched_at: dispatched,
                created_at: dispatched,
              },
            ],
          })
          .mockResolvedValueOnce({ rows: [] }),
      };
      const record = jest.fn();
      const inbox = new NotificationInboxService(db as never, { record } as never);

      const first = await inbox.recordDeviceReceipt(userId, intentId);
      expect(first).toEqual({ id: intentId, receivedAt: now });
      expect(record).toHaveBeenCalledWith(AnalyticsEventName.PUSH_RECEIVED, userId, {
        kind: 'reminder',
        lag_bucket: '1-5 min',
      });

      await inbox.recordDeviceReceipt(userId, intentId);
      expect(record).toHaveBeenCalledTimes(1);

      await expect(inbox.recordDeviceReceipt(userId, intentId)).rejects.toThrow();
    });
  });
});
