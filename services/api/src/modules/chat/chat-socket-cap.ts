/**
 * Maximum chat websocket connections per API process (doc 01 §7 targets 1,000 concurrent).
 * CHAT_SOCKET_MAX_CONNECTIONS (100-20000) overrides the default of 500, so a larger server can
 * raise it without a code change. Above the cap, upgrades get 503 and clients retry.
 */
export const DEFAULT_CHAT_SOCKET_CAP = 500;

export function chatSocketCap(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.CHAT_SOCKET_MAX_CONNECTIONS);
  return Number.isInteger(value) && value >= 100 && value <= 20000 ? value : DEFAULT_CHAT_SOCKET_CAP;
}
