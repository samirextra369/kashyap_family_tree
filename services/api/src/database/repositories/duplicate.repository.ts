import { Injectable, Logger } from '@nestjs/common';
import { DatabaseService } from '../database.service';
import {
  DuplicateCandidateStatus,
  DuplicateCandidateQueryDto,
  DuplicateDetectionSignals,
} from '@kashyap/contracts';
import { PoolClient } from 'pg';
import { nameKeys } from '@kashyap/localization';
import { MATCHING_THRESHOLDS, scoreMatch, type MatchCandidate, type MatchQuery } from '../../common/matching/name-matcher';
import { appendPersonVisibilityConditions, type PersonVisibilityViewer } from './person-visibility';

/** Optional inputs for Matching v1; see findPotentialDuplicateMatches. */
export interface DuplicateMatchContext {
  /** Other names of the query Person (any script); the best pairing is scored. */
  names?: string[];
  gender?: string | null;
  birthYearAd?: number | null;
  parentPersonIds?: string[];
  fatherNameHint?: string | null;
  motherNameHint?: string | null;
  intent?: 'self_registration' | 'proposal';
  /** Apply profile-visibility rules for this viewer before scoring. Omit for system paths. */
  viewer?: PersonVisibilityViewer;
  /** When true, score `sameBranch` using `branchId` without restricting SQL candidates to that branch. */
  crossBranch?: boolean;
}

interface CandidatePersonRow {
  id: string;
  gender: string;
  living_status: string;
  branch_id: string | null;
  birth_year_bs: number | null;
  birth_year_ad: number | null;
}

interface CandidateParentRow {
  child_id: string;
  parent_id: string;
  parent_gender: string;
  names: string[];
}

export interface DuplicateCandidateRecord {
  id: string;
  person_a_id: string;
  person_b_id: string;
  confidence_score: number;
  detection_signals: DuplicateDetectionSignals;
  status: DuplicateCandidateStatus;
  review_notes?: string;
  reviewed_by?: string;
  reviewed_at?: string;
  created_at: string;
}

export interface DuplicateMergeRecord {
  id: string;
  surviving_person_id: string;
  merged_person_id: string;
  audit_snapshot: any;
  executed_by: string;
  created_at: string;
}

@Injectable()
export class DuplicateRepository {
  private readonly logger = new Logger(DuplicateRepository.name);

  constructor(private readonly db: DatabaseService) {}

  private async executeQuery<T = any>(
    sql: string,
    params?: any[],
    client?: PoolClient,
  ): Promise<{ rows: T[]; rowCount?: number }> {
    if (client) {
      const res = await client.query(sql, params);
      return { rows: res.rows as T[], rowCount: res.rowCount ?? undefined };
    }
    const res = await this.db.query<T>(sql, params);
    return { rows: res.rows, rowCount: res.rowCount ?? undefined };
  }

  async findCandidate(personAId: string, personBId: string, client?: PoolClient): Promise<DuplicateCandidateRecord | null> {
    const [pA, pB] = [personAId, personBId].sort();
    const res = await this.executeQuery<DuplicateCandidateRecord>(
      'SELECT * FROM duplicate_candidates WHERE (person_a_id = $1 AND person_b_id = $2) OR (person_a_id = $2 AND person_b_id = $1)',
      [pA, pB],
      client,
    );
    return res.rows[0] || null;
  }

  async getCandidateById(id: string, client?: PoolClient): Promise<DuplicateCandidateRecord | null> {
    const res = await this.executeQuery<DuplicateCandidateRecord>(
      'SELECT * FROM duplicate_candidates WHERE id = $1',
      [id],
      client,
    );
    return res.rows[0] || null;
  }

