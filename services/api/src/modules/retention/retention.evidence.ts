/**
 * R1-10 evidence document retention (docs/redesign/19 section 2): "Until the decision plus 2 years. Delete the file,
 * keep checksum and metadata." Applies to claim evidence and change-request evidence attachments.
 *
 * Rule: an asset is eligible when it is ACTIVE (never LEGAL_HOLD / DELETED / PURGED), every attachment row that
 * points at it belongs to a decided request (claim: APPROVED, REJECTED, WITHDRAWN, REVOKED, SUPERSEDED; change
 * request: APPROVED, REJECTED, WITHDRAWN) decided more than 2 years before the run, no claim dispute is open or
 * resolved inside the last 2 years, and it is not used by chat or community media. Decision time is reviewed_at,
 * falling back to updated_at (withdrawals carry no reviewer). `$1` is the run time (timestamptz).
 *
 * Only the bytes go: the asset is marked DELETED and queued in media_deletion_queue (existing worker; a trigger
 * queues derivatives). The media_assets row (sha256_checksum, size, mime, name), the attachment rows (sha256_hash,
 * type) and the request itself stay. persons, edges and audit are never touched.
 */
import type { PoolClient } from 'pg';
import type { DatabaseService } from '../../database/database.service';

export const EVIDENCE_BATCH_SIZE = 100;
export const EVIDENCE_MAX_BATCHES = 5;
export const EVIDENCE_KEYS = ['evidence_assets_expired'] as const;
export type EvidenceKey = (typeof EVIDENCE_KEYS)[number];

const CLAIM_CLOSED = `('APPROVED','REJECTED','WITHDRAWN','REVOKED','SUPERSEDED')`;
const CHANGE_CLOSED = `('APPROVED','REJECTED','WITHDRAWN')`;

const EVIDENCE_ROWS = `
  SELECT e.media_asset_id AS asset_id,
    (c.status IN ${CLAIM_CLOSED} AND COALESCE(c.reviewed_at, c.updated_at) < $1::timestamptz - interval '2 years'
     AND NOT EXISTS (SELECT 1 FROM claim_disputes d WHERE d.claim_id = c.id
       AND (d.status NOT IN ('RESOLVED','DISMISSED') OR COALESCE(d.resolved_at, d.updated_at) >= $1::timestamptz - interval '2 years'))) AS ok
  FROM claim_evidence_attachments e JOIN profile_claims c ON c.id = e.claim_id
  UNION ALL
  SELECT e.media_asset_id,
    (r.status IN ${CHANGE_CLOSED} AND COALESCE(r.reviewed_at, r.updated_at) < $1::timestamptz - interval '2 years')
  FROM change_request_evidence_attachments e JOIN genealogy_change_requests r ON r.id = e.change_request_id`;

/** FROM/WHERE for eligible evidence assets (alias a). Prefix with the WITH clause. */
export const EVIDENCE_WITH = `WITH ev AS (${EVIDENCE_ROWS})`;
export const EVIDENCE_ELIGIBLE = `FROM media_assets a WHERE a.retention_status = 'ACTIVE' AND a.bucket <> 'private-derivatives'
  AND EXISTS (SELECT 1 FROM ev WHERE ev.asset_id = a.id)
  AND NOT EXISTS (SELECT 1 FROM ev WHERE ev.asset_id = a.id AND NOT ev.ok)
  AND NOT EXISTS (SELECT 1 FROM chat_message_attachments l WHERE l.asset_id = a.id)
  AND NOT EXISTS (SELECT 1 FROM community_post_media m WHERE m.asset_id = a.id)`;

export const EVIDENCE_COUNT_SQL = `${EVIDENCE_WITH} SELECT count(*)::text AS n ${EVIDENCE_ELIGIBLE}`;
const PICK_SQL = `${EVIDENCE_WITH} SELECT a.id, a.storage_path ${EVIDENCE_ELIGIBLE} ORDER BY a.id LIMIT $2 FOR UPDATE OF a SKIP LOCKED`;

export async function countEvidence(db: DatabaseService, now: Date): Promise<Record<EvidenceKey, number>> {
  const r = await db.query<{ n: string }>(EVIDENCE_COUNT_SQL, [now.toISOString()]);
  return { evidence_assets_expired: Number(r.rows[0]?.n ?? 0) };
}

async function queueBatch(client: PoolClient, now: Date): Promise<number> {
  const rows = (await client.query<{ id: string; storage_path: string | null }>(PICK_SQL, [now.toISOString(), EVIDENCE_BATCH_SIZE])).rows;
  if (!rows.length) return 0;
  const ids = rows.map((r) => r.id);
  // Keep the checksum on the retained metadata row when only the attachment carried it.
  await client.query(
    `UPDATE media_assets a SET sha256_checksum = x.h FROM (
       SELECT media_asset_id, max(sha256_hash) AS h FROM (
         SELECT media_asset_id, sha256_hash FROM claim_evidence_attachments
         UNION ALL SELECT media_asset_id, sha256_hash FROM change_request_evidence_attachments) u
       WHERE sha256_hash IS NOT NULL GROUP BY media_asset_id) x
     WHERE a.id = x.media_asset_id AND a.id = ANY($1::uuid[]) AND a.sha256_checksum IS NULL`, [ids]);
  await client.query(`UPDATE media_assets SET retention_status = 'DELETED' WHERE id = ANY($1::uuid[])`, [ids]);
  for (const a of rows) {
    if (!a.storage_path) continue;
    await client.query(
      `INSERT INTO media_deletion_queue(asset_id, storage_path, status) SELECT $1, $2, 'PENDING'
       WHERE NOT EXISTS (SELECT 1 FROM media_deletion_queue WHERE asset_id = $1 AND status = 'PENDING')`, [a.id, a.storage_path]);
  }
  return rows.length;
}

export async function purgeEvidence(db: DatabaseService, now: Date): Promise<Record<EvidenceKey, number>> {
  let total = 0;
  for (let batch = 0; batch < EVIDENCE_MAX_BATCHES; batch++) {
    const n = await db.transaction((client) => queueBatch(client, now));
    total += n;
    if (n < EVIDENCE_BATCH_SIZE) break;
  }
  return { evidence_assets_expired: total };
}
