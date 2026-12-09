export interface AvailableChatEventCard {
  eventId: string;
  available: true;
  title: string;
  startsAt: string | null;
  solarDate: string | null;
  isAllDay: boolean;
  tithiYearBs: number | null;
  tithiMonthBs: number | null;
  tithiPaksha: string | null;
  tithiNumber: number | null;
  location: string | null;
  myRsvp: string | null;
  eventType: string;
  lifecycleState: string;
}

export interface UnavailableChatEventCard {
  eventId: string;
  available: false;
}

export type ChatEventCard = AvailableChatEventCard | UnavailableChatEventCard;

export interface ChatMessageAttachment {
  id: string;
  mimeType: string;
  byteSize: number;
  fileName: string;
}

export interface ChatMessageRecord {
  id: string;
  conversationId: string;
  senderUserId: string;
  sequence: number;
  content: string;
  isDeleted: boolean;
  createdAt: Date | string;
  attachment: ChatMessageAttachment | null;
  readByUserIds: string[];
  deliveredToUserIds: string[];
  eventCard?: ChatEventCard;
}

export interface VisibleEventCardRow {
  id: string;
  title: string;
  eventType: string;
  lifecycleState: string;
  startsAt: Date | string | null;
  solarDate: string | null;
  tithiYearBs: number | null;
  tithiMonthBs: number | null;
  tithiPaksha: string | null;
  tithiNumber: number | null;
  location: string | null;
  myRsvp: string | null;
}

/**
 * Renders a permission-checked event card for a single viewer (EVT-10, AC-EVT-10-1).
 * Never falls back to cached or sender-supplied fields when the viewer cannot see the event.
 */
export function renderEventCard(
  eventId: string,
  event: VisibleEventCardRow | null | undefined,
): ChatEventCard {
  if (!event) {
    return { eventId, available: false };
  }
  const startsAt =
    event.startsAt instanceof Date
      ? event.startsAt.toISOString()
      : event.startsAt
        ? new Date(event.startsAt).toISOString()
        : null;
  return {
    eventId: event.id,
    available: true,
    title: event.title,
    startsAt,
    solarDate: event.solarDate ?? null,
    isAllDay: startsAt === null,
    tithiYearBs: event.tithiYearBs ?? null,
    tithiMonthBs: event.tithiMonthBs ?? null,
    tithiPaksha: event.tithiPaksha ?? null,
    tithiNumber: event.tithiNumber ?? null,
    location: event.location ?? null,
    myRsvp: event.myRsvp ?? null,
    eventType: event.eventType,
    lifecycleState: event.lifecycleState,
  };
}
