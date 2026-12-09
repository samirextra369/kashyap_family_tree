import { calendarPushResumeAt, computeEventReminderSchedule } from '../src/modules/calendar/calendar-notification-time';
import { NotificationDispatcherService } from '../src/modules/notifications/notification-dispatcher.service';
import { NotificationInboxService } from '../src/modules/notifications/notification-inbox.service';

describe('Approved calendar PUSH quiet hours in Asia/Kathmandu', () => {
  it.each([
    ['2026-12-01T01:14:59Z', '2026-12-01T01:15:00.000Z'], // 06:59:59 -> 07:00 NPT
    ['2026-12-01T01:15:00Z', null],
    ['2026-12-01T02:15:00Z', null], // 08:00 is outside quiet hours
    ['2026-12-01T15:14:59Z', null], // 20:59:59 NPT
    ['2026-12-01T15:15:00Z', '2026-12-02T01:15:00.000Z'], // 21:00 NPT
    ['2026-12-31T18:15:00Z', '2027-01-01T01:15:00.000Z'], // Nepal midnight/year boundary
    ['2028-02-29T17:30:00Z', '2028-03-01T01:15:00.000Z'],
  ])('defers %s until %s', (instant, resume) => {
    expect(calendarPushResumeAt(new Date(instant))?.toISOString() ?? null).toBe(resume);
  });

  it.each(['UTC', 'America/New_York', 'Asia/Kathmandu'])('does not inherit host DST or zone %s', (zone) => {
    const prior = process.env.TZ;
    try {
      process.env.TZ = zone;
      expect(calendarPushResumeAt(new Date('2026-03-08T17:00:00Z'))?.toISOString()).toBe('2026-03-09T01:15:00.000Z');
    } finally {
      if (prior === undefined) delete process.env.TZ;
      else process.env.TZ = prior;
    }
  });

  it('D-12(c): keeps NPT default when device-tz option is off, and respects opt-in IANA zone + DST when on', () => {
    // 22:30 NPT = 16:45Z (16:45 GMT in London winter -> daytime in London, quiet in NPT)
    const lateNpt = new Date('2026-12-01T16:45:00.000Z');
    expect(calendarPushResumeAt(lateNpt, { useDeviceTimeZone: false, timeZone: 'Europe/London' })?.toISOString()).toBe(
      '2026-12-02T01:15:00.000Z',
    );
    expect(calendarPushResumeAt(lateNpt, { useDeviceTimeZone: true, timeZone: 'Europe/London' })).toBeNull();

    // 08:00 NPT = 02:15Z (02:15 GMT in London winter -> quiet in London, resumes 07:00Z)
    const morningNpt = new Date('2026-12-01T02:15:00.000Z');
    expect(calendarPushResumeAt(morningNpt, { useDeviceTimeZone: true, timeZone: 'Europe/London' })?.toISOString()).toBe(
      '2026-12-01T07:00:00.000Z',
    );

    // London summer (BST = UTC+1): 21:30 BST = 20:30Z -> resumes 07:00 BST = 06:00Z next day
    expect(
      calendarPushResumeAt(new Date('2026-06-01T20:30:00.000Z'), {
        useDeviceTimeZone: true,
        timeZone: 'Europe/London',
      })?.toISOString(),
    ).toBe('2026-06-02T06:00:00.000Z');

    // DST spring-forward in London (2027-03-28): 22:00 GMT on 2027-03-27 -> 07:00 BST = 06:00Z on 2027-03-28
    expect(
      calendarPushResumeAt(new Date('2027-03-27T22:00:00.000Z'), {
        useDeviceTimeZone: true,
        timeZone: 'Europe/London',
      })?.toISOString(),
    ).toBe('2027-03-28T06:00:00.000Z');

    // DST fall-back in New York (2026-11-01): 22:00 EDT (2026-11-01T02:00Z) -> 07:00 EST = 12:00Z
    expect(
      calendarPushResumeAt(new Date('2026-11-01T02:00:00.000Z'), {
        useDeviceTimeZone: true,
        timeZone: 'America/New_York',
      })?.toISOString(),
    ).toBe('2026-11-01T12:00:00.000Z');

    // Invalid zone falls back safely to NPT
    expect(
      calendarPushResumeAt(lateNpt, { useDeviceTimeZone: true, timeZone: 'Mars/Base' })?.toISOString(),
    ).toBe('2026-12-02T01:15:00.000Z');
  });
});

