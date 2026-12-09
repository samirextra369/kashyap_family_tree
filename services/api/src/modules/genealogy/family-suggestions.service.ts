import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import type { PoolClient } from 'pg';
import {
  AnalyticsEventName,
  ErrorCode,
  FamilySuggestionItemDto,
  FamilySuggestionsResponseDto,
} from '@kashyap/contracts';
import { nameKeys } from '@kashyap/localization';
import { AnalyticsService } from '../analytics';
import { AuthenticatedUser } from '../auth';
import { DatabaseService } from '../../database/database.service';
import { AuditOutboxRepository } from '../../database/repositories/audit-outbox.repository';
import {
  hasUsableName,
  MATCHING_THRESHOLDS,
  scoreMatch,
  type MatchCandidateParent,
  type MatchQuery,
} from '../../common/matching/name-matcher';
import { allowedFields } from '../../common/validation/request-fields';
import { KinshipReadPort } from './privacy/kinship-read';

export const FAMILY_SUGGESTIONS_MAX_DISTANCE = 6;
export const FAMILY_SUGGESTIONS_MAX_RESULTS = 5;
export const FAMILY_SUGGESTIONS_DAILY_LIMIT = 30;
export const NO_FAMILY_SUGGESTIONS_MESSAGE =
  "We couldn't find your family yet. Ask the relative who invited you, or request review.";

const NPT_OFFSET_MS = (5 * 60 + 45) * 60_000;
const ALLOWED_ROLES = ['self', 'father', 'mother'] as const;
const ALLOWED_LANGUAGES = ['ne', 'en'] as const;

export type FamilySuggestionRole = (typeof ALLOWED_ROLES)[number];
type SuggestionLogRole = FamilySuggestionRole | 'any';
type ScriptLanguage = (typeof ALLOWED_LANGUAGES)[number];

export class FamilySuggestionsRateLimitException extends HttpException {
  constructor(readonly retryAfterSeconds: number) {
    super(
      {
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        errorCode: ErrorCode.RATE_LIMIT_EXCEEDED,
        message: 'Too many family search requests. Please try again later.',
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}

interface AccountRow {
  id: string;
  person_id: string | null;
  preferred_language: string | null;
  is_active: boolean;
  is_suspended: boolean;
  deleted_at: Date | null;
  unlinked_profile: unknown;
}

interface PersonalProfileHints {
  fullName?: string;
  birthYearAd?: number;
  birthDateAd?: string;
  fatherName?: string;
  motherName?: string;
}

interface CandidateNameEntry {
  language: string;
  full_name: string;
  is_primary: boolean;
}

interface ScopedCandidateRow {
  person_id: string;
  generation: number;
  branch_id: string | null;
  branch_name_nepali: string | null;
  branch_name_english: string | null;
  gender: string;
  living_status: string;
  birth_year_bs: number | null;
  birth_year_ad: number | null;
  birth_date_ad: string | null;
  is_claimed: boolean;
  claimed_user_id: string | null;
  names: CandidateNameEntry[];
}

interface ParentLinkRow {
  child_id: string;
  parent_id: string;
  parent_gender: string;
  full_name: string;
}

interface SearchTask {
  mode: SuggestionLogRole;
  queryName: string;
}

export function nptDayWindow(now: Date = new Date()): { start: Date; nextStart: Date } {
  const nptNow = new Date(now.getTime() + NPT_OFFSET_MS);
  const year = nptNow.getUTCFullYear();
  const month = nptNow.getUTCMonth();
  const day = nptNow.getUTCDate();
  return {
    start: new Date(Date.UTC(year, month, day, 0, 0, 0, 0) - NPT_OFFSET_MS),
    nextStart: new Date(Date.UTC(year, month, day + 1, 0, 0, 0, 0) - NPT_OFFSET_MS),
  };
}

function parsePersonalProfileHints(unlinkedProfile: unknown): PersonalProfileHints {
  let raw = unlinkedProfile;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw) as unknown;
    } catch {
      return {};
    }
  }
  if (!raw || typeof raw !== 'object') return {};
  const pp = (raw as { personalProfile?: unknown }).personalProfile;
  if (!pp || typeof pp !== 'object') return {};
  const obj = pp as Record<string, unknown>;

