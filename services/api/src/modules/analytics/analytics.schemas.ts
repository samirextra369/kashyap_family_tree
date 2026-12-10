import { HttpException, HttpStatus } from '@nestjs/common';
import { createHmac } from 'crypto';
import { z } from 'zod';
import {
  AnalyticsAudiencePreset,
  AnalyticsEventName,
  AnalyticsEventPropertiesMap,
  AnalyticsPushKind,
  AnalyticsPushLagBucket,
  AnalyticsScreen,
  ErrorCode,
  EventAudienceScope,
  EventType,
} from '@kashyap/contracts';

const ERROR_CODE_REGEX = /^[A-Z0-9_]{2,64}$/;

const OTP_CHANNELS = ['sms', 'email'] as const;
const DOB_CALENDARS = ['BS', 'AD'] as const;
const LINK_PATHS = ['invitation', 'find_my_family', 'review'] as const;
const CALENDAR_ENTRIES = ['home_header', 'deep_link', 'tab'] as const;
const AUDIENCE_PRESETS = [
  EventAudienceScope.PUBLIC,
  EventAudienceScope.COMMUNITY,
  EventAudienceScope.BRANCH,
  EventAudienceScope.FAMILY,
  EventAudienceScope.IMMEDIATE_FAMILY,
  EventAudienceScope.INVITED_ONLY,
  EventAudienceScope.PRIVATE,
  'GENEALOGY_BRANCH',
  'GENEALOGY_GENERATION',
  'GENEALOGY_DESCENDANTS',
  'GENEALOGY_DEFAULT',
  'GENEALOGY_BOTH_FAMILIES',
] as const;
const RECIPIENT_BUCKETS = ['0', '1-10', '11-50', '51+'] as const;
const EVENT_TYPES = Object.values(EventType) as [EventType, ...EventType[]];
const PUSH_KINDS = ['event', 'reminder', 'chat', 'workflow', 'broadcast', 'other'] as const;
const LAG_BUCKETS = ['< 1 min', '1-5 min', '> 5 min'] as const;
const RSVP_RESPONSES = ['GOING', 'MAYBE', 'DECLINED'] as const;
const RSVP_VIA = ['self', 'proxy'] as const;
const RSVP_FIRST_OR_CHANGE = ['first', 'change'] as const;
const CHAT_EVENT_ACTIONS = ['message_organizer', 'card_shared', 'group_created'] as const;
const SCREENS = [
  'auth',
  'profile',
  'linking',
  'calendar',
  'chat',
  'notifications',
  'genealogy',
  'community',
  'admin',
  'other',
] as const;

const EVENT_PROPERTY_SCHEMAS: Record<AnalyticsEventName, z.ZodType<unknown>> = {
  [AnalyticsEventName.OTP_REQUESTED]: z.object({
    channel: z.enum(OTP_CHANNELS),
  }).strict(),
  [AnalyticsEventName.OTP_VERIFIED]: z.object({
    channel: z.enum(OTP_CHANNELS),
    attempt_no: z.number().int().min(1).max(100),
  }).strict(),
  [AnalyticsEventName.PROFILE_SAVED]: z.object({
    dob_calendar: z.enum(DOB_CALENDARS),
    has_parent_hint: z.boolean(),
  }).strict(),
  [AnalyticsEventName.LINK_PATH_STARTED]: z.object({
    path: z.enum(LINK_PATHS),
  }).strict(),
  [AnalyticsEventName.LINK_COMPLETED]: z.object({
    path: z.enum(LINK_PATHS),
    days_since_profile: z.number().int().min(0).max(36500),
  }).strict(),
  [AnalyticsEventName.CALENDAR_OPENED]: z.object({
    entry: z.enum(CALENDAR_ENTRIES),
  }).strict(),
  [AnalyticsEventName.EVENT_PUBLISHED]: z.object({
    type: z.enum(EVENT_TYPES),
    audience_preset: z.enum(AUDIENCE_PRESETS),
    recipient_bucket: z.enum(RECIPIENT_BUCKETS),
  }).strict(),
  [AnalyticsEventName.PUSH_RECEIVED]: z.object({
    kind: z.enum(PUSH_KINDS),
    lag_bucket: z.enum(LAG_BUCKETS),
  }).strict(),
  [AnalyticsEventName.PUSH_OPENED]: z.object({
    kind: z.enum(PUSH_KINDS),
  }).strict(),
  [AnalyticsEventName.RSVP_SUBMITTED]: z.object({
    response: z.enum(RSVP_RESPONSES),
    via: z.enum(RSVP_VIA),
    first_or_change: z.enum(RSVP_FIRST_OR_CHANGE),
  }).strict(),
  [AnalyticsEventName.CHAT_FROM_EVENT]: z.object({
    action: z.enum(CHAT_EVENT_ACTIONS),
  }).strict(),
  [AnalyticsEventName.ERROR_SHOWN]: z.object({
    screen: z.enum(SCREENS),
    code: z.string().regex(ERROR_CODE_REGEX),
  }).strict(),
};

