/**
 * COM-03 / D-09 (pending owner sign-off): community reaction settings.
 * Defaults keep today's behaviour: a "like" toggle whose counts every viewer sees in post lists.
 */
export const COMMUNITY_REACTION_TYPES = ['like', 'namaste'] as const;
export type CommunityReactionType = (typeof COMMUNITY_REACTION_TYPES)[number];

export interface CommunityReactionConfig { type: CommunityReactionType; countsPublic: boolean }

export function communityReactionConfig(env: NodeJS.ProcessEnv = process.env): CommunityReactionConfig {
  const raw = (env.COMMUNITY_REACTION_TYPE ?? '').trim();
  const type = (COMMUNITY_REACTION_TYPES as readonly string[]).includes(raw) ? (raw as CommunityReactionType) : 'like';
  return { type, countsPublic: env.COMMUNITY_REACTION_COUNTS_PUBLIC === 'true' };
}

/** Value stored in community_reactions.reaction_type. */
export function storedReactionType(type: CommunityReactionType): 'LIKE' | 'NAMASTE' {
  return type === 'namaste' ? 'NAMASTE' : 'LIKE';
}

/** Reaction counts are visible to the post author and moderators, or to everyone when the flag is on. */
export function canSeeReactionCount(viewer: { isAuthor: boolean; isModerator: boolean }, countsPublic: boolean): boolean {
  return countsPublic || viewer.isAuthor || viewer.isModerator;
}
