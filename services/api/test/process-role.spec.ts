import { AuditDeliveryService } from '../src/modules/audit/audit-delivery.service';
import { NotificationDispatcherService } from '../src/modules/notifications/notification-dispatcher.service';
import { CalendarRecurrenceService } from '../src/modules/calendar/calendar-recurrence.service';
import { CalendarDeliveryService } from '../src/modules/calendar/calendar-delivery.service';
import { ProfileService } from '../src/modules/profile/profile.service';
import { ImageDerivativesService } from '../src/media/image-derivatives.service';
import { OrphanCleanupService } from '../src/media/orphan-cleanup.service';
import { LegacyMediaMigrationService } from '../src/media/legacy-media-migration.service';
import { NameKeyBackfillService } from '../src/database/name-key-backfill.service';
import { processRole, runsBackgroundJobs } from '../src/platform/runtime/process-role';
import { loadAppConfig } from '../src/platform/config/app-config';

// All 9 background loops (review A-5 + F-1). Built without DI: only onModuleInit is exercised.
const LOOPS: Array<[string, any]> = [
  ['audit delivery', AuditDeliveryService], ['notification dispatcher', NotificationDispatcherService],
  ['calendar recurrence', CalendarRecurrenceService], ['calendar reminders', CalendarDeliveryService],
  ['media deletion queue', ProfileService], ['image derivatives', ImageDerivativesService],
  ['orphan cleanup', OrphanCleanupService], ['legacy media migration', LegacyMediaMigrationService],
  ['name key backfill', NameKeyBackfillService],
];
const instance = (cls: any) => Object.assign(Object.create(cls.prototype), { migrations: { runMigrations: async () => {} } });

describe('Process role (E0-3)', () => {
  const saved = { ...process.env };
  // The dispatcher self-reschedules with setTimeout (E0-6); every other loop uses setInterval.
  let timers: jest.Mock, intervalSpy: jest.SpyInstance, timeoutSpy: jest.SpyInstance;
  beforeEach(() => {
    process.env = { ...saved, NODE_ENV: 'development' };
    timers = jest.fn(() => ({ unref() {}, ref() {} }));
    intervalSpy = jest.spyOn(global, 'setInterval').mockImplementation(timers as any);
    timeoutSpy = jest.spyOn(global, 'setTimeout').mockImplementation(timers as any);
  });
  afterEach(() => { intervalSpy.mockRestore(); timeoutSpy.mockRestore(); process.env = { ...saved }; });

  it('parses ROLE with a single-process default', () => {
    expect(processRole({})).toBe('all');
    expect(processRole({ ROLE: 'api' })).toBe('api');
    expect(processRole({ ROLE: 'worker' })).toBe('worker');
    expect(runsBackgroundJobs({ ROLE: 'api' })).toBe(false);
    expect(runsBackgroundJobs({})).toBe(true);
    expect(() => processRole({ ROLE: 'web' })).toThrow('ROLE must be');
  });

  it('rejects an unknown ROLE at boot through the typed config', () => {
    expect(() => loadAppConfig({ ROLE: 'workers' })).toThrow('ROLE must be api, worker or all');
    expect(loadAppConfig({ ROLE: 'api' }).role).toBe('api');
  });

  it.each(LOOPS)('%s registers no interval in ROLE=api', async (_name, cls) => {
    process.env.ROLE = 'api';
    await instance(cls).onModuleInit();
    expect(timers).not.toHaveBeenCalled();
  });

  it.each(LOOPS)('%s still starts in ROLE=worker', async (_name, cls) => {
    process.env.ROLE = 'worker';
    await instance(cls).onModuleInit();
    expect(timers).toHaveBeenCalledTimes(1);
  });

  it('reports the outbox and notification loops as running in the worker process', async () => {
    process.env.ROLE = 'api';
    const audit = instance(AuditDeliveryService); await audit.onModuleInit();
    const dispatcher = instance(NotificationDispatcherService); await dispatcher.onModuleInit();
    expect(audit.lifecycle).toBe('IN_WORKER_PROCESS');
    expect(dispatcher.lifecycle).toBe('IN_WORKER_PROCESS');
  });
});
