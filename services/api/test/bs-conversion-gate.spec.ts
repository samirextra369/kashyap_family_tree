import { BS_CALENDAR_DATASET_VERSION, BS_CALENDAR_YEARS, BsCalendarYear, bsToAd } from '@kashyap/localization';
import * as localization from '@kashyap/localization';
import { settingDefinition, settingValue } from '../src/modules/application-settings/application-settings.catalog';
import { capabilities, capabilitiesEtag } from '../src/modules/capabilities/capabilities';
import { validatePersonalProfile, readPersonalProfile } from '../src/modules/profile/profile-onboarding';
import { CalendarService } from '../src/modules/calendar/calendar.service';
import { EventAudienceScope } from '@kashyap/contracts';

function makeTestYears(overrides: Record<number, Partial<BsCalendarYear>>): Record<number, BsCalendarYear> {
  const copy: Record<number, BsCalendarYear> = {};
  for (const [y, entry] of Object.entries(BS_CALENDAR_YEARS)) {
    const year = Number(y);
    copy[year] = {
      months: [...entry.months],
      confidence: overrides[year]?.confidence ?? entry.confidence,
      source: overrides[year]?.source ?? entry.source,
    };
  }
  return copy;
}

describe('E2-2 BS conversion gate (AC-BS-SWITCH-1)', () => {
  const now = new Date('2026-12-01T18:15:00Z'); // 2026-12-02 NPT
  const validBase = {
    fullName: 'Fictional Member',
    nameLanguage: 'en',
    fatherName: 'Fictional Father',
  };

  describe('localization per-year confidence helpers', () => {
    it('blocks conversion for provisional years and outside BS 2000-2090', () => {
      const loc = localization as unknown as {
        getBsYearConfidence?: (y: number, years?: Record<number, BsCalendarYear>) => string | null;
        isBsYearApprovedForConversion?: (y: number, years?: Record<number, BsCalendarYear>) => boolean;
        bsToAdApproved?: (y: number, m: number, d: number, years?: Record<number, BsCalendarYear>) => Date | null;
      };
      expect(typeof loc.getBsYearConfidence).toBe('function');
      expect(typeof loc.isBsYearApprovedForConversion).toBe('function');
      expect(typeof loc.bsToAdApproved).toBe('function');

      // D-04 (12 Dec 2026): cross-checked years are verified; 2062 and 2084-2090 stay provisional.
      expect(loc.getBsYearConfidence!(2056)).toBe('verified');
      expect(loc.getBsYearConfidence!(2062)).toBe('provisional');
      expect(loc.getBsYearConfidence!(1999)).toBeNull();
      expect(loc.isBsYearApprovedForConversion!(2062)).toBe(false);
      expect(loc.bsToAdApproved!(2062, 1, 1)).toBeNull();

      const testYears = makeTestYears({
        2056: { confidence: 'verified', source: 'test-fixture' },
        2085: { confidence: 'provisional', source: 'test-fixture' },
      });
      expect(loc.isBsYearApprovedForConversion!(2056, testYears)).toBe(true);
      expect(loc.isBsYearApprovedForConversion!(2085, testYears)).toBe(false);
      expect(loc.isBsYearApprovedForConversion!(2062, testYears)).toBe(false);
      expect(loc.bsToAdApproved!(2056, 1, 1, testYears)).toEqual(bsToAd(2056, 1, 1));
      expect(loc.bsToAdApproved!(2085, 1, 1, testYears)).toBeNull();
      expect(loc.bsToAdApproved!(2062, 1, 1, testYears)).toBeNull();
      expect(loc.bsToAdApproved!(1999, 1, 1, testYears)).toBeNull();
      expect(loc.bsToAdApproved!(2091, 1, 1, testYears)).toBeNull();
    });
  });

  describe('application-settings catalog entry', () => {
    it('defines calendar.bsConversionApproved as a strict BOOLEAN setting', () => {
      const def = settingDefinition('calendar.bsConversionApproved');
      expect(def.type).toBe('BOOLEAN');
      expect(settingValue('calendar.bsConversionApproved', false)).toBe(false);
      expect(settingValue('calendar.bsConversionApproved', true)).toBe(true);
      for (const bad of ['true', 'false', 1, 0, null, undefined, []]) {
        expect(() => settingValue('calendar.bsConversionApproved', bad)).toThrow();
      }
    });
  });

  describe('capabilities payload & ETag', () => {
    it('exposes bsConversionApproved and changes ETag when toggled', () => {
      const fn = capabilities as unknown as (env?: NodeJS.ProcessEnv, min?: string, bs?: boolean) => Record<string, unknown>;
      const off = fn({}, '1.0.0', false);
      const on = fn({}, '1.0.0', true);
      expect(off).toEqual({
        communityReels: false,
        chatCalls: false,
        chatAttachmentUploads: true,
        chatInlineAttachments: true,
        communityReactionType: 'like',
        communityReactionCountsPublic: false,
        bsConversionApproved: false,
        minAppVersion: '1.0.0',
        calendarDatasetVersion: BS_CALENDAR_DATASET_VERSION,
      });
      expect(on).toMatchObject({ bsConversionApproved: true });
      expect(capabilitiesEtag(off as never)).not.toBe(capabilitiesEtag(on as never));
    });
  });

  describe('BS DOB onboarding gate', () => {
    const verifiedYears = makeTestYears({
      2056: { confidence: 'verified', source: 'test-fixture' },
      2068: { confidence: 'verified', source: 'test-fixture' },
      2083: { confidence: 'verified', source: 'test-fixture' },
      2085: { confidence: 'provisional', source: 'test-fixture' },
    });

    it('keeps 503 with exact existing message when gate is OFF even if year is verified', () => {
      const validate = validatePersonalProfile as unknown as (
        body: unknown,
        now: Date,
        minAgeYears?: number,
        opts?: { bsConversionApproved?: boolean; bsYears?: Record<number, BsCalendarYear> },
      ) => unknown;
      expect(() =>
        validate({ ...validBase, birthDate: { calendar: 'BS', value: '2056-01-01' } }, now, 16, {
          bsConversionApproved: false,
          bsYears: verifiedYears,
        }),
      ).toThrow('BS birth date validation is awaiting approved calendar data; enter the original AD date if known');
    });

    it('keeps 503 when gate is ON but BS year confidence is unverified or provisional', () => {
      const validate = validatePersonalProfile as unknown as (
        body: unknown,
        now: Date,
        minAgeYears?: number,
        opts?: { bsConversionApproved?: boolean; bsYears?: Record<number, BsCalendarYear> },
      ) => unknown;
      for (const year of ['2062-01-01', '2085-01-01']) {
        expect(() =>
          validate({ ...validBase, birthDate: { calendar: 'BS', value: year } }, now, 16, {
            bsConversionApproved: true,
            bsYears: verifiedYears,
          }),
        ).toThrow('awaiting approved calendar data');
      }
    });

    it('accepts a verified BS DOB when gate is ON, enforces NPT future/minAge, and preserves BS calendar', () => {
      const validate = validatePersonalProfile as unknown as (
        body: unknown,
        now: Date,
        minAgeYears?: number,
        opts?: { bsConversionApproved?: boolean; bsYears?: Record<number, BsCalendarYear> },
      ) => { birthDate: { calendar: string; value: string } };

      const saved = validate({ ...validBase, birthDate: { calendar: 'BS', value: '2056-01-01' } }, now, 16, {
        bsConversionApproved: true,
        bsYears: verifiedYears,
      });
      expect(saved.birthDate).toEqual({ calendar: 'BS', value: '2056-01-01' });
      expect(readPersonalProfile(saved)).toEqual(saved);

      // 2068-08-16 BS converts to 2011-12-02 AD -> 15 years old on 2026-12-02 NPT (< 16)
      expect(() =>
        validate({ ...validBase, birthDate: { calendar: 'BS', value: '2068-08-16' } }, now, 16, {
          bsConversionApproved: true,
          bsYears: verifiedYears,
        }),
      ).toThrow('minimum age');

      // 2083-08-17 BS converts to 2026-12-03 AD -> future in NPT on 2026-12-02
      expect(() =>
        validate({ ...validBase, birthDate: { calendar: 'BS', value: '2083-08-17' } }, now, undefined, {
          bsConversionApproved: true,
          bsYears: verifiedYears,
        }),
      ).toThrow('future');

      // Out-of-range BS year never invents/converts
      expect(() =>
        validate({ ...validBase, birthDate: { calendar: 'BS', value: '1985-05-10' } }, now, undefined, {
          bsConversionApproved: true,
          bsYears: verifiedYears,
        }),
      ).toThrow('outside supported range');
    });
  });

  describe('CalendarService BS event reminder gate', () => {
    function makeCalendarService(bsApproved: boolean) {
      const insertedEvents: Array<Record<string, unknown>> = [];
      const actorRow = {
        id: '00000000-0000-4000-8000-000000000001',
        is_active: true,
        is_suspended: false,
        deleted_at: null,
        roles: ['VERIFIED_MEMBER'],
        linked_person_id: '00000000-0000-4000-8000-000000000002',
        linked_person_archived: false,
        linked_person_claimed: true,
        linked_person_claimed_user_id: '00000000-0000-4000-8000-000000000001',
      };
      const query = jest.fn(async (sql: string, params?: unknown[]) => {
        if (sql.includes('FROM user_accounts u')) return { rows: [actorRow] };
        if (sql.includes('INSERT INTO calendar_events')) {
          const row = {
            id: '00000000-0000-4000-8000-000000000099',
            host_user_id: params?.[0],
            title: params?.[1],
            description: params?.[2],
            event_type: params?.[3],
            audience_scope: params?.[4],
            branch_id: params?.[5],
            location: params?.[6],
            date_bs: params?.[7],
            tithi_year_bs: params?.[8],
            tithi_month_bs: params?.[9],
            tithi_paksha: params?.[10],
            tithi_number: params?.[11],
            is_public: params?.[12],
            provenance: JSON.parse(String(params?.[13])),
            starts_at: params?.[14],
            reminder_offsets: params?.[15],
            version: 1,
            lifecycle_state: 'ACTIVE',
            created_at: new Date(),
            updated_at: new Date(),
          };
          insertedEvents.push(row);
          return { rows: [row] };
        }
        if (sql.includes('FROM event_invitations')) return { rows: [] };
        return { rows: [] };
      });
      const db = {
        transaction: jest.fn((run: (c: { query: typeof query }) => unknown) => run({ query })),
        query,
      };
      const delivery = {
        recordNotice: jest.fn().mockResolvedValue('00000000-0000-4000-8000-000000000010'),
        reschedule: jest.fn().mockResolvedValue(undefined),
      };
      const settings = {
        calendarPolicy: jest.fn().mockResolvedValue({ maxInvitees: 100, maxPersons: 1000, maxEdges: 10000, previewTtlMinutes: 10, versions: {} }),
        bsConversionApproved: jest.fn().mockResolvedValue(bsApproved),
      };
      const service = new CalendarService(db as never, delivery as never, {} as never, settings as never);
      return { service, insertedEvents, delivery, settings };
    }

    it('blocks BS event reminders when gate is OFF, and lifts the guard only for verified BS years when gate is ON', async () => {
      const dto = {
        title: 'Fictional BS Ceremony',
        eventType: 'GENERAL_EVENT',
        audienceScope: EventAudienceScope.PRIVATE,
        solarDate: '2084-05-15',
        reminderOffsets: [60],
      };

      const off = makeCalendarService(false);
      await expect(off.service.createEvent('00000000-0000-4000-8000-000000000001', dto)).rejects.toThrow(
        'Reminders require an explicit future Gregorian event time; BS/Tithi conversion is unavailable',
      );

      const on = makeCalendarService(true);
      // Unverified year still blocks reminders even when gate is ON
      await expect(on.service.createEvent('00000000-0000-4000-8000-000000000001', dto)).rejects.toThrow(
        'BS/Tithi conversion is unavailable',
      );

      // Mark 2084 verified and 2085 provisional temporarily
      const prev2084 = BS_CALENDAR_YEARS[2084].confidence;
      const prev2085 = BS_CALENDAR_YEARS[2085].confidence;
      BS_CALENDAR_YEARS[2084].confidence = 'verified';
      BS_CALENDAR_YEARS[2085].confidence = 'provisional';
      try {
        const created = await on.service.createEvent('00000000-0000-4000-8000-000000000001', dto);
        expect(created.solarDate).toBe('2084-05-15');
        expect(created.isAllDay).toBe(true);
        expect(created.startsAt).toBe(bsToAd(2084, 5, 15)!.toISOString());
        expect(created.reminderOffsets).toEqual([60]);
        expect(on.insertedEvents[0].provenance).toMatchObject({
          source: 'SOLAR_BS',
          conversionStatus: 'CONVERTED',
          datasetVersion: BS_CALENDAR_DATASET_VERSION,
          confidence: 'verified',
        });

        // Provisional year still cannot schedule reminders, though event without reminders succeeds
        await expect(
          on.service.createEvent('00000000-0000-4000-8000-000000000001', { ...dto, solarDate: '2085-05-15' }),
        ).rejects.toThrow('BS/Tithi conversion is unavailable');

        const provisionalNoReminder = await on.service.createEvent('00000000-0000-4000-8000-000000000001', {
          ...dto,
          solarDate: '2085-05-15',
          reminderOffsets: [],
        });
        expect(provisionalNoReminder.startsAt).toBeNull();
      } finally {
        BS_CALENDAR_YEARS[2084].confidence = prev2084;
        BS_CALENDAR_YEARS[2085].confidence = prev2085;
      }
    });
  });
});