  const hints: PersonalProfileHints = {};
  if (typeof obj.fullName === 'string' && obj.fullName.trim()) hints.fullName = obj.fullName.trim();
  if (typeof obj.fatherName === 'string' && obj.fatherName.trim()) hints.fatherName = obj.fatherName.trim();
  if (typeof obj.motherName === 'string' && obj.motherName.trim()) hints.motherName = obj.motherName.trim();

  const bd = obj.birthDate as { calendar?: unknown; value?: unknown } | undefined;
  if (bd && typeof bd === 'object' && bd.calendar === 'AD' && typeof bd.value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(bd.value)) {
    hints.birthDateAd = bd.value;
    hints.birthYearAd = Number(bd.value.slice(0, 4));
  }
  return hints;
}

function normalizeIsoDate(value: unknown): string | undefined {
  if (!value) return undefined;
  if (typeof value === 'string') {
    const match = value.match(/^(\d{4}-\d{2}-\d{2})/);
    return match ? match[1] : undefined;
  }
  if (value instanceof Date && Number.isFinite(value.getTime())) {
    return value.toISOString().slice(0, 10);
  }
  return undefined;
}

function isParentAgeInRange(
  candidate: Pick<ScopedCandidateRow, 'birth_date_ad' | 'birth_year_ad' | 'birth_year_bs'>,
  newcomerBirthDateAd: string | undefined,
): boolean {
  if (!newcomerBirthDateAd || !/^\d{4}-\d{2}-\d{2}$/.test(newcomerBirthDateAd)) {
    return false;
  }
  const newcomerYear = Number(newcomerBirthDateAd.slice(0, 4));
  const newcomerMmDd = newcomerBirthDateAd.slice(4);

  const candidateAd = normalizeIsoDate(candidate.birth_date_ad);
  if (candidateAd) {
    const min15Cutoff = `${String(newcomerYear - 15).padStart(4, '0')}${newcomerMmDd}`;
    const max60Cutoff = `${String(newcomerYear - 60).padStart(4, '0')}${newcomerMmDd}`;
    return candidateAd <= min15Cutoff && candidateAd >= max60Cutoff;
  }

  if (candidate.birth_year_ad !== null && candidate.birth_year_ad !== undefined) {
    const diff = newcomerYear - candidate.birth_year_ad;
    return diff >= 15 && diff <= 60;
  }

  if (candidate.birth_year_bs !== null && candidate.birth_year_bs !== undefined) {
    const minAge = newcomerYear - (candidate.birth_year_bs - 56);
    const maxAge = newcomerYear - (candidate.birth_year_bs - 57);
    return minAge >= 15 && maxAge <= 60;
  }

  return false;
}

function pickDisplayName(names: CandidateNameEntry[], language: ScriptLanguage): string {
  const byLangPrimary = names.find((n) => n.language === language && n.is_primary)?.full_name;
  if (byLangPrimary) return byLangPrimary;
  const byLang = names.find((n) => n.language === language)?.full_name;
  if (byLang) return byLang;
  const anyPrimary = names.find((n) => n.is_primary)?.full_name;
  return anyPrimary || names[0]?.full_name || (language === 'ne' ? 'अज्ञात' : 'Unknown');
}

function resolveLanguage(
  explicit: ScriptLanguage | undefined,
  acceptLanguage: string | undefined,
  accountPreferred: string | null | undefined,
): ScriptLanguage {
  if (explicit) return explicit;
  if (acceptLanguage) {
    const normalized = acceptLanguage.toLowerCase();
    if (normalized.startsWith('en')) return 'en';
    if (normalized.startsWith('ne')) return 'ne';
  }
  return accountPreferred === 'en' ? 'en' : 'ne';
}

