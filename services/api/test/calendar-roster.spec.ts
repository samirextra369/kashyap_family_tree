import {
  buildCalendarEventRoster,
  formatAnsweredByLabel,
  normalizeRosterDisplayName,
  normalizeRosterResponse,
} from '../src/modules/calendar/calendar-roster';
import { CalendarService } from '../src/modules/calendar/calendar.service';
import type { DatabaseService } from '../src/database/database.service';
import type { CalendarDeliveryService } from '../src/modules/calendar/calendar-delivery.service';
import type { CalendarAudienceService } from '../src/modules/calendar/calendar-audience.service';
import type { ApplicationSettingsService } from '../src/modules/application-settings/application-settings.service';
import type { AuthenticatedUser } from '../src/modules/auth/decorators/current-user.decorator';

describe('Calendar RSVP roster pure logic (EVT-07, AC-EVT-07-3, AC-EVT-12-1)', () => {
  it('falls back to neutral Member when display name is null, undefined, or whitespace', () => {
    expect(normalizeRosterDisplayName(null)).toBe('Member');
    expect(normalizeRosterDisplayName(undefined)).toBe('Member');
    expect(normalizeRosterDisplayName('   ')).toBe('Member');
    expect(normalizeRosterDisplayName('  Fictional Hari  ')).toBe('Fictional Hari');
  });

  it('normalizes legacy and canonical RSVP statuses into the four roster groups', () => {
    expect(normalizeRosterResponse('GOING')).toBe('GOING');
    expect(normalizeRosterResponse('ATTENDING')).toBe('GOING');
    expect(normalizeRosterResponse('MAYBE')).toBe('MAYBE');
    expect(normalizeRosterResponse('DECLINED')).toBe('DECLINED');
    expect(normalizeRosterResponse('NOT_ATTENDING')).toBe('DECLINED');
    expect(normalizeRosterResponse('INVITED')).toBe('INVITED');
    expect(normalizeRosterResponse(null)).toBe('INVITED');
  });

  it('formats proxy attribution only when proxyBy is present and uses Member fallback', () => {
    expect(formatAnsweredByLabel(null, 'Fictional Hari')).toBeNull();
    expect(formatAnsweredByLabel('user-1', 'Fictional Hari')).toBe('answered by Fictional Hari');
    expect(formatAnsweredByLabel('user-1', null)).toBe('answered by Member');
  });

  it('AC-EVT-07-3: groups invitees into Going, Maybe, Not going, Awaiting with counts, no-app markers, and deterministic sorting', () => {
    const roster = buildCalendarEventRoster('event-1', [
      {
        invitationId: 'inv-1',
        personId: 'p-1',
        userId: 'u-1',
        displayName: 'Zara Fictional',
        response: 'GOING',
        hasApp: true,
        proxyBy: null,
        proxyByName: null,
        respondedAt: '2026-12-09T01:00:00Z',
      },
      {
        invitationId: 'inv-2',
        personId: 'p-2',
        userId: null,
        displayName: 'Anil Fictional',
        response: 'GOING',
        hasApp: false,
        proxyBy: 'u-1',
        proxyByName: 'Zara Fictional',
        respondedAt: '2026-12-09T02:00:00Z',
      },
      {
        invitationId: 'inv-3',
        personId: 'p-3',
        userId: 'u-3',
        displayName: 'Maya Fictional',
        response: 'MAYBE',
        hasApp: true,
        proxyBy: null,
        proxyByName: null,
        respondedAt: null,
      },
      {
        invitationId: 'inv-4',
        personId: 'p-4',
        userId: 'u-4',
        displayName: 'Bikash Fictional',
        response: 'DECLINED',
        hasApp: true,
        proxyBy: null,
        proxyByName: null,
        respondedAt: 'not-a-date',
      },
      {
        invitationId: 'inv-5',
        personId: 'p-5',
        userId: 'stale-user-id',
        displayName: null,
        response: 'INVITED',
        hasApp: false,
        proxyBy: null,
        proxyByName: null,
        respondedAt: null,
      },
    ]);

    expect(roster.counts).toEqual({
      going: 2,
      maybe: 1,
      declined: 1,
      notGoing: 1,
      awaiting: 1,
      total: 5,
    });

    expect(roster.groups.map((g) => ({ status: g.status, key: g.key, label: g.label, count: g.count }))).toEqual([
      { status: 'GOING', key: 'going', label: 'Going', count: 2 },
      { status: 'MAYBE', key: 'maybe', label: 'Maybe', count: 1 },
      { status: 'DECLINED', key: 'declined', label: 'Not going', count: 1 },
      { status: 'INVITED', key: 'awaiting', label: 'Awaiting', count: 1 },
    ]);

    expect(roster.groups[0].people).toEqual([
      {
        personId: 'p-2',
        userId: null,
        displayName: 'Anil Fictional',
        response: 'GOING',
        hasApp: false,
        marker: 'no app',
        proxyBy: 'u-1',
        proxyByName: 'Zara Fictional',
        answeredByLabel: 'answered by Zara Fictional',
        respondedAt: '2026-12-09T02:00:00.000Z',
      },
      {
        personId: 'p-1',
        userId: 'u-1',
        displayName: 'Zara Fictional',
        response: 'GOING',
        hasApp: true,
        marker: null,
        proxyBy: null,
        proxyByName: null,
        answeredByLabel: null,
        respondedAt: '2026-12-09T01:00:00.000Z',
      },
    ]);

    expect(roster.groups[2].people[0].respondedAt).toBeNull();
    expect(roster.groups[3].people[0]).toEqual({
      personId: 'p-5',
      userId: null,
      displayName: 'Member',
      response: 'INVITED',
      hasApp: false,
      marker: 'no app',
      proxyBy: null,
      proxyByName: null,
      answeredByLabel: null,
      respondedAt: null,
    });
    expect(roster.people).toHaveLength(5);
  });

  it('validates event UUID before touching the database', async () => {
    const transaction = jest.fn();
    const service = new CalendarService(
      { transaction } as unknown as DatabaseService,
      {} as CalendarDeliveryService,
      {} as CalendarAudienceService,
      {} as ApplicationSettingsService,
    );
    const actor = { id: '00000000-0000-4000-8000-000000000001', roles: [] } as unknown as AuthenticatedUser;
    await expect(service.getEventRoster('invalid-id', actor)).rejects.toThrow('Invalid event');
    expect(transaction).not.toHaveBeenCalled();
  });
});
