/**
 * Server-driven feature capabilities (ADR-0010). The server flag is the single
 * authority; client build defines only permit a feature, they never enable it.
 */
import { createHash } from 'crypto';
import { chatInlineAttachmentsEnabled } from '../../platform/config/chat-attachments';
import { communityReactionConfig, CommunityReactionType } from '../../platform/config/community-reactions';
import { BS_CALENDAR_DATASET_VERSION } from '@kashyap/localization';

export interface Capabilities {
  communityReels: boolean;
  chatCalls: boolean;
  /** MSG-03: chat attachments go through signed upload intents (ADR-0011). */
  chatAttachmentUploads: boolean;
  /** MSG-03: the legacy inline base64 attachment path is still accepted (older app builds). */
  chatInlineAttachments: boolean;
  bsConversionApproved: boolean;
  /** COM-03 / D-09: which reaction the like toggle stores, and whether every viewer may see counts. */
  communityReactionType: CommunityReactionType;
  communityReactionCountsPublic: boolean;
  minAppVersion: string;
  calendarDatasetVersion: string;
}

export const communityReelsEnabled = (env: NodeJS.ProcessEnv = process.env) => env.COMMUNITY_REELS_ENABLED === 'true';
export const chatCallsEnabled = (env: NodeJS.ProcessEnv = process.env) => env.CHAT_CALLS_ENABLED === 'true';

/** Stored rollout for a cohort-eligible capability, already joined with this user's membership. */
export interface RolloutForUser { mode: 'GLOBAL' | 'COHORTS'; member: boolean }

/**
 * R1-4: the server flag is the master switch and always wins. A COHORTS rollout can only narrow a flag that is
 * on to the named cohorts; it can never turn on a capability whose flag is off. No rollout row means GLOBAL.
 */
export function cohortAllows(rollout: RolloutForUser | undefined): boolean {
  return !rollout || rollout.mode === 'GLOBAL' || rollout.member;
}

export function capabilities(
  env: NodeJS.ProcessEnv = process.env,
  minAppVersion = '0.0.0',
  bsConversionApproved = false,
  reelsCohortAllows = true,
): Capabilities {
  return {
    communityReels: communityReelsEnabled(env) && reelsCohortAllows,
    chatCalls: chatCallsEnabled(env),
    chatAttachmentUploads: true,
    chatInlineAttachments: chatInlineAttachmentsEnabled(env),
    bsConversionApproved,
    communityReactionType: communityReactionConfig(env).type,
    communityReactionCountsPublic: communityReactionConfig(env).countsPublic,
    minAppVersion,
    calendarDatasetVersion: BS_CALENDAR_DATASET_VERSION,
  };
}

/** Strong ETag for the exact capabilities payload (cache revalidation per ADR-0010). */
export function capabilitiesEtag(payload: Capabilities): string {
  return `"${createHash('sha256').update(JSON.stringify(payload)).digest('hex')}"`;
}

/** True when an If-None-Match header names this ETag (or "*"). */
export function ifNoneMatchSatisfied(header: string | string[] | undefined, etag: string): boolean {
  if (!header) return false;
  const value = Array.isArray(header) ? header.join(',') : header;
  return value.split(',').map(candidate => candidate.trim()).some(candidate =>
    candidate === '*' || candidate === etag || candidate === `W/${etag}`);
}
