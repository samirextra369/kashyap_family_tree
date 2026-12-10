import { EventAudienceScope, EventType } from './enums.js';

export enum AnalyticsEventName {
  OTP_REQUESTED = 'otp_requested',
  OTP_VERIFIED = 'otp_verified',
  PROFILE_SAVED = 'profile_saved',
  LINK_PATH_STARTED = 'link_path_started',
  LINK_COMPLETED = 'link_completed',
  CALENDAR_OPENED = 'calendar_opened',
  EVENT_PUBLISHED = 'event_published',
  PUSH_RECEIVED = 'push_received',
  PUSH_OPENED = 'push_opened',
  RSVP_SUBMITTED = 'rsvp_submitted',
  CHAT_FROM_EVENT = 'chat_from_event',
  ERROR_SHOWN = 'error_shown',
}

export type AnalyticsOtpChannel = 'sms' | 'email';
export type AnalyticsDobCalendar = 'BS' | 'AD';
export type AnalyticsLinkPath = 'invitation' | 'find_my_family' | 'review';
export type AnalyticsCalendarEntry = 'home_header' | 'deep_link' | 'tab';
export type AnalyticsAudiencePreset =
  | EventAudienceScope
  | 'GENEALOGY_BRANCH'
  | 'GENEALOGY_GENERATION'
  | 'GENEALOGY_DESCENDANTS'
  | 'GENEALOGY_DEFAULT'
  | 'GENEALOGY_BOTH_FAMILIES';
export type AnalyticsRecipientBucket = '0' | '1-10' | '11-50' | '51+';
export type AnalyticsPushKind = 'event' | 'reminder' | 'chat' | 'workflow' | 'broadcast' | 'other';
export type AnalyticsPushLagBucket = '< 1 min' | '1-5 min' | '> 5 min';
export type AnalyticsRsvpResponse = 'GOING' | 'MAYBE' | 'DECLINED';
export type AnalyticsRsvpVia = 'self' | 'proxy';
export type AnalyticsRsvpFirstOrChange = 'first' | 'change';
export type AnalyticsChatEventAction = 'message_organizer' | 'card_shared' | 'group_created';
export type AnalyticsScreen =
  | 'auth'
  | 'profile'
  | 'linking'
  | 'calendar'
  | 'chat'
  | 'notifications'
  | 'genealogy'
  | 'community'
  | 'admin'
  | 'other';

export interface AnalyticsEventPropertiesMap {
  [AnalyticsEventName.OTP_REQUESTED]: { channel: AnalyticsOtpChannel };
  [AnalyticsEventName.OTP_VERIFIED]: { channel: AnalyticsOtpChannel; attempt_no: number };
  [AnalyticsEventName.PROFILE_SAVED]: { dob_calendar: AnalyticsDobCalendar; has_parent_hint: boolean };
  [AnalyticsEventName.LINK_PATH_STARTED]: { path: AnalyticsLinkPath };
  [AnalyticsEventName.LINK_COMPLETED]: { path: AnalyticsLinkPath; days_since_profile: number };
  [AnalyticsEventName.CALENDAR_OPENED]: { entry: AnalyticsCalendarEntry };
  [AnalyticsEventName.EVENT_PUBLISHED]: {
    type: EventType;
    audience_preset: AnalyticsAudiencePreset;
    recipient_bucket: AnalyticsRecipientBucket;
  };
  [AnalyticsEventName.PUSH_RECEIVED]: { kind: AnalyticsPushKind; lag_bucket: AnalyticsPushLagBucket };
  [AnalyticsEventName.PUSH_OPENED]: { kind: AnalyticsPushKind };
  [AnalyticsEventName.RSVP_SUBMITTED]: {
    response: AnalyticsRsvpResponse;
    via: AnalyticsRsvpVia;
    first_or_change: AnalyticsRsvpFirstOrChange;
  };
  [AnalyticsEventName.CHAT_FROM_EVENT]: { action: AnalyticsChatEventAction };
  [AnalyticsEventName.ERROR_SHOWN]: { screen: AnalyticsScreen; code: string };
}

export interface AnalyticsDailyCountDto {
  day: string;
  eventName: AnalyticsEventName;
  count: number;
}

export interface AnalyticsDailySummaryDto {
  timezone: 'Asia/Kathmandu';
  from: string;
  to: string;
  items: AnalyticsDailyCountDto[];
}
