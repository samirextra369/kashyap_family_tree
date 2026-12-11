/**
 * R1-11 MSG-08 (docs/redesign/19 section 2, "Chat messages and attachments"): a conversation is hard-deleted, including
 * media, once
 *  - a direct conversation has been deleted by every participant (a participant whose account is deleted counts as
 *    deleted, but at least one member must have deleted it themselves), or
 *  - a group was closed more than 90 days ago.
 * A conversation with an OPEN report, a report resolved in the last 2 years, or a LEGAL_HOLD attachment is held and
 * counted, never deleted. Bytes are never deleted inline: assets go through the existing media_deletion_queue.
 * Logs and run history carry counts only. `$1` is the run time (timestamptz).
 */
import type { DatabaseService } from '../../database/database.service';
import { GAP_BATCH_SIZE, GAP_MAX_BATCHES, queueAssets } from './retention.gaps';

export const CHAT_DELETION_KEYS = ['chat_conversations_deleted', 'chat_conversations_held'] as const;
export type ChatDeletionKey = (typeof CHAT_DELETION_KEYS)[number];

const DUE = `(
  (c.conversation_type = 'DIRECT'
    AND EXISTS (SELECT 1 FROM chat_participants p WHERE p.conversation_id = c.id AND p.conversation_deleted_at IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM chat_participants p JOIN user_accounts u ON u.id = p.user_id
                    WHERE p.conversation_id = c.id AND p.conversation_deleted_at IS NULL AND u.deleted_at IS NULL))
  OR (c.is_group AND c.closed_at IS NOT NULL AND c.closed_at < $1::timestamptz - interval '90 days')
)`;

const HELD = `(
  EXISTS (SELECT 1 FROM chat_message_reports r JOIN chat_messages m ON m.id = r.message_id WHERE m.conversation_id = c.id
          AND (r.status = 'OPEN' OR COALESCE(r.resolved_at, r.created_at) >= $1::timestamptz - interval '2 years'))
  OR EXISTS (SELECT 1 FROM chat_messages m JOIN chat_message_attachments l ON l.message_id = m.id JOIN media_assets a ON a.id = l.asset_id
             WHERE m.conversation_id = c.id AND a.retention_status = 'LEGAL_HOLD')
)`;

export const CHAT_ELIGIBLE = `FROM chat_conversations c WHERE ${DUE} AND NOT ${HELD}`;
export const CHAT_HELD = `FROM chat_conversations c WHERE ${DUE} AND ${HELD}`;

export async function countChatDeletion(db: DatabaseService, now: Date): Promise<Record<ChatDeletionKey, number>> {
  const n = async (from: string) => Number((await db.query<{ n: string }>(`SELECT count(*)::text AS n ${from}`, [now.toISOString()])).rows[0]?.n ?? 0);
  return { chat_conversations_deleted: await n(CHAT_ELIGIBLE), chat_conversations_held: await n(CHAT_HELD) };
}

export async function purgeChatDeletion(db: DatabaseService, now: Date): Promise<Record<ChatDeletionKey, number>> {
  const t = now.toISOString();
  const held = (await countChatDeletion(db, now)).chat_conversations_held;
  let total = 0;
  for (let batch = 0; batch < GAP_MAX_BATCHES; batch++) {
    const ids = (await db.query<{ id: string }>(`SELECT c.id ${CHAT_ELIGIBLE} ORDER BY c.id LIMIT $2`, [t, GAP_BATCH_SIZE])).rows.map((r) => r.id);
    let done = 0;
    for (const id of ids) {
      done += await db.transaction(async (client) => {
        // Re-check under the row lock: a new message, report or hold makes the conversation ineligible.
        const locked = await client.query(`SELECT c.id ${CHAT_ELIGIBLE} AND c.id = $2 FOR UPDATE OF c SKIP LOCKED`, [t, id]);
        if (!locked.rows.length) return 0;
        const p = [id];
        const assetIds = (await client.query<{ a: string }>(
          `SELECT l.asset_id AS a FROM chat_message_attachments l JOIN chat_messages m ON m.id = l.message_id WHERE m.conversation_id = $1
           UNION SELECT asset_id FROM chat_attachment_uploads WHERE conversation_id = $1 AND asset_id IS NOT NULL`, p)).rows.map((r) => r.a);
        await client.query('DELETE FROM chat_message_reports WHERE message_id IN (SELECT id FROM chat_messages WHERE conversation_id = $1)', p);
        await client.query('DELETE FROM chat_message_attachments WHERE message_id IN (SELECT id FROM chat_messages WHERE conversation_id = $1)', p);
        await client.query('DELETE FROM chat_attachment_uploads WHERE conversation_id = $1', p);
        await queueAssets(client, assetIds);
        await client.query('DELETE FROM chat_messages WHERE conversation_id = $1', p);
        await client.query('DELETE FROM chat_call_participants WHERE call_id IN (SELECT id FROM chat_calls WHERE conversation_id = $1)', p);
        await client.query('DELETE FROM chat_calls WHERE conversation_id = $1', p);
        await client.query('DELETE FROM chat_conversations WHERE id = $1', p); // participants cascade
        return 1;
      });
    }
    total += done;
    if (ids.length < GAP_BATCH_SIZE) break;
  }
  return { chat_conversations_deleted: total, chat_conversations_held: held };
}
