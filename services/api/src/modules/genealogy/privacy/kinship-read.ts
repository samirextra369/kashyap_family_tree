import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { DatabaseService } from '../../../database/database.service';

/** Upper bound on persons returned by one walk (nearest first). The depth bound is the setting's own maximum (12). */
export const KINSHIP_NODE_CAP = 5000;

/**
 * Kinship distance over VERIFIED parent and spouse links (PRF-04, I-12). Today every read is live.
 * A cache may be added behind this port later, but only with the I-12 version check.
 * An unlinked viewer (no verified Person) is at distance infinity: absent from the map, null from distance().
 */
export abstract class KinshipReadPort {
  /** Persons within `maxDistance` of the viewer, nearest first. Includes the viewer at 0. One walk per call. */
  abstract distancesFrom(viewerPersonId: string | undefined, maxDistance: number, client?: PoolClient): Promise<ReadonlyMap<string, number>>;
  /** Distance viewer to target, or null when unlinked, unreachable or beyond `maxDistance`. */
  abstract distance(viewerPersonId: string | undefined, targetPersonId: string, maxDistance: number, client?: PoolClient): Promise<number | null>;
}

const EDGE_PREDICATE_SQL = `
  edges(a, b) AS (
    SELECT parent_id, child_id FROM parent_links WHERE confidence = 'VERIFIED' AND parent_type IN ('BIOLOGICAL','ADOPTIVE')
    UNION ALL SELECT child_id, parent_id FROM parent_links WHERE confidence = 'VERIFIED' AND parent_type IN ('BIOLOGICAL','ADOPTIVE')
    UNION ALL SELECT person_id, spouse_id FROM spouse_links WHERE confidence = 'VERIFIED' AND (status IS NULL OR status <> 'CANCELLED')
    UNION ALL SELECT spouse_id, person_id FROM spouse_links WHERE confidence = 'VERIFIED' AND (status IS NULL OR status <> 'CANCELLED')
  )`;

/** The same verified edge definition with the step kind from a to b (KIN-04). Keep in step with EDGE_PREDICATE_SQL. */
export const TYPED_EDGE_PREDICATE_SQL = `
  edges(a, b, kind) AS (
    SELECT parent_id, child_id, 'child' FROM parent_links WHERE confidence = 'VERIFIED' AND parent_type IN ('BIOLOGICAL','ADOPTIVE')
    UNION ALL SELECT child_id, parent_id, 'parent' FROM parent_links WHERE confidence = 'VERIFIED' AND parent_type IN ('BIOLOGICAL','ADOPTIVE')
    UNION ALL SELECT person_id, spouse_id, 'spouse' FROM spouse_links WHERE confidence = 'VERIFIED' AND (status IS NULL OR status <> 'CANCELLED')
    UNION ALL SELECT spouse_id, person_id, 'spouse' FROM spouse_links WHERE confidence = 'VERIFIED' AND (status IS NULL OR status <> 'CANCELLED')
  )`;

/** Live implementation: one cycle-safe recursive CTE over non-archived Persons, bounded by depth and node cap. */
@Injectable()
export class LiveKinshipReadService extends KinshipReadPort {
  constructor(private readonly db: DatabaseService) { super(); }

  async distancesFrom(viewerPersonId: string | undefined, maxDistance: number, client?: PoolClient): Promise<ReadonlyMap<string, number>> {
    if (!viewerPersonId || !Number.isInteger(maxDistance) || maxDistance < 0) return new Map();
    const res = await this.db.query<{ id: string; depth: number }>(
      `WITH RECURSIVE ${EDGE_PREDICATE_SQL},
       walk(id, depth) AS (
         SELECT p.id, 0 FROM persons p WHERE p.id = $1 AND p.is_archived = FALSE
         UNION
         SELECT e.b, w.depth + 1 FROM walk w
           JOIN edges e ON e.a = w.id
           JOIN persons p ON p.id = e.b AND p.is_archived = FALSE
          WHERE w.depth < $2
       )
       SELECT id, MIN(depth)::int AS depth FROM walk GROUP BY id ORDER BY MIN(depth), id LIMIT $3`,
      [viewerPersonId, maxDistance, KINSHIP_NODE_CAP],
      client,
    );
    return new Map(res.rows.map((r) => [r.id, r.depth]));
  }

  async distance(viewerPersonId: string | undefined, targetPersonId: string, maxDistance: number, client?: PoolClient): Promise<number | null> {
    return (await this.distancesFrom(viewerPersonId, maxDistance, client)).get(targetPersonId) ?? null;
  }
}
