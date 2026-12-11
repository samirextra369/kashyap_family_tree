/** MSG-03: the legacy inline base64 attachment path stays on for older app builds until switched off. */
export function chatInlineAttachmentsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CHAT_INLINE_ATTACHMENTS_ENABLED !== 'false';
}
