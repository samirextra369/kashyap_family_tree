import {
  CalendarEventRosterDto,
  CalendarEventRosterGroupDto,
  CalendarEventRosterPersonDto,
  CalendarRosterResponseStatus,
} from '@kashyap/contracts';

export interface CalendarRosterRow {
  invitationId?: string;
  personId: string | null;
  userId: string | null;
  displayName: string | null;
  response: string | null;
  hasApp: boolean;
  proxyBy: string | null;
  proxyByName: string | null;
  respondedAt: Date | string | null;
}

const GROUP_DEFINITIONS: ReadonlyArray<{
  status: CalendarRosterResponseStatus;
  key: CalendarEventRosterGroupDto['key'];
  label: CalendarEventRosterGroupDto['label'];
}> = [
  { status: 'GOING', key: 'going', label: 'Going' },
  { status: 'MAYBE', key: 'maybe', label: 'Maybe' },
  { status: 'DECLINED', key: 'declined', label: 'Not going' },
  { status: 'INVITED', key: 'awaiting', label: 'Awaiting' },
];

/** Normalizes a Person display name, falling back to neutral 'Member' when unavailable. */
export function normalizeRosterDisplayName(name?: string | null): string {
  if (typeof name !== 'string') return 'Member';
  const trimmed = name.trim();
  return trimmed.length > 0 ? trimmed : 'Member';
}

/** Maps raw invitation RSVP statuses into the four canonical roster groups. */
export function normalizeRosterResponse(status?: string | null): CalendarRosterResponseStatus {
  switch (status) {
    case 'GOING':
    case 'ATTENDING':
      return 'GOING';
    case 'MAYBE':
      return 'MAYBE';
    case 'DECLINED':
    case 'NOT_ATTENDING':
      return 'DECLINED';
    default:
      return 'INVITED';
  }
}

/** Formats proxy attribution label when an answer was submitted on behalf of an invitee. */
export function formatAnsweredByLabel(
  proxyBy: string | null,
  proxyByName?: string | null,
): string | null {
  if (!proxyBy) return null;
  return `answered by ${normalizeRosterDisplayName(proxyByName)}`;
}

function parseRespondedAt(value: Date | string | null): string | null {
  if (!value) return null;
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

/** Groups individual RSVP rows into Going, Maybe, Not going, and Awaiting with counts. */
export function buildCalendarEventRoster(
  eventId: string,
  rows: ReadonlyArray<CalendarRosterRow>,
): CalendarEventRosterDto {
  const grouped: Record<
    CalendarRosterResponseStatus,
    Array<{ entry: CalendarEventRosterPersonDto; sortId: string }>
  > = {
    GOING: [],
    MAYBE: [],
    DECLINED: [],
    INVITED: [],
  };

  for (const row of rows) {
    const response = normalizeRosterResponse(row.response);
    const hasApp = Boolean(row.hasApp);
    const proxyBy = row.proxyBy ?? null;
    const proxyByName = proxyBy ? normalizeRosterDisplayName(row.proxyByName) : null;
    const entry: CalendarEventRosterPersonDto = {
      personId: row.personId ?? null,
      userId: hasApp ? (row.userId ?? null) : null,
      displayName: normalizeRosterDisplayName(row.displayName),
      response,
      hasApp,
      marker: hasApp ? null : 'no app',
      proxyBy,
      proxyByName,
      answeredByLabel: formatAnsweredByLabel(proxyBy, proxyByName),
      respondedAt: parseRespondedAt(row.respondedAt),
    };
    const sortId = `${entry.personId ?? ''}:${entry.userId ?? ''}:${row.invitationId ?? ''}`;
    grouped[response].push({ entry, sortId });
  }

  const groups: CalendarEventRosterGroupDto[] = GROUP_DEFINITIONS.map((def) => {
    const people = grouped[def.status]
      .sort((a, b) => {
        const byName = a.entry.displayName.localeCompare(b.entry.displayName, 'en', {
          sensitivity: 'base',
        });
        return byName !== 0 ? byName : a.sortId.localeCompare(b.sortId);
      })
      .map((item) => item.entry);
    return {
      status: def.status,
      key: def.key,
      label: def.label,
      count: people.length,
      people,
    };
  });

  const going = groups[0].count;
  const maybe = groups[1].count;
  const declined = groups[2].count;
  const awaiting = groups[3].count;

  return {
    eventId,
    counts: {
      going,
      maybe,
      declined,
      notGoing: declined,
      awaiting,
      total: going + maybe + declined + awaiting,
    },
    groups,
    people: groups.flatMap((group) => group.people),
  };
}