/**
 * Find my family (E3-2, GEN-06, doc 07 §4, doc 15 §7).
 * Enforces D-11 default (access-invite issuer neighbourhood <= 6 hops), minimum 07 §4 projection,
 * per-account daily quota (30/day NPT), correlation-ID audit logging, and neutral non-oracle responses.
 */
@Injectable()
export class FamilySuggestionsService {
  private readonly logger = new Logger(FamilySuggestionsService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly kinship: KinshipReadPort,
    private readonly audit: AuditOutboxRepository,
    @Optional() private readonly analytics?: AnalyticsService,
  ) {}

  async getSuggestions(
    actor: AuthenticatedUser,
    rawQueryInput: unknown,
    correlationId: string,
    acceptLanguage?: string,
    now: Date = new Date(),
  ): Promise<FamilySuggestionsResponseDto> {
    const queryObj = (rawQueryInput ?? {}) as Record<string, unknown>;
    allowedFields(queryObj, ['query', 'role', 'language']);

    const rawQuery = queryObj.query;
    const rawRole = queryObj.role;
    const rawLanguage = queryObj.language;

    if (rawQuery !== undefined && typeof rawQuery !== 'string') {
      throw new BadRequestException({ errorCode: 'QUERY_REQUIRED', message: 'A name is required to look for matches' });
    }
    if (rawRole !== undefined && (typeof rawRole !== 'string' || !(ALLOWED_ROLES as readonly string[]).includes(rawRole))) {
      throw new BadRequestException('Role must be self, father, or mother');
    }
    if (
      rawLanguage !== undefined &&
      (typeof rawLanguage !== 'string' || !(ALLOWED_LANGUAGES as readonly string[]).includes(rawLanguage))
    ) {
      throw new BadRequestException('Language must be ne or en');
    }

    const queryText = rawQuery as string | undefined;
    const role = rawRole as FamilySuggestionRole | undefined;
    const explicitLang = rawLanguage as ScriptLanguage | undefined;

    if (queryText !== undefined && !hasUsableName([queryText])) {
      throw new BadRequestException({
        errorCode: 'QUERY_REQUIRED',
        message: 'A name is required to look for matches',
      });
    }

    const [acctRes, inviteRes] = await Promise.all([
      this.db.query<AccountRow>(
        `SELECT id, person_id, preferred_language, is_active, is_suspended, deleted_at, unlinked_profile
           FROM user_accounts
          WHERE id = $1 AND deleted_at IS NULL`,
        [actor.id],
      ),
      this.db.query<{ issuer_person_id: string | null }>(
        `SELECT issuer_person_id
           FROM access_invites
          WHERE used_by = $1
            AND status = 'used'
          ORDER BY used_at DESC NULLS LAST, created_at DESC
          LIMIT 1`,
        [actor.id],
      ),
    ]);

    const account = acctRes.rows[0];
    if (!account || !account.is_active || account.is_suspended || account.deleted_at) {
      throw new ForbiddenException('Active account required');
    }

    const hints = parsePersonalProfileHints(account.unlinked_profile);
    const tasks = this.buildSearchTasks(queryText, role, hints);
    const viewerLang = resolveLanguage(explicitLang, acceptLanguage, account.preferred_language);
    const issuerPersonId = inviteRes.rows[0]?.issuer_person_id ?? null;
    const logRole: SuggestionLogRole = role ?? 'any';

    const response = await this.db.transaction(async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('family-suggestions:account:' || $1, 0))", [actor.id]);

      const { start, nextStart } = nptDayWindow(now);
      const countRes = await tx.query<{ count: number }>(
        `SELECT count(*)::int AS count
           FROM family_suggestion_queries
          WHERE account_id = $1
            AND created_at >= $2
            AND created_at < $3`,
        [actor.id, start, nextStart],
      );
      if ((countRes.rows[0]?.count ?? 0) >= FAMILY_SUGGESTIONS_DAILY_LIMIT) {
        const retryAfterSeconds = Math.max(1, Math.ceil((nextStart.getTime() - now.getTime()) / 1000));
        throw new FamilySuggestionsRateLimitException(retryAfterSeconds);
      }

      const items = issuerPersonId
        ? await this.findScopedSuggestions(
            tx,
            issuerPersonId,
            actor.id,
            account.person_id,
            tasks,
            hints,
            viewerLang,
          )
        : [];

      await tx.query(
        `INSERT INTO family_suggestion_queries (account_id, issuer_person_id, correlation_id, role, result_count)
         VALUES ($1, $2, $3, $4, $5)`,
        [actor.id, issuerPersonId, correlationId, logRole, items.length],
      );

      await this.audit.recordAuditIntent(
        {
          action: 'FAMILY_SUGGESTIONS_QUERIED',
          entityType: 'user_accounts',
          entityId: actor.id,
          actorId: actor.id,
          newValue: {
            correlationId,
            role: logRole,
            resultCount: items.length,
            hasIssuer: Boolean(issuerPersonId),
          },
        },
        tx,
      );

      this.logger.log(
        JSON.stringify({
          event: 'family_suggestions_query',
          correlationId,
          accountId: actor.id,
          role: logRole,
          resultCount: items.length,
        }),
      );

      if (items.length === 0) {
        return {
          items: [],
          message: NO_FAMILY_SUGGESTIONS_MESSAGE,
        };
      }
      return { items };
    });
    this.analytics?.record(AnalyticsEventName.LINK_PATH_STARTED, actor.id, { path: 'find_my_family' });
    return response;
  }

  private buildSearchTasks(
    rawQuery: string | undefined,
    role: FamilySuggestionRole | undefined,
    hints: PersonalProfileHints,
  ): SearchTask[] {
    if (role === 'father') {
      const q = rawQuery ?? hints.fatherName;
      if (!q || !hasUsableName([q])) {
        throw new BadRequestException({ errorCode: 'QUERY_REQUIRED', message: 'A name is required to look for matches' });
      }
      return [{ mode: 'father', queryName: q }];
    }
    if (role === 'mother') {
      const q = rawQuery ?? hints.motherName;
      if (!q || !hasUsableName([q])) {
        throw new BadRequestException({ errorCode: 'QUERY_REQUIRED', message: 'A name is required to look for matches' });
      }
      return [{ mode: 'mother', queryName: q }];
    }
    if (role === 'self') {
      const q = rawQuery ?? hints.fullName;
      if (!q || !hasUsableName([q])) {
        throw new BadRequestException({ errorCode: 'QUERY_REQUIRED', message: 'A name is required to look for matches' });
      }
      return [{ mode: 'self', queryName: q }];
    }
    if (rawQuery !== undefined) {
      return [{ mode: 'any', queryName: rawQuery }];
    }

    const tasks: SearchTask[] = [];
    if (hints.fatherName && hasUsableName([hints.fatherName])) {
      tasks.push({ mode: 'father', queryName: hints.fatherName });
    }
    if (hints.motherName && hasUsableName([hints.motherName])) {
      tasks.push({ mode: 'mother', queryName: hints.motherName });
    }
    if (hints.fullName && hasUsableName([hints.fullName])) {
      tasks.push({ mode: 'self', queryName: hints.fullName });
    }
    if (tasks.length === 0) {
      throw new BadRequestException({ errorCode: 'QUERY_REQUIRED', message: 'A name is required to look for matches' });
    }
    return tasks;
  }

  private async findScopedSuggestions(
    tx: PoolClient,
    issuerPersonId: string,
    accountId: string,
    ownPersonId: string | null,
    tasks: SearchTask[],
    hints: PersonalProfileHints,
    viewerLang: ScriptLanguage,
  ): Promise<FamilySuggestionItemDto[]> {
    const distances = await this.kinship.distancesFrom(issuerPersonId, FAMILY_SUGGESTIONS_MAX_DISTANCE, tx);
    const scopeIds = Array.from(distances.keys()).filter((id) => id !== ownPersonId);
    if (scopeIds.length === 0) return [];

    const bestByPerson = new Map<
      string,
      { score: number; distance: number; item: FamilySuggestionItemDto }
    >();

    for (const task of tasks) {
      const keys = nameKeys(task.queryName);
      if (!keys.nameKey) continue;

      const candidates = await this.loadScopedCandidates(tx, scopeIds, accountId, keys.nameKey, keys.phoneticKey, task.queryName.trim());
      if (candidates.length === 0) continue;

      const needParents = task.mode === 'self' || task.mode === 'any';
      const parentsByChild = needParents && (hints.fatherName || hints.motherName)
        ? await this.loadVisibleVerifiedParents(tx, candidates.map((c) => c.person_id))
        : new Map<string, MatchCandidateParent[]>();

      for (const row of candidates) {
        if (ownPersonId && row.person_id === ownPersonId) continue;
        if (row.claimed_user_id && row.claimed_user_id === accountId) continue;

        if (task.mode === 'father') {
          if (!row.is_claimed || !row.claimed_user_id || row.gender !== 'MALE') continue;
          if (!isParentAgeInRange(row, hints.birthDateAd)) continue;
        } else if (task.mode === 'mother') {
          if (!row.is_claimed || !row.claimed_user_id || row.gender !== 'FEMALE') continue;
          if (!isParentAgeInRange(row, hints.birthDateAd)) continue;
        }

        const candidateNames = (row.names ?? []).map((n) => n.full_name).filter(Boolean);
        if (candidateNames.length === 0) continue;

        const matchQuery: MatchQuery =
          task.mode === 'father' || task.mode === 'mother'
            ? {
                names: [task.queryName],
                sex: task.mode === 'father' ? 'MALE' : 'FEMALE',
                intent: 'proposal',
              }
            : task.mode === 'self'
              ? {
                  names: [task.queryName],
                  birth: hints.birthYearAd !== undefined ? { ad: hints.birthYearAd } : undefined,
                  fatherNameHint: hints.fatherName,
                  motherNameHint: hints.motherName,
                  intent: 'proposal',
                }
              : {
                  names: [task.queryName],
                  intent: 'proposal',
                };

        const result = scoreMatch(matchQuery, {
          personId: row.person_id,
          names: candidateNames,
          birth: { bs: row.birth_year_bs, ad: row.birth_year_ad },
          branchId: row.branch_id,
          sex: row.gender,
          deceased: row.living_status === 'DECEASED',
          verifiedParents: parentsByChild.get(row.person_id) ?? [],
        });

        if (result.excluded || result.score < MATCHING_THRESHOLDS.reportThreshold) continue;

        const distance = distances.get(row.person_id) ?? FAMILY_SUGGESTIONS_MAX_DISTANCE;
        const item: FamilySuggestionItemDto = {
          id: row.person_id,
          displayName: pickDisplayName(row.names, viewerLang),
          generation: row.generation,
          ...(row.branch_id ? { branchId: row.branch_id } : {}),
          ...(row.branch_id
            ? {
                branchName:
                  (viewerLang === 'en' ? row.branch_name_english : row.branch_name_nepali) ||
                  row.branch_name_nepali ||
                  row.branch_name_english ||
                  undefined,
              }
            : {}),
        };

        const prev = bestByPerson.get(row.person_id);
        if (!prev || result.score > prev.score) {
          bestByPerson.set(row.person_id, { score: result.score, distance, item });
        }
      }
    }

    return Array.from(bestByPerson.values())
      .sort((a, b) => b.score - a.score || a.distance - b.distance || a.item.id.localeCompare(b.item.id))
      .slice(0, FAMILY_SUGGESTIONS_MAX_RESULTS)
      .map((entry) => entry.item);
  }

  private async loadScopedCandidates(
    tx: PoolClient,
    scopeIds: string[],
    accountId: string,
    nameKey: string,
    phoneticKey: string,
    rawQuery: string,
  ): Promise<ScopedCandidateRow[]> {
    const res = await tx.query<ScopedCandidateRow>(
      `WITH matched_ids AS (
         SELECT n.person_id
           FROM person_names n
           JOIN persons p ON p.id = n.person_id
          WHERE p.id = ANY($1::uuid[])
            AND p.is_archived = FALSE
            AND p.profile_visibility IN ('PUBLIC', 'VERIFIED_COMMUNITY')
            AND (p.claimed_user_id IS NULL OR p.claimed_user_id <> $5::uuid)
            AND (
              n.name_key % $2
              OR n.phonetic_key % $3
              OR strpos(n.name_key, $2) > 0
              OR (n.name_key IS NULL AND n.full_name % $4)
            )
          GROUP BY n.person_id
          ORDER BY MAX(GREATEST(
                     COALESCE(similarity(n.name_key, $2), 0),
                     COALESCE(similarity(n.phonetic_key, $3), 0),
                     CASE WHEN n.name_key IS NULL THEN similarity(n.full_name, $4) ELSE 0 END
                   )) DESC
          LIMIT 50
       )
       SELECT p.id AS person_id,
              p.generation,
              p.branch_id,
              b.name_nepali AS branch_name_nepali,
              b.name_english AS branch_name_english,
              p.gender,
              p.living_status,
              p.birth_year_bs,
              EXTRACT(YEAR FROM p.birth_date_ad)::int AS birth_year_ad,
              TO_CHAR(p.birth_date_ad, 'YYYY-MM-DD') AS birth_date_ad,
              p.is_claimed,
              p.claimed_user_id,
              COALESCE(
                json_agg(
                  json_build_object('language', pn.language, 'full_name', pn.full_name, 'is_primary', pn.is_primary)
                  ORDER BY pn.is_primary DESC, pn.created_at ASC
                ),
                '[]'::json
              ) AS names
         FROM matched_ids m
         JOIN persons p ON p.id = m.person_id
         LEFT JOIN branches b ON b.id = p.branch_id
         JOIN person_names pn ON pn.person_id = p.id
        GROUP BY p.id, b.name_nepali, b.name_english`,
      [scopeIds, nameKey, phoneticKey, rawQuery, accountId],
    );
    return res.rows;
  }

  private async loadVisibleVerifiedParents(
    tx: PoolClient,
    childIds: string[],
  ): Promise<Map<string, MatchCandidateParent[]>> {
    const res = await tx.query<ParentLinkRow>(
      `SELECT pl.child_id, pl.parent_id, p.gender AS parent_gender, pn.full_name
         FROM parent_links pl
         JOIN persons p ON p.id = pl.parent_id
         JOIN person_names pn ON pn.person_id = p.id
        WHERE pl.child_id = ANY($1::uuid[])
          AND pl.confidence = 'VERIFIED'
          AND p.is_archived = FALSE
          AND p.profile_visibility IN ('PUBLIC', 'VERIFIED_COMMUNITY')`,
      [childIds],
    );

    const byChild = new Map<string, Map<string, MatchCandidateParent>>();
    for (const row of res.rows) {
      let parents = byChild.get(row.child_id);
      if (!parents) {
        parents = new Map<string, MatchCandidateParent>();
        byChild.set(row.child_id, parents);
      }
      const existing = parents.get(row.parent_id);
      if (existing) {
        existing.names.push(row.full_name);
      } else {
        parents.set(row.parent_id, {
          personId: row.parent_id,
          sex: row.parent_gender,
          names: [row.full_name],
        });
      }
    }

    const result = new Map<string, MatchCandidateParent[]>();
    for (const [childId, parentMap] of byChild) {
      result.set(childId, Array.from(parentMap.values()));
    }
    return result;
  }
}
