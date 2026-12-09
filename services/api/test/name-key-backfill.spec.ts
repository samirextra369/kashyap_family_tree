import { NameKeyBackfillService } from '../src/database/name-key-backfill.service';
import type { DatabaseService } from '../src/database/database.service';

describe('NameKeyBackfillService periodic tick (F-1)', () => {
  const savedEnv = { ...process.env };
  let intervalSpy: jest.SpyInstance;
  let unrefMock: jest.Mock;
  let clearSpy: jest.SpyInstance;
  let capturedCallback: (() => void) | undefined;
  let capturedMs: number | undefined;

  beforeEach(() => {
    process.env = { ...savedEnv, NODE_ENV: 'development' };
    delete process.env.ROLE;
    unrefMock = jest.fn();
    capturedCallback = undefined;
    capturedMs = undefined;
    intervalSpy = jest.spyOn(global, 'setInterval').mockImplementation(((cb: () => void, ms?: number) => {
      capturedCallback = cb;
      capturedMs = ms;
      return { unref: unrefMock } as unknown as NodeJS.Timeout;
    }) as typeof setInterval);
    clearSpy = jest.spyOn(global, 'clearInterval').mockImplementation((() => undefined) as typeof clearInterval);
  });

  afterEach(() => {
    intervalSpy.mockRestore();
    clearSpy.mockRestore();
    process.env = { ...savedEnv };
  });

  function makeDb(isMemory = false): {
    db: DatabaseService;
    updates: Array<{ ids: string[]; nameKeys: Array<string | null>; phoneticKeys: Array<string | null> }>;
  } {
    const updates: Array<{ ids: string[]; nameKeys: Array<string | null>; phoneticKeys: Array<string | null> }> = [];
    const client = {
      query: jest.fn(async (sql: string, params: unknown[] = []) => {
        if (sql.includes('SELECT id, full_name FROM person_names')) {
          return { rows: [{ id: '00000000-0000-4000-8000-000000000001', full_name: 'सीता अधिकारी' }] };
        }
        if (sql.includes('UPDATE person_names AS n')) {
          updates.push({
            ids: params[1] as string[],
            nameKeys: params[2] as Array<string | null>,
            phoneticKeys: params[3] as Array<string | null>,
          });
        }
        return { rows: [] };
      }),
    };
    const db = {
      getIsMemoryDb: () => isMemory,
      transaction: jest.fn(async (fn: (c: typeof client) => Promise<number>) => fn(client)),
    } as unknown as DatabaseService;
    return { db, updates };
  }

  it('updates an unkeyed row in one tick even under NODE_ENV=test when called directly', async () => {
    process.env.NODE_ENV = 'test';
    const { db, updates } = makeDb(false);
    const service = new NameKeyBackfillService(db);

    const updated = await service.tick();

    expect(updated).toBe(1);
    expect(updates).toEqual([
      {
        ids: ['00000000-0000-4000-8000-000000000001'],
        nameKeys: ['sita adhikari'],
        phoneticKeys: ['sit adikari'],
      },
    ]);
  });

  it('does not start the periodic tick in ROLE=api or NODE_ENV=test', () => {
    const { db } = makeDb(false);
    const service = new NameKeyBackfillService(db);

    process.env.ROLE = 'api';
    service.onModuleInit();
    expect(intervalSpy).not.toHaveBeenCalled();

    delete process.env.ROLE;
    process.env.NODE_ENV = 'test';
    service.onModuleInit();
    expect(intervalSpy).not.toHaveBeenCalled();
  });

  it('registers an unrefd 5-minute interval in worker mode and stops cleanly on destroy', async () => {
    process.env.ROLE = 'worker';
    let releaseTick!: () => void;
    const { db } = makeDb(false);
    const service = new NameKeyBackfillService(db);
    const tickSpy = jest
      .spyOn(service, 'tick')
      .mockImplementation(() => new Promise<number>((resolve) => {
        releaseTick = () => resolve(1);
      }));

    service.onModuleInit();

    expect(intervalSpy).toHaveBeenCalledTimes(1);
    expect(capturedMs).toBe(5 * 60 * 1000);
    expect(unrefMock).toHaveBeenCalledTimes(1);

    // Firing twice while in flight does not overlap ticks
    capturedCallback?.();
    capturedCallback?.();
    expect(tickSpy).toHaveBeenCalledTimes(1);

    let destroyed = false;
    const destroyPromise = service.onModuleDestroy().then(() => {
      destroyed = true;
    });
    await Promise.resolve();
    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(destroyed).toBe(false);

    releaseTick();
    await destroyPromise;
    expect(destroyed).toBe(true);
  });
});
