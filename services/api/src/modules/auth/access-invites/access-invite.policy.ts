import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { createHmac } from 'crypto';
import { Role } from '@kashyap/contracts';
import { normalizeNepaliPhone } from '../../../common/utils/phone.util';
import { AuthenticatedUser } from '../decorators/current-user.decorator';
import { normalizeEmail } from '../email/email-auth.service';
import { globalAdmin } from '../membership.policy';

export type AccessInviteChannel = 'email' | 'sms';
export type AccessInviteStatus = 'issued' | 'used' | 'revoked' | 'expired';

export const ACCESS_INVITE_MONTHLY_QUOTA = 10;
export const ACCESS_INVITE_TTL_DAYS = 30;
export const ACCESS_INVITE_HASH_KEY_MIN_LENGTH = 32;

const NPT_OFFSET_MS = (5 * 60 + 45) * 60_000;

/** Normalizes an invite destination according to channel, rejecting invalid inputs. */
export function normalizeInviteDestination(
  channel: unknown,
  value: unknown,
): { channel: AccessInviteChannel; normalized: string } {
  if (channel !== 'email' && channel !== 'sms') {
    throw new BadRequestException('Invite channel must be email or sms');
  }
  if (typeof value !== 'string') {
    throw new BadRequestException('Enter a valid invite destination');
  }
  const normalized = channel === 'email' ? normalizeEmail(value) : normalizeNepaliPhone(value);
  return { channel, normalized };
}

/** Domain-separated HMAC-SHA256 digest of a normalized invite destination. */
export function destinationDigest(channel: AccessInviteChannel, normalized: string, hashKey: string): string {
  const key = (hashKey || '').trim();
  if (key.length < ACCESS_INVITE_HASH_KEY_MIN_LENGTH) {
    throw new ServiceUnavailableException('Access invites are unavailable');
  }
  return createHmac('sha256', key).update(`access-invite:${channel}:${normalized}`).digest('hex');
}

/** Non-reversible masked destination hint for the issuer's list view. */
export function maskDestination(channel: AccessInviteChannel, normalized: string): string {
  if (channel === 'email') {
    const at = normalized.indexOf('@');
    const local = normalized.slice(0, at);
    const domain = normalized.slice(at + 1);
    return `${local[0] ?? '*'}***@${domain}`;
  }
  return `${normalized.slice(0, 6)}****${normalized.slice(-2)}`;
}

/** Calendar month bounds in Asia/Kathmandu (UTC+05:45, fixed offset with no DST). */
export function nptMonthWindow(now: Date = new Date()): { start: Date; nextStart: Date } {
  const nptNow = new Date(now.getTime() + NPT_OFFSET_MS);
  const year = nptNow.getUTCFullYear();
  const month = nptNow.getUTCMonth();
  return {
    start: new Date(Date.UTC(year, month, 1, 0, 0, 0, 0) - NPT_OFFSET_MS),
    nextStart: new Date(Date.UTC(year, month + 1, 1, 0, 0, 0, 0) - NPT_OFFSET_MS),
  };
}

/** True for SUPER_ADMIN, CENTRAL_ADMIN and BRANCH_ADMIN who are exempt from the monthly quota. */
export function isInviteAdmin(actor: AuthenticatedUser): boolean {
  return globalAdmin(actor) || actor.roles.includes(Role.BRANCH_ADMIN);
}

/** Monthly invite cap for the actor, or null when uncapped (admins). */
export function issuerCap(actor: AuthenticatedUser): number | null {
  return isInviteAdmin(actor) ? null : ACCESS_INVITE_MONTHLY_QUOTA;
}

/** Derives effective invite status when an unconsumed invite has passed its expiry. */
export function effectiveInviteStatus(
  status: AccessInviteStatus,
  expiresAt: Date | string,
  now: Date = new Date(),
): AccessInviteStatus {
  if (status === 'issued' && new Date(expiresAt).getTime() <= now.getTime()) {
    return 'expired';
  }
  return status;
}
