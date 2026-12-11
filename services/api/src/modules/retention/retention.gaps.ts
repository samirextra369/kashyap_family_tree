/**
 * R1-9 retention gaps (docs/redesign/19 section 2): removed community posts, abandoned chat upload intents and
 * stale quarantined chat assets. These need more than a single-table delete (dependent rows, media queued for
 * byte deletion), so they live beside the declarative categories. `$1` is the run time (timestamptz).
 *
 * Bytes are never deleted inline: assets are marked retention_status='DELETED' and queued in media_deletion_queue
 * (the existing worker removes the bytes; a DB trigger queues derivatives). persons, edges and audit are never touched.
 */
import type { PoolClient } from 'pg';
import type { DatabaseService } from '../../database/database.service';

export const GAP_BATCH_SIZE = 100;
export const GAP_MAX_BATCHES = 5;

export const GAP_KEYS = [
  'removed_community_posts',
  'removed_community_posts_held',
  'chat_upload_intents_expired',
  'chat_uploaded_never_attached',
  'chat_assets_quarantined_stale',
] as const;
export type GapKey = (typeof GAP_KEYS)[number];

/** Case rows that keep a removed post: any OPEN case, or evidence younger than 2 years (doc 19: reports and actions 2 years). */
const caseHold = `(
  EXISTS (SELECT 1 FROM community_reports x WHERE x.post_id = p.id AND (x.status = 'OPEN' OR COALESCE(x.resolved_at, x.created_at) >= $1::timestamptz - interval '2 years'))
  OR EXISTS (SELECT 1 FROM community_post_appeals x WHERE x.post_id = p.id AND (x.status = 'OPEN' OR COALESCE(x.resolved_at, x.created_at) >= $1::timestamptz - interval '2 years'))
  OR EXISTS (SELECT 1 FROM community_escalations x WHERE x.post_id = p.id AND (x.status = 'OPEN' OR COALESCE(x.resolved_at, x.created_at) >= $1::timestamptz - interval '2 years'))
  OR EXISTS (SELECT 1 FROM community_moderation_decisions x WHERE x.post_id = p.id AND x.created_at >= $1::timestamptz - interval '2 years')
  OR EXISTS (SELECT 1 FROM community_comment_reports x JOIN community_comments c ON c.id = x.comment_id WHERE c.post_id = p.id
             AND (x.status = 'OPEN' OR COALESCE(x.resolved_at, x.created_at) >= $1::timestamptz - interval '2 years'))
  OR EXISTS (SELECT 1 FROM media_assets a WHERE a.retention_status = 'LEGAL_HOLD' AND a.id IN (${postAssetIds('p.id')}))
)`;

function postAssetIds(postId: string): string {
  return `SELECT m.asset_id FROM community_post_media m WHERE m.post_id = ${postId}
    UNION SELECT m.reel_output_asset_id FROM community_post_media m WHERE m.post_id = ${postId} AND m.reel_output_asset_id IS NOT NULL
    UNION SELECT j.source_asset_id FROM community_reel_jobs j WHERE j.post_id = ${postId}
    UNION SELECT j.output_asset_id FROM community_reel_jobs j WHERE j.post_id = ${postId} AND j.output_asset_id IS NOT NULL
    UNION SELECT unnest(pp.media_asset_ids) FROM community_posts pp WHERE pp.id = ${postId} AND pp.media_asset_ids IS NOT NULL`;
}

const removedBase = `p.deleted_at IS NOT NULL AND p.deleted_at < $1::timestamptz - interval '180 days'`;
export const REMOVED_POST_ELIGIBLE = `FROM community_posts p WHERE ${removedBase} AND NOT ${caseHold}`;
export const REMOVED_POST_HELD = `FROM community_posts p WHERE ${removedBase} AND ${caseHold}`;

