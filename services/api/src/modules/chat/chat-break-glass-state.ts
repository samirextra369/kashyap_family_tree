import { ForbiddenException } from '@nestjs/common';

/**
 * MSG-08 break-glass: pure state rules. No database, no content.
 * requested -> approved | denied | expired ; approved -> closed | expired.
 */
export type BreakGlassStatus = 'requested' | 'approved' | 'denied' | 'expired' | 'closed';
export const BREAK_GLASS_REASON_CODES = ['REPORTED_ABUSE', 'LEGAL_REQUEST', 'SAFETY_EMERGENCY'] as const;
export type BreakGlassReasonCode = (typeof BREAK_GLASS_REASON_CODES)[number];

export const BREAK_GLASS_ACCESS_HOURS = 24;
/** A request nobody decides within this many days lapses. */
export const BREAK_GLASS_PENDING_DAYS = 7;
export const BREAK_GLASS_MAX_MESSAGES = 200;
/** Messages each side of a reported message when the scope is "around the report". */
export const BREAK_GLASS_REPORT_RADIUS = 100;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export interface BreakGlassStateInput {
  status: BreakGlassStatus; createdAt: Date; expiresAt: Date | null;
}

export function accessExpiry(approvedAt: Date): Date {
  return new Date(approvedAt.getTime() + BREAK_GLASS_ACCESS_HOURS * HOUR);
}

/** The status as of `now`, applying lapsing of pending requests and approved windows. */
export function effectiveStatus(r: BreakGlassStateInput, now: Date): BreakGlassStatus {
  if (r.status === 'requested' && now.getTime() >= r.createdAt.getTime() + BREAK_GLASS_PENDING_DAYS * DAY) return 'expired';
  if (r.status === 'approved' && r.expiresAt && now.getTime() >= r.expiresAt.getTime()) return 'expired';
  return r.status;
}

export type BreakGlassAction = 'approve' | 'deny' | 'close' | 'read';

/** Whether `action` is allowed from the (effective) status. */
export function canTransition(status: BreakGlassStatus, action: BreakGlassAction): boolean {
  if (action === 'approve' || action === 'deny') return status === 'requested';
  return status === 'approved'; // close and read
}

/** Second person: the approver or denier must differ from the requester. */
export function assertDifferentPerson(requesterId: string, deciderId: string): void {
  if (requesterId === deciderId) {
    throw new ForbiddenException({ code: 'SECOND_APPROVER_REQUIRED', message: 'A different admin must decide this request' });
  }
}

/** Only the requester or the approver may read, and only a Super/Central Admin. */
export function mayRead(userId: string, r: { requestedBy: string; approvedBy: string | null }): boolean {
  return userId === r.requestedBy || (r.approvedBy !== null && userId === r.approvedBy);
}

export function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return BREAK_GLASS_MAX_MESSAGES;
  return Math.min(BREAK_GLASS_MAX_MESSAGES, Math.max(1, Math.floor(limit)));
}

/** The reason text is shown to Super Admins and to the requester; never to other Central Admins. */
export function mayViewReason(userId: string, isSuperAdmin: boolean, requestedBy: string): boolean {
  return isSuperAdmin || userId === requestedBy;
}
