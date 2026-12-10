// ============================================================================
// Calendar & Event Contracts
// ============================================================================

import { EventAudienceScope } from './enums.js';

export type GenealogyAudienceSelection =
  | { type: 'BRANCH'; branchId: string }
  | { type: 'GENERATION'; branchId: string; generation: number }
  | { type: 'DESCENDANTS'; ancestorPersonId: string }
  | {
      type: 'DEFAULT';
      includePersonIds?: string[];
      excludePersonIds?: string[];
      includeUserIds?: string[];
      excludeUserIds?: string[];
    }
  | {
      type: 'BOTH_FAMILIES';
      partnerAPersonId?: string;
      partnerBPersonId?: string;
      includePersonIds?: string[];
      excludePersonIds?: string[];
      includeUserIds?: string[];
      excludeUserIds?: string[];
    };

export interface CalendarAudienceRecipientDto {
  userId: string;
  personId: string | null;
  name: string;
}

export interface CalendarAudienceGroupDto {
  key: 'partner_a' | 'partner_b' | 'custom_include';
  label: string;
  recipientCount: number;
  recipients: CalendarAudienceRecipientDto[];
  unclaimedPersonCount: number;
  unclaimedPersonIds: string[];
  relativesWithoutAppLabel: string | null;
}

export interface CalendarAudiencePreviewDto {
  previewId: string;
  expiresAt: string | Date;
  selection: GenealogyAudienceSelection;
  recipientCount: number;
  recipients: CalendarAudienceRecipientDto[];
  unclaimedPersonCount: number;
  unclaimedPersonIds: string[];
  relativesWithoutAppLabel: string | null;
  groups?: CalendarAudienceGroupDto[];
}

export interface CreateCalendarEventDto {
  /** Optional UUID retry identity, scoped to the authenticated account and create operation. */
  creationKey?: string;
  audienceSelection?: GenealogyAudienceSelection;
  audiencePreviewId?: string;
  startsAt?: string | null;
  reminderOffsets?: number[];
  version?: number;
  title: string;
  description?: string;
  eventType: string;
  audienceScope: EventAudienceScope;
  branchId?: string;
  location?: string;
  isAllDay?: boolean;
  solarDate?: string;
  tithiYearBs?: number;
  tithiMonthBs?: number;
  tithiPaksha?: string;
  tithiNumber?: number;
  startTime?: string;
  endTime?: string;
  invitedUserIds?: string[];
}

/** Full original payload verifies its fingerprint; key-only recovery exposes only an owned result ID. */
export type ResolveCalendarCreationDto = Partial<CreateCalendarEventDto> & {creationKey:string};
export type CalendarCreationResolutionDto = {outcome:'CREATED';eventId:string}|{outcome:'ABANDONED'};

/** CAL-07: start time in the viewer's device zone. Present only for timed events when a viewer zone is supplied and differs from Nepal. */
export interface DeviceLocalStartDto {
  timeZone: string;
  date: string;
  time: string;
  utcOffsetMinutes: number;
  /** e.g. "10:00 NPT · 05:15 London" */
  label: string;
}

export interface CalendarEventDetailDto {
  deviceLocal?: DeviceLocalStartDto;
  recurrenceRuleId?: string | null;
  recurrenceYear?: number | null;
  audienceSelection?: GenealogyAudienceSelection;
  invitedUserIds?: string[];
  startsAt?: string | null;
  reminderOffsets?: number[];
  version?: number;
  lifecycleState?: 'ACTIVE' | 'CANCELLED';
  canManage?: boolean;
  canMessageOrganizer?: boolean;
  id: string;
  createdByUserId: string;
  title: string;
  description?: string;
  eventType: string;
  audienceScope: EventAudienceScope;
  branchId?: string | null;
  location?: string | null;
  isAllDay: boolean;
  solarDate?: string | null;
  tithiYearBs?: number | null;
  tithiMonthBs?: number | null;
  tithiPaksha?: string | null;
  tithiNumber?: number | null;
  startTime?: string | null;
  endTime?: string | null;
  rsvpCounts?: { going: number; maybe: number; declined: number; awaiting?: number };
  myRsvp?: string;
  rsvpProxies?: CalendarRsvpProxyDto[];
  createdAt: string;
  updatedAt: string;
}

/** EVT-12: an answer recorded for an invited Person by someone else. */
export interface CalendarRsvpProxyDto {
  personId: string | null;
  userId?: string | null;
  response: string;
  proxyBy: string;
  proxyByName?: string | null;
}

export interface CalendarEventRsvpDto {
  response: 'GOING' | 'MAYBE' | 'DECLINED';
  note?: string;
  /** EVT-12: answer for this invited Person instead of the caller. */
  onBehalfOfPersonId?: string;
}

export type CalendarRosterResponseStatus = 'GOING' | 'MAYBE' | 'DECLINED' | 'INVITED';

/** EVT-07 / AC-EVT-07-3: individual invitee row in the organizer-only roster. */
export interface CalendarEventRosterPersonDto {
  personId: string | null;
  userId: string | null;
  displayName: string;
  response: CalendarRosterResponseStatus;
  hasApp: boolean;
  marker: 'no app' | null;
  proxyBy: string | null;
  proxyByName: string | null;
  answeredByLabel: string | null;
  respondedAt: string | null;
}

export interface CalendarEventRosterGroupDto {
  status: CalendarRosterResponseStatus;
  key: 'going' | 'maybe' | 'declined' | 'awaiting';
  label: 'Going' | 'Maybe' | 'Not going' | 'Awaiting';
  count: number;
  people: CalendarEventRosterPersonDto[];
}

export interface CalendarEventRosterCountsDto {
  going: number;
  maybe: number;
  declined: number;
  notGoing: number;
  awaiting: number;
  total: number;
}

export interface CalendarEventRosterDto {
  eventId: string;
  counts: CalendarEventRosterCountsDto;
  groups: CalendarEventRosterGroupDto[];
  people: CalendarEventRosterPersonDto[];
}