const EXPIRED_INTENT = `(state IN ('PENDING','RECEIVING','REJECTED') AND asset_id IS NULL AND expires_at < $1::timestamptz - interval '24 hours')`;
/** Clean uploads never attached. Quarantined / scanner-failed assets wait for the 30-day rule instead. */
const UNATTACHED_UPLOAD = `(u.state = 'UPLOADED' AND u.created_at < $1::timestamptz - interval '24 hours' AND a.quarantine_status = 'CLEAN')`;
const STALE_ASSET = `a.bucket = 'private-chat' AND a.quarantine_status IN ('QUARANTINED','SCANNER_FAILED') AND a.retention_status = 'ACTIVE'
  AND a.created_at < $1::timestamptz - interval '30 days'
  AND NOT EXISTS (SELECT 1 FROM chat_message_attachments l WHERE l.asset_id = a.id)
  AND NOT EXISTS (SELECT 1 FROM chat_attachment_uploads u WHERE u.asset_id = a.id AND u.state = 'ATTACHED')`;
const UNATTACHED_ASSET = `a.retention_status = 'ACTIVE' AND NOT EXISTS (SELECT 1 FROM chat_message_attachments l WHERE l.asset_id = a.id)`;

export const GAP_COUNT_SQL: Record<GapKey, string> = {
  removed_community_posts: `SELECT count(*)::text AS n ${REMOVED_POST_ELIGIBLE}`,
  removed_community_posts_held: `SELECT count(*)::text AS n ${REMOVED_POST_HELD}`,
  chat_upload_intents_expired: `SELECT count(*)::text AS n FROM chat_attachment_uploads WHERE ${EXPIRED_INTENT}`,
  chat_uploaded_never_attached: `SELECT count(*)::text AS n FROM chat_attachment_uploads u JOIN media_assets a ON a.id = u.asset_id
    WHERE ${UNATTACHED_UPLOAD} AND ${UNATTACHED_ASSET}`,
  chat_assets_quarantined_stale: `SELECT count(*)::text AS n FROM media_assets a WHERE ${STALE_ASSET}`,
};

export async function countGaps(db: DatabaseService, now: Date): Promise<Record<GapKey, number>> {
  const out = {} as Record<GapKey, number>;
  for (const key of GAP_KEYS) {
    const r = await db.query<{ n: string }>(GAP_COUNT_SQL[key], [now.toISOString()]);
    out[key] = Number(r.rows[0]?.n ?? 0);
  }
  return out;
}

/** Marks assets DELETED and queues their bytes (once). A trigger queues derivatives. Returns assets queued. */
export async function queueAssets(client: PoolClient, assetIds: string[]): Promise<number> {
  if (!assetIds.length) return 0;
  const marked = await client.query<{ id: string; storage_path: string | null }>(
    `UPDATE media_assets SET retention_status = 'DELETED'
     WHERE id = ANY($1::uuid[]) AND retention_status NOT IN ('DELETED','PURGED','LEGAL_HOLD') RETURNING id, storage_path`, [assetIds]);
  for (const a of marked.rows) {
    if (!a.storage_path) continue;
    await client.query(
      `INSERT INTO media_deletion_queue(asset_id, storage_path, status) SELECT $1, $2, 'PENDING'
       WHERE NOT EXISTS (SELECT 1 FROM media_deletion_queue WHERE asset_id = $1 AND status = 'PENDING')`, [a.id, a.storage_path]);
  }
  return marked.rows.length;
}

async function purgeRemovedPosts(db: DatabaseService, now: Date): Promise<number> {
  const t = now.toISOString();
  let total = 0;
  for (let batch = 0; batch < GAP_MAX_BATCHES; batch++) {
    const ids = (await db.query<{ id: string }>(`SELECT p.id ${REMOVED_POST_ELIGIBLE} ORDER BY p.id LIMIT $2`, [t, GAP_BATCH_SIZE])).rows.map((r) => r.id);
    let done = 0;
    for (const id of ids) {
      done += await db.transaction(async (client) => {
        // Re-check eligibility under the row lock; a concurrent appeal or report makes the post held.
        const locked = await client.query(`SELECT p.id ${REMOVED_POST_ELIGIBLE} AND p.id = $2 FOR UPDATE OF p SKIP LOCKED`, [t, id]);
        if (!locked.rows.length) return 0;
        const assetIds = (await client.query<{ a: string }>(`SELECT x AS a FROM (${postAssetIds('$1::uuid')}) AS t(x)`, [id])).rows.map((r) => r.a);
        await queueAssets(client, assetIds);
        const p = [id];
        await client.query('DELETE FROM community_comment_reports WHERE comment_id IN (SELECT id FROM community_comments WHERE post_id = $1)', p);
        await client.query('DELETE FROM community_comments WHERE post_id = $1', p);
        await client.query('DELETE FROM community_reactions WHERE post_id = $1', p);
        await client.query('DELETE FROM community_revision_media WHERE post_id = $1', p);
        await client.query('DELETE FROM community_post_media WHERE post_id = $1', p);
        await client.query('DELETE FROM community_reel_jobs WHERE post_id = $1', p);
        await client.query('DELETE FROM community_post_revisions WHERE post_id = $1', p);
        await client.query('DELETE FROM community_post_appeals WHERE post_id = $1', p);
        await client.query('DELETE FROM community_escalations WHERE post_id = $1', p);
        await client.query('DELETE FROM community_reports WHERE post_id = $1', p);
        await client.query('DELETE FROM community_moderation_decisions WHERE post_id = $1', p);
        await client.query('DELETE FROM community_posts WHERE id = $1', p);
        return 1;
      });
    }
    total += done;
    if (ids.length < GAP_BATCH_SIZE) break;
  }
  return total;
}