  async createOrUpdateCandidate(
    personAId: string,
    personBId: string,
    score: number,
    signals: DuplicateDetectionSignals,
    client?: PoolClient,
  ): Promise<DuplicateCandidateRecord> {
    const [pA, pB] = [personAId, personBId].sort();

    const res = await this.executeQuery<DuplicateCandidateRecord>(
      `INSERT INTO duplicate_candidates (person_a_id, person_b_id, confidence_score, detection_signals, status)
       VALUES ($1, $2, $3, $4, 'DETECTED')
       ON CONFLICT (person_a_id, person_b_id)
       DO UPDATE SET 
         confidence_score = EXCLUDED.confidence_score,
         detection_signals = EXCLUDED.detection_signals
       RETURNING *`,
      [pA, pB, score, JSON.stringify(signals)],
      client,
    );
    return res.rows[0];
  }

  async listCandidates(
    query: DuplicateCandidateQueryDto,
    client?: PoolClient,
  ): Promise<{ items: DuplicateCandidateRecord[]; total: number }> {
    const page = Math.max(1, query.page || 1);
    const limit = Math.min(100, Math.max(1, query.limit || 20));
    const offset = (page - 1) * limit;

    const conditions: string[] = [];
    const params: any[] = [];
    let paramIdx = 1;

    if (query.status) {
      params.push(query.status);
      conditions.push(`status = $${paramIdx++}`);
    } else {
      conditions.push(`status IN ('DETECTED', 'UNDER_REVIEW')`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const countRes = await this.executeQuery(
      `SELECT COUNT(*) as total FROM duplicate_candidates ${whereClause}`,
      params,
      client,
    );
    const total = parseInt(countRes.rows[0]?.total || '0', 10);

    const queryParams = [...params, limit, offset];
    const dataRes = await this.executeQuery<DuplicateCandidateRecord>(
      `SELECT * FROM duplicate_candidates 
       ${whereClause} 
       ORDER BY confidence_score DESC, created_at DESC 
       LIMIT $${paramIdx++} OFFSET $${paramIdx++}`,
      queryParams,
      client,
    );

    return {
      items: dataRes.rows,
      total,
    };
  }

  async updateCandidateStatus(
    id: string,
    status: DuplicateCandidateStatus,
    notes?: string,
    reviewerId?: string,
    client?: PoolClient,
  ): Promise<DuplicateCandidateRecord | null> {
    const res = await this.executeQuery<DuplicateCandidateRecord>(
      `UPDATE duplicate_candidates 
       SET status = $1, review_notes = COALESCE($2, review_notes), reviewed_by = COALESCE($3, reviewed_by), reviewed_at = CURRENT_TIMESTAMP
       WHERE id = $4 
       RETURNING *`,
      [status, notes || null, reviewerId || null, id],
      client,
    );
    return res.rows[0] || null;
  }

  async markCandidatesAsMerged(mergedPersonId: string, client: PoolClient): Promise<void> {
    await client.query(
      `UPDATE duplicate_candidates 
       SET status = 'MERGED', reviewed_at = CURRENT_TIMESTAMP 
       WHERE (person_a_id = $1 OR person_b_id = $1) AND status != 'NOT_A_DUPLICATE'`,
      [mergedPersonId],
    );
  }

  async recordMerge(
    survivingPersonId: string,
    mergedPersonId: string,
    auditSnapshot: any,
    executedBy: string,
    client: PoolClient,
  ): Promise<DuplicateMergeRecord> {
    const res = await client.query<DuplicateMergeRecord>(
      `INSERT INTO duplicate_merges (surviving_person_id, merged_person_id, audit_snapshot, executed_by)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [survivingPersonId, mergedPersonId, JSON.stringify(auditSnapshot), executedBy],
    );
    return res.rows[0];
  }

  async findMergeByMergedId(mergedId: string, client?: PoolClient): Promise<DuplicateMergeRecord | null> {
    const res = await this.executeQuery<DuplicateMergeRecord>(
      'SELECT * FROM duplicate_merges WHERE merged_person_id = $1',
      [mergedId],
      client,
    );
    return res.rows[0] || null;
  }

  async findMergeBySurvivingId(survivingId: string, client?: PoolClient): Promise<DuplicateMergeRecord[]> {
    const res = await this.executeQuery<DuplicateMergeRecord>(
      'SELECT * FROM duplicate_merges WHERE surviving_person_id = $1 ORDER BY created_at DESC',
      [survivingId],
      client,
    );
    return res.rows;
  }

  /**
   * Matching v1 (doc 15): finds candidate Persons by transliterated/phonetic name key, then scores them with
   * the pure scorer (given/family split, birth, branch, parent and sex signals). Scores are suggestions only.
   * When `context.viewer` is set, candidates (and the parents used as a signal) must pass the profile
   * visibility rules for that viewer before they are scored; without a viewer the caller is a system
   * path (verifier queue, authoritative duplicate stop) and sees every non-archived Person.
   */
  async findPotentialDuplicateMatches(
    name: string,
    branchId?: string,
    birthYearBs?: number,
    excludePersonId?: string,
    client?: PoolClient,
    context: DuplicateMatchContext = {},
  ): Promise<Array<{ person_id: string; score: number; signals: DuplicateDetectionSignals }>> {
    const queryNames = Array.from(new Set([name, ...(context.names ?? [])].map((n) => (n ?? '').trim()).filter(Boolean)));
    const keyed = queryNames.map((raw) => ({ raw, keys: nameKeys(raw) })).filter((k) => k.keys.nameKey.length > 0);
    if (keyed.length === 0) return [];

    const params: unknown[] = [keyed.map((k) => k.keys.nameKey), keyed.map((k) => k.keys.phoneticKey), keyed.map((k) => k.raw)];
    const conditions: string[] = [];
    if (context.viewer) {
      appendPersonVisibilityConditions(context.viewer, params, conditions);
    } else {
      conditions.push('p.is_archived = FALSE');
    }
    if (branchId && !context.crossBranch) {
      params.push(branchId);
      conditions.push(`p.branch_id = $${params.length}`);
    }
    if (excludePersonId) {
      params.push(excludePersonId);
      conditions.push(`p.id != $${params.length}`);
    }

    // Rows without keys yet (not backfilled, or written by a path that does not compute them) fall back to
    // trigram similarity on the source name so they are not invisible in the meantime.
    const found = await this.executeQuery<{ person_id: string }>(
      `SELECT n.person_id
         FROM person_names n
         JOIN persons p ON p.id = n.person_id
         CROSS JOIN unnest($1::text[], $2::text[], $3::text[]) AS q(nk, pk, raw)
        WHERE ${conditions.join(' AND ')}
          AND (n.name_key % q.nk OR n.phonetic_key % q.pk OR strpos(n.name_key, q.nk) > 0
               OR (n.name_key IS NULL AND n.full_name % q.raw))
        GROUP BY n.person_id
        ORDER BY MAX(GREATEST(
                   similarity(n.name_key, q.nk), similarity(n.phonetic_key, q.pk),
                   CASE WHEN n.name_key IS NULL THEN similarity(n.full_name, q.raw) ELSE 0 END)) DESC
        LIMIT 50`,
      params,
      client,
    );
    const ids = found.rows.map((r) => r.person_id);
    if (ids.length === 0) return [];

    const [personRows, nameRows, parentRows] = await Promise.all([
      this.executeQuery<CandidatePersonRow>(
        `SELECT id, gender, living_status, branch_id, birth_year_bs,
                EXTRACT(YEAR FROM birth_date_ad)::int AS birth_year_ad
           FROM persons WHERE id = ANY($1::uuid[])`,
        [ids],
        client,
      ),
      this.executeQuery<{ person_id: string; full_name: string }>(
        'SELECT person_id, full_name FROM person_names WHERE person_id = ANY($1::uuid[])',
        [ids],
        client,
      ),
      this.loadVerifiedParents(ids, context.viewer, client),
    ]);

    const namesByPerson = groupBy(nameRows.rows, (r) => r.person_id);
    const parentsByChild = groupBy(parentRows, (r) => r.child_id);
    const query: MatchQuery = {
      names: queryNames,
      birth: { bs: birthYearBs ?? null, ad: context.birthYearAd ?? null },
      branchId: branchId ?? null,
      sex: context.gender ?? null,
      parentPersonIds: context.parentPersonIds,
      fatherNameHint: context.fatherNameHint,
      motherNameHint: context.motherNameHint,
      intent: context.intent ?? 'proposal',
    };

    const matches: Array<{ person_id: string; score: number; signals: DuplicateDetectionSignals }> = [];
    for (const row of personRows.rows) {
      const candidate: MatchCandidate = {
        personId: row.id,
        names: (namesByPerson.get(row.id) ?? []).map((r) => r.full_name),
        birth: { bs: row.birth_year_bs, ad: row.birth_year_ad },
        branchId: row.branch_id,
        sex: row.gender,
        deceased: row.living_status === 'DECEASED',
        verifiedParents: (parentsByChild.get(row.id) ?? []).map((pr) => ({
          personId: pr.parent_id,
          sex: pr.parent_gender,
          names: pr.names,
        })),
      };
      const result = scoreMatch(query, candidate);
      if (result.excluded || result.score < MATCHING_THRESHOLDS.reportThreshold) continue;

      const sig = result.signals;
      const reasons: string[] = [`Name similarity: ${(sig.given * 100).toFixed(0)}%${sig.phoneticOnly ? ' (phonetic)' : ''}`];
      if (sig.birthYearDiff === 0) reasons.push('Exact birth year match');
      else if (sig.birthYearDiff !== undefined && sig.birthYearDiff <= 2) reasons.push(`Birth year within ${sig.birthYearDiff} years`);
      else if (sig.birthYearDiff !== undefined && sig.birthYearDiff > 10) reasons.push(`Birth year difference too large (${sig.birthYearDiff} years)`);
      if (sig.sameBranch) reasons.push('Same family branch');
      if (sig.parentMatches > 0) reasons.push(`Matches ${sig.parentMatches} verified parent${sig.parentMatches > 1 ? 's' : ''}`);
      if (sig.sexMismatch) reasons.push('Recorded sex differs');

      matches.push({
        person_id: row.id,
        score: result.score,
        signals: {
          nameSimilarity: sig.given,
          matchingNames: [sig.matchedName],
          birthYearDiff: sig.birthYearDiff,
          sameBranch: sig.sameBranch,
          sharedParentsCount: sig.parentMatches,
          reasons,
          givenSimilarity: sig.given,
          familySimilarity: sig.family,
          sexMismatch: sig.sexMismatch,
        },
      });
    }

    return matches.sort((a, b) => b.score - a.score);
  }

  /** VERIFIED parent edges of the candidates, with parent names. Parents hidden from the viewer are left out. */
  private async loadVerifiedParents(
    childIds: string[],
    viewer: PersonVisibilityViewer | undefined,
    client?: PoolClient,
  ): Promise<CandidateParentRow[]> {
    const params: unknown[] = [childIds];
    const conditions: string[] = [];
    if (viewer) appendPersonVisibilityConditions(viewer, params, conditions);
    else conditions.push('p.is_archived = FALSE');
    const links = await this.executeQuery<{ child_id: string; parent_id: string; parent_gender: string }>(
      `SELECT pl.child_id, pl.parent_id, p.gender AS parent_gender
         FROM parent_links pl
         JOIN persons p ON p.id = pl.parent_id
        WHERE pl.child_id = ANY($1::uuid[]) AND pl.confidence = 'VERIFIED' AND ${conditions.join(' AND ')}`,
      params,
      client,
    );
    if (links.rows.length === 0) return [];
    const parentIds = Array.from(new Set(links.rows.map((l) => l.parent_id)));
    const names = await this.executeQuery<{ person_id: string; full_name: string }>(
      'SELECT person_id, full_name FROM person_names WHERE person_id = ANY($1::uuid[])',
      [parentIds],
      client,
    );
    const byParent = groupBy(names.rows, (r) => r.person_id);
    return links.rows.map((l) => ({ ...l, names: (byParent.get(l.parent_id) ?? []).map((n) => n.full_name) }));
  }
}

function groupBy<T>(rows: T[], key: (row: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const row of rows) {
    const k = key(row);
    const list = out.get(k);
    if (list) list.push(row);
    else out.set(k, [row]);
  }
  return out;
}