export function computeAnalyticsActorKey(accountId: string, hashKey: string): string {
  if (!hashKey || hashKey.length < 32) {
    throw new Error('ANALYTICS_HASH_KEY_INVALID');
  }
  return createHmac('sha256', hashKey).update(accountId).digest('hex');
}

export function validateAnalyticsEvent<K extends AnalyticsEventName>(
  eventName: K,
  properties: unknown,
): AnalyticsEventPropertiesMap[K] {
  const schema = EVENT_PROPERTY_SCHEMAS[eventName];
  if (!schema) {
    throw new Error('ANALYTICS_EVENT_UNSUPPORTED');
  }
  return schema.parse(properties) as AnalyticsEventPropertiesMap[K];
}

export function recipientBucket(count: number): (typeof RECIPIENT_BUCKETS)[number] {
  if (count <= 0) return '0';
  if (count <= 10) return '1-10';
  if (count <= 50) return '11-50';
  return '51+';
}

export function lagBucket(referenceAt: Date | string, receivedAt: Date | string): AnalyticsPushLagBucket {
  const refMs = new Date(referenceAt).getTime();
  const recMs = new Date(receivedAt).getTime();
  const deltaMs = Number.isFinite(refMs) && Number.isFinite(recMs) ? Math.max(0, recMs - refMs) : 0;
  if (deltaMs < 60_000) return '< 1 min';
  if (deltaMs <= 300_000) return '1-5 min';
  return '> 5 min';
}

export function classifyPushKind(action: string | null | undefined): AnalyticsPushKind {
  if (!action) return 'other';
  if (action === 'CALENDAR_EVENT_REMINDER_DUE' || action === 'CALENDAR_EVENT_DAY_REMINDER') return 'reminder';
  if (action.startsWith('CALENDAR_EVENT_')) return 'event';
  if (action.startsWith('CHAT_')) return 'chat';
  if (action === 'NOTIFICATION_BROADCAST_CREATED') return 'broadcast';
  if (
    action.startsWith('CLAIM_') ||
    action.startsWith('CHANGE_REQUEST_') ||
    action.startsWith('LINK_REQUEST_') ||
    action === 'COMMUNITY_POST_MODERATED' ||
    action.includes('DISPUTE')
  ) {
    return 'workflow';
  }
  return 'other';
}

export function mapPathToScreen(url: string | undefined): AnalyticsScreen {
  if (!url) return 'other';
  const pathOnly = url.split('?')[0].replace(/^\/+/, '');
  const firstSegment = pathOnly.split('/')[0]?.toLowerCase() ?? '';
  switch (firstSegment) {
    case 'auth':
      return 'auth';
    case 'me':
    case 'profile':
      return 'profile';
    case 'claims':
    case 'person-invitations':
    case 'member-disputes':
      return 'linking';
    case 'calendar':
      return 'calendar';
    case 'chat':
      return 'chat';
    case 'notifications':
      return 'notifications';
    case 'genealogy':
    case 'change-requests':
      return 'genealogy';
    case 'community':
      return 'community';
    case 'admin':
    case 'analytics':
    case 'audit':
      return 'admin';
    default:
      return 'other';
  }
}

export function extractErrorCode(exception: unknown): string {
  if (exception instanceof HttpException) {
    const response = exception.getResponse();
    if (response && typeof response === 'object') {
      const record = response as { errorCode?: unknown; code?: unknown };
      if (typeof record.errorCode === 'string' && ERROR_CODE_REGEX.test(record.errorCode)) {
        return record.errorCode;
      }
      if (typeof record.code === 'string' && ERROR_CODE_REGEX.test(record.code)) {
        return record.code;
      }
    }
    const status = exception.getStatus();
    if (status === HttpStatus.UNAUTHORIZED) return ErrorCode.UNAUTHORIZED;
    if (status === HttpStatus.FORBIDDEN) return ErrorCode.FORBIDDEN;
    if (status === HttpStatus.TOO_MANY_REQUESTS) return ErrorCode.RATE_LIMIT_EXCEEDED;
    if (status === HttpStatus.SERVICE_UNAVAILABLE) return ErrorCode.SERVICE_UNAVAILABLE;
    if (status >= 500) return ErrorCode.INTERNAL_SERVER_ERROR;
    return `HTTP_${status}`;
  }
  return ErrorCode.INTERNAL_SERVER_ERROR;
}

export function daysSince(anchor: Date | string | null | undefined, now: Date = new Date()): number {
  if (!anchor) return 0;
  const ts = new Date(anchor).getTime();
  if (!Number.isFinite(ts)) return 0;
  return Math.max(0, Math.floor((now.getTime() - ts) / 86_400_000));
}

export type { AnalyticsAudiencePreset };