async function purgeExpiredIntents(db: DatabaseService, now: Date): Promise<number> {
  let total = 0;
  for (let batch = 0; batch < GAP_MAX_BATCHES; batch++) {
    const r = await db.query(
      `DELETE FROM chat_attachment_uploads WHERE id IN (
         SELECT id FROM chat_attachment_uploads WHERE ${EXPIRED_INTENT} ORDER BY id LIMIT $2 FOR UPDATE SKIP LOCKED)`, [now.toISOString(), GAP_BATCH_SIZE]);
    const n = r.rowCount ?? 0;
    total += n;
    if (n < GAP_BATCH_SIZE) break;
  }
  return total;
}

async function purgeUnattached(db: DatabaseService, now: Date): Promise<number> {
  let total = 0;
  for (let batch = 0; batch < GAP_MAX_BATCHES; batch++) {
    const n = await db.transaction(async (client) => {
      const rows = (await client.query<{ intent_id: string; asset_id: string }>(
        `SELECT u.id AS intent_id, a.id AS asset_id FROM chat_attachment_uploads u JOIN media_assets a ON a.id = u.asset_id
         WHERE ${UNATTACHED_UPLOAD} AND ${UNATTACHED_ASSET} ORDER BY u.id LIMIT $2 FOR UPDATE OF u, a SKIP LOCKED`, [now.toISOString(), GAP_BATCH_SIZE])).rows;
      if (!rows.length) return 0;
      await client.query('DELETE FROM chat_attachment_uploads WHERE id = ANY($1::uuid[])', [rows.map((r) => r.intent_id)]);
      await queueAssets(client, rows.map((r) => r.asset_id));
      return rows.length;
    });
    total += n;
    if (n < GAP_BATCH_SIZE) break;
  }
  return total;
}

async function purgeStaleAssets(db: DatabaseService, now: Date): Promise<number> {
  let total = 0;
  for (let batch = 0; batch < GAP_MAX_BATCHES; batch++) {
    const n = await db.transaction(async (client) => {
      const ids = (await client.query<{ id: string }>(
        `SELECT a.id FROM media_assets a WHERE ${STALE_ASSET} ORDER BY a.id LIMIT $2 FOR UPDATE OF a SKIP LOCKED`, [now.toISOString(), GAP_BATCH_SIZE])).rows.map((r) => r.id);
      if (!ids.length) return 0;
      await client.query('DELETE FROM chat_attachment_uploads WHERE asset_id = ANY($1::uuid[]) AND state <> $2', [ids, 'ATTACHED']);
      await queueAssets(client, ids);
      return ids.length;
    });
    total += n;
    if (n < GAP_BATCH_SIZE) break;
  }
  return total;
}

export async function purgeGaps(db: DatabaseService, now: Date): Promise<Record<GapKey, number>> {
  const held = Number((await db.query<{ n: string }>(GAP_COUNT_SQL.removed_community_posts_held, [now.toISOString()])).rows[0]?.n ?? 0);
  return {
    removed_community_posts: await purgeRemovedPosts(db, now),
    removed_community_posts_held: held,
    chat_upload_intents_expired: await purgeExpiredIntents(db, now),
    chat_uploaded_never_attached: await purgeUnattached(db, now),
    chat_assets_quarantined_stale: await purgeStaleAssets(db, now),
  };
}
