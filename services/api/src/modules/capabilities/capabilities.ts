/**
 * Server-driven feature capabilities (ADR-0010). The server flag is the single
 * authority; client build defines only permit a feature, they never enable it.
 */
export interface Capabilities {
  communityReels: boolean;
  chatCalls: boolean;
}

export const communityReelsEnabled = (env: NodeJS.ProcessEnv = process.env) => env.COMMUNITY_REELS_ENABLED === 'true';
export const chatCallsEnabled = (env: NodeJS.ProcessEnv = process.env) => env.CHAT_CALLS_ENABLED === 'true';

export function capabilities(env: NodeJS.ProcessEnv = process.env): Capabilities {
  return { communityReels: communityReelsEnabled(env), chatCalls: chatCallsEnabled(env) };
}
