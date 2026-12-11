import { canSeeReactionCount, communityReactionConfig, storedReactionType } from '../src/platform/config/community-reactions';
import { loadAppConfig } from '../src/platform/config/app-config';
import { capabilities } from '../src/modules/capabilities/capabilities';

describe('COM-03 reaction config and count rule', () => {
  it('defaults to like with author-only counts', () => {
    expect(communityReactionConfig({})).toEqual({ type: 'like', countsPublic: false });
    expect(communityReactionConfig({ COMMUNITY_REACTION_TYPE: '' }).type).toBe('like');
  });
  it('parses namaste and the public-counts flag', () => {
    expect(communityReactionConfig({ COMMUNITY_REACTION_TYPE: 'namaste', COMMUNITY_REACTION_COUNTS_PUBLIC: 'true' }))
      .toEqual({ type: 'namaste', countsPublic: true });
    expect(storedReactionType('namaste')).toBe('NAMASTE');
    expect(storedReactionType('like')).toBe('LIKE');
  });
  it('rejects unknown types and non-boolean flags at boot without echoing values', () => {
    expect(() => loadAppConfig({ COMMUNITY_REACTION_TYPE: 'heart' } as NodeJS.ProcessEnv)).toThrow(/COMMUNITY_REACTION_TYPE must be one of like, namaste/);
    expect(() => loadAppConfig({ COMMUNITY_REACTION_COUNTS_PUBLIC: 'yes' } as NodeJS.ProcessEnv)).toThrow(/COMMUNITY_REACTION_COUNTS_PUBLIC must be true or false/);
    expect(loadAppConfig({} as NodeJS.ProcessEnv).communityReactions).toEqual({ type: 'like', countsPublic: false });
  });
  it('shows counts to author and moderators, or to everyone when public', () => {
    const none = { isAuthor: false, isModerator: false };
    expect(canSeeReactionCount(none, false)).toBe(false);
    expect(canSeeReactionCount({ ...none, isAuthor: true }, false)).toBe(true);
    expect(canSeeReactionCount({ ...none, isModerator: true }, false)).toBe(true);
    expect(canSeeReactionCount(none, true)).toBe(true);
  });
  it('reports the type and counts flag in capabilities', () => {
    expect(capabilities({ COMMUNITY_REACTION_TYPE: 'namaste' })).toMatchObject({ communityReactionType: 'namaste', communityReactionCountsPublic: false });
  });
});
