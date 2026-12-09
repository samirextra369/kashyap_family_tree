import { ForbiddenException } from '@nestjs/common';
import { CalendarAudienceService } from '../src/modules/calendar/calendar-audience.service';
import {
  CalendarAudienceReresolveService,
  EVENT_AUDIENCE_STALE_ALERT_THRESHOLD_SECONDS,
} from '../src/modules/calendar/calendar-audience-reresolve.service';

describe('E3-6 CalendarAudienceReresolveService (unit)', () => {
  it('defines the 15-minute stale alert threshold constant', () => {
    expect(EVENT_AUDIENCE_STALE_ALERT_THRESHOLD_SECONDS).toBe(15 * 60);
  });

  it('keeps the stale flag set, increments attempts, and schedules backoff on error (fail closed)', async () => {
    const queries: Array<{ sql: string; params?: unknown[] }> = [];
    const tx = {
      query: jest.fn(async (sql: string, params?: unknown[]) => {
        queries.push({ sql, params });
        if (sql.includes('FROM calendar_events WHERE id = $1 FOR UPDATE')) {
          return {
            rows: [
              {
                id: 'event-1',
                host_user_id: 'host-1',
                lifecycle_state: 'ACTIVE',
                audience_preview_id: 'preview-1',
                version: 1,
                audience_stale_since: new Date(),
              },
            ],
          };
        }
        if (sql.includes('FROM calendar_audience_reresolve_jobs WHERE event_id = $1 FOR UPDATE')) {
          return { rows: [{ event_id: 'event-1', attempts: 0 }] };
        }
        if (sql.includes('FROM calendar_audience_previews WHERE id = $1')) {
          return {
            rows: [
              {
                actor_id: 'host-1',
                selection: { type: 'DESCENDANTS', ancestorPersonId: 'person-1' },
                audience_scope: 'INVITED_ONLY',
                branch_id: null,
              },
            ],
          };
        }
        return { rows: [] };
      }),
    };
    const db = {
      query: jest.fn(async (sql: string, params?: unknown[]) => {
        queries.push({ sql, params });
        if (sql.includes('UPDATE calendar_audience_reresolve_jobs') && sql.includes('RETURNING event_id')) {
          return { rows: [{ event_id: 'event-1' }] };
        }
        return { rows: [] };
      }),
      transaction: jest.fn(async (fn: (client: unknown) => Promise<unknown>) => fn(tx)),
    };
    const audiences = {
      selection: jest.fn((s: unknown) => s),
      resolve: jest.fn().mockRejectedValue(new Error('transient db timeout')),
    } as unknown as CalendarAudienceService;

    const service = new CalendarAudienceReresolveService(db as never, audiences);
    const processed = await service.processPendingReresolutions();
    expect(processed).toBe(0);

    // Must never clear audience_stale_since when resolve throws a non-ForbiddenException error
    expect(queries.some((q) => q.sql.includes('SET audience_stale_since = NULL'))).toBe(false);
    // Must increment attempts and release lease with backoff
    const errUpdate = queries.find(
      (q) => q.sql.includes('attempts = attempts + 1') && q.sql.includes('next_retry_at'),
    );
    expect(errUpdate).toBeDefined();
    expect(errUpdate?.params).toEqual(['event-1', 'RERESOLVE_FAILED']);
  });

  it('treats ForbiddenException from resolve as an empty audience and revokes existing recipients', async () => {
    const queries: Array<{ sql: string; params?: unknown[] }> = [];
    const tx = {
      query: jest.fn(async (sql: string, params?: unknown[]) => {
        queries.push({ sql, params });
        if (sql.includes('FROM calendar_events WHERE id = $1 FOR UPDATE')) {
          return {
            rows: [
              {
                id: 'event-2',
                host_user_id: 'host-1',
                lifecycle_state: 'ACTIVE',
                audience_preview_id: 'preview-2',
                version: 2,
                audience_stale_since: new Date(),
              },
            ],
          };
        }
        if (sql.includes('FROM calendar_audience_reresolve_jobs WHERE event_id = $1 FOR UPDATE')) {
          return { rows: [{ event_id: 'event-2', attempts: 0 }] };
        }
        if (sql.includes('FROM calendar_audience_previews WHERE id = $1')) {
          return {
            rows: [
              {
                actor_id: 'host-1',
                selection: { type: 'DESCENDANTS', ancestorPersonId: 'person-1' },
                audience_scope: 'INVITED_ONLY',
                branch_id: null,
              },
            ],
          };
        }
        if (sql.includes('FROM event_invitations')) {
          return {
            rows: [{ id: 'inv-1', invited_user_id: 'user-ravi', invited_person_id: 'person-ravi' }],
          };
        }
        if (sql.includes('UNION') && sql.includes('invited_user_id AS u_id')) {
          return { rows: [{ u_id: 'user-ravi' }] };
        }
        return { rows: [] };
      }),
    };
    const db = {
      query: jest.fn(async (sql: string, params?: unknown[]) => {
        queries.push({ sql, params });
        if (sql.includes('UPDATE calendar_audience_reresolve_jobs') && sql.includes('RETURNING event_id')) {
          return { rows: [{ event_id: 'event-2' }] };
        }
        return { rows: [] };
      }),
      transaction: jest.fn(async (fn: (client: unknown) => Promise<unknown>) => fn(tx)),
    };
    const audiences = {
      selection: jest.fn((s: unknown) => s),
      resolve: jest.fn().mockRejectedValue(new ForbiddenException('Ancestor is unavailable')),
    } as unknown as CalendarAudienceService;

    const service = new CalendarAudienceReresolveService(db as never, audiences);
    const processed = await service.processPendingReresolutions();
    expect(processed).toBe(1);

    expect(queries.some((q) => q.sql.includes('UPDATE event_invitations SET revoked_at = NOW()'))).toBe(true);
    expect(queries.some((q) => q.sql.includes("INSERT INTO calendar_event_revisions"))).toBe(true);
    expect(queries.some((q) => q.sql.includes('SET audience_stale_since = NULL'))).toBe(true);
  });

  it('logs EVENT_AUDIENCE_STALE with event id only when alerted', async () => {
    const db = {
      query: jest.fn(async () => ({ rows: [{ id: '00000000-0000-4000-8000-000000000099' }] })),
      transaction: jest.fn(),
    };
    const service = new CalendarAudienceReresolveService(db as never, {} as CalendarAudienceService);
    const warnSpy = jest.spyOn((service as unknown as { logger: { warn: (m: string) => void } }).logger, 'warn').mockImplementation(() => {});
    try {
      const alerted = await service.checkStaleAlerts();
      expect(alerted).toEqual(['00000000-0000-4000-8000-000000000099']);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0][0]).toContain('EVENT_AUDIENCE_STALE');
      expect(warnSpy.mock.calls[0][0]).toContain('00000000-0000-4000-8000-000000000099');
    } finally {
      warnSpy.mockRestore();
    }
  });
});