describe('E4-7 reminder scheduling (D-05 default vs D-12 early event)', () => {
  const publishAt = new Date('2027-06-10T08:15:00.000Z'); // 2027-06-10 14:00 NPT

  it('uses 08:00 NPT on event date under D-05 default and rejects past timed events', () => {
    const earlyNextDay = new Date('2027-06-11T01:45:00.000Z'); // 2027-06-11 07:30 NPT
    expect(
      computeEventReminderSchedule({ startsAt: earlyNextDay, isAllDay: false, now: publishAt, reminderEdgesEnabled: false }),
    ).toEqual({
      localDate: '2027-06-11',
      dueAt: new Date('2027-06-11T02:15:00.000Z'),
      reminderKind: 'EVENT_DAY',
    });

    // Timed event already started -> null
    expect(
      computeEventReminderSchedule({
        startsAt: new Date('2027-06-10T08:00:00.000Z'),
        isAllDay: false,
        now: publishAt,
        reminderEdgesEnabled: false,
      }),
    ).toBeNull();

    // All-day BS event on today (00:00 NPT) -> still scheduled for today 08:00 NPT
    expect(
      computeEventReminderSchedule({
        startsAt: new Date('2027-06-09T18:15:00.000Z'),
        isAllDay: true,
        now: publishAt,
        reminderEdgesEnabled: false,
      }),
    ).toEqual({
      localDate: '2027-06-10',
      dueAt: new Date('2027-06-10T02:15:00.000Z'),
      reminderKind: 'EVENT_DAY',
    });
  });

  it('D-12(a): schedules 20:00 NPT evening before only for timed events starting before 09:00 NPT', () => {
    // 08:59 NPT on 2027-06-11 -> evening before at 20:00 NPT on 2027-06-10 (14:15Z)
    expect(
      computeEventReminderSchedule({
        startsAt: new Date('2027-06-11T03:14:00.000Z'),
        isAllDay: false,
        now: publishAt,
        reminderEdgesEnabled: true,
      }),
    ).toEqual({
      localDate: '2027-06-11',
      dueAt: new Date('2027-06-10T14:15:00.000Z'),
      reminderKind: 'EVENING_BEFORE',
    });

    // 09:00 NPT on 2027-06-11 -> standard 08:00 NPT on 2027-06-11 (02:15Z)
    expect(
      computeEventReminderSchedule({
        startsAt: new Date('2027-06-11T03:15:00.000Z'),
        isAllDay: false,
        now: publishAt,
        reminderEdgesEnabled: true,
      }),
    ).toEqual({
      localDate: '2027-06-11',
      dueAt: new Date('2027-06-11T02:15:00.000Z'),
      reminderKind: 'EVENT_DAY',
    });

    // All-day BS event (00:00 NPT) -> never treated as an early morning timed event
    expect(
      computeEventReminderSchedule({
        startsAt: new Date('2027-06-10T18:15:00.000Z'),
        isAllDay: true,
        now: publishAt,
        reminderEdgesEnabled: true,
      }),
    ).toEqual({
      localDate: '2027-06-11',
      dueAt: new Date('2027-06-11T02:15:00.000Z'),
      reminderKind: 'EVENT_DAY',
    });

    // Published after 20:00 NPT on 2027-06-10 for 07:30 NPT on 2027-06-11 -> evening-before trigger already passed
    expect(
      computeEventReminderSchedule({
        startsAt: new Date('2027-06-11T01:45:00.000Z'),
        isAllDay: false,
        now: new Date('2027-06-10T14:30:00.000Z'),
        reminderEdgesEnabled: true,
      }),
    ).toBeNull();
  });
});

describe('AC-EVT-04-5 lock-screen & inbox calendar templates contain no names, places, or dates', () => {
  it('emits static privacy-safe messages across all calendar actions and reminder kinds', () => {
    const dispatcher = new NotificationDispatcherService({} as never);
    const inbox = new NotificationInboxService({} as never);
    const sensitiveRecord = {
      new_value: {
        title: 'Secret Wedding at Bindabasini Mandir',
        hostName: 'Hari Prasad Adhikari',
        location: 'Pokhara Ward 2',
        startsAt: '2027-06-10',
        reminderKind: 'EVENT_DAY',
      },
    };
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['CALENDAR_EVENT_CREATED', sensitiveRecord, 'नयाँ सांस्कृतिक/पारिवारिक कार्यक्रम थपिएको छ। (New calendar event added)'],
      ['CALENDAR_EVENT_UPDATED', sensitiveRecord, 'कार्यक्रम अपडेट उपलब्ध छ। (An event update is available)'],
      ['CALENDAR_EVENT_CANCELLED', sensitiveRecord, 'कार्यक्रम रद्द भएको छ। (An event was cancelled)'],
      ['CALENDAR_EVENT_REMINDER_DUE', sensitiveRecord, 'कार्यक्रमको सम्झना उपलब्ध छ। (An event reminder is available)'],
      ['CALENDAR_EVENT_DAY_REMINDER', sensitiveRecord, 'कार्यक्रमको सम्झना उपलब्ध छ। (An event reminder is available)'],
      [
        'CALENDAR_EVENT_DAY_REMINDER',
        { new_value: { ...sensitiveRecord.new_value, reminderKind: 'EVENING_BEFORE' } },
        'भोलि बिहान पारिवारिक कार्यक्रम छ। (Tomorrow morning: family ceremony)',
      ],
      ['CALENDAR_EVENT_RSVP_CHANGED', sensitiveRecord, 'कार्यक्रमको उपस्थितिसम्बन्धी जवाफ अपडेट भएको छ। (An event attendance response was updated)'],
    ];

    for (const [action, rec, expectedDispatcher] of cases) {
      const msg = (dispatcher as unknown as { formatNotificationMessage: (a: string, r: unknown) => string }).formatNotificationMessage(action, rec);
      expect(msg).toBe(expectedDispatcher);
      for (const secret of ['Secret Wedding', 'Bindabasini', 'Hari Prasad', 'Pokhara', '2027-06-10']) {
        expect(msg).not.toContain(secret);
      }
      const classified = (inbox as unknown as { classify: (a: string, nv: unknown) => { message: string } | null }).classify(action, rec.new_value);
      expect(classified?.message).toBeTruthy();
      for (const secret of ['Secret Wedding', 'Bindabasini', 'Hari Prasad', 'Pokhara', '2027-06-10']) {
        expect(classified!.message).not.toContain(secret);
      }
    }
  });
});
