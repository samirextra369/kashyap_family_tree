import { nameKeys, type NameKeys } from '@kashyap/localization';
import { trigramSimilarity } from './trigram';

/**
 * Matching v1 scorer (docs/redesign/15-Matching-and-Transliteration.md section 6).
 * Pure and deterministic. Scores are suggestions for a verifier or a mutual-consent flow: nothing here
 * merges, links or invents a relationship, and callers must pass only candidates the viewer may see.
 */

/** Defaults from spec section 6. They change only through audited config plus a fixture rerun. */
export const MATCHING_THRESHOLDS = {
  /** Show as a duplicate candidate or search suggestion. */
  reportThreshold: 0.55,
  /** Block a new Person until a verifier decides. */
  strongThreshold: 0.7,
  /** Find my family may propose a link; also needs a parent signal above zero. */
  autoProposeThreshold: 0.8,
  /** Minimum `given` for a parent hint to count as matching a verified parent. */
  parentGivenMin: 0.8,
} as const;

const WEIGHT_GIVEN = 0.6;
const WEIGHT_FAMILY = 0.1;
const PHONETIC_PENALTY = 0.05;
const SCORE_MIN = 0.1;
const SCORE_MAX = 0.99;

export type MatchSex = 'MALE' | 'FEMALE' | 'OTHER' | 'UNKNOWN' | string;

export interface BirthYear {
  ad?: number | null;
  bs?: number | null;
}

export interface MatchQuery {
  /** Every name the query Person has (any script); the best pairing against the candidate is used. */
  names: string[];
  birth?: BirthYear;
  branchId?: string | null;
  sex?: MatchSex | null;
  /** Verified-parent ids the proposal already names. */
  parentPersonIds?: string[];
  fatherNameHint?: string | null;
  motherNameHint?: string | null;
  /** `self_registration` excludes deceased candidates; `proposal` (default) keeps them. */
  intent?: 'self_registration' | 'proposal';
}

export interface MatchCandidateParent {
  personId: string;
  sex?: MatchSex | null;
  names: string[];
}

export interface MatchCandidate {
  personId: string;
  names: string[];
  birth?: BirthYear;
  branchId?: string | null;
  sex?: MatchSex | null;
  deceased?: boolean;
  /** Only VERIFIED parent edges. */
  verifiedParents?: MatchCandidateParent[];
}

export interface MatchSignals {
  given: number;
  family: number;
  /** True when the phonetic key, not the name key, produced the given score. */
  phoneticOnly: boolean;
  birthYearDiff?: number;
  sameBranch: boolean;
  parentMatches: number;
  sexMismatch: boolean;
  matchedName: string;
}

export interface MatchResult {
  score: number;
  excluded: boolean;
  signals: MatchSignals;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

function givenSimilarity(q: NameKeys, c: NameKeys): { value: number; phoneticOnly: boolean } {
  if (!q.givenKey || !c.givenKey) return { value: 0, phoneticOnly: false };
  const byKey = trigramSimilarity(q.givenKey, c.givenKey);
  const byPhonetic = Math.max(0, trigramSimilarity(q.givenPhonetic, c.givenPhonetic) - PHONETIC_PENALTY);
  return byPhonetic > byKey ? { value: byPhonetic, phoneticOnly: true } : { value: byKey, phoneticOnly: false };
}

function familySimilarity(q: NameKeys, c: NameKeys): number {
  if (!q.familyKey || !c.familyKey) return 0;
  if (q.familyKey === c.familyKey) return 1;
  return Math.max(trigramSimilarity(q.familyKey, c.familyKey), trigramSimilarity(q.familyPhonetic, c.familyPhonetic));
}

/**
 * Year distance between two birth years. Same calendar compares directly (AD when both have AD, else BS
 * when both have BS). Across calendars a BS year overlaps two AD years (BS minus 57 for Baisakh to Poush,
 * minus 56 after), so the smaller distance is used. No month or day conversion is attempted.
 */
export function birthYearDistance(a?: BirthYear, b?: BirthYear): number | undefined {
  if (!a || !b) return undefined;
  if (a.ad != null && b.ad != null) return Math.abs(a.ad - b.ad);
  if (a.bs != null && b.bs != null) return Math.abs(a.bs - b.bs);
  const ad = a.ad ?? b.ad;
  const bs = a.bs ?? b.bs;
  if (ad == null || bs == null) return undefined;
  return Math.min(Math.abs(ad - (bs - 57)), Math.abs(ad - (bs - 56)));
}

function birthAdjustment(distance: number | undefined): number {
  if (distance === undefined) return 0;
  if (distance === 0) return 0.25;
  if (distance <= 2) return 0.15;
  if (distance > 10) return -0.3;
  return 0;
}

const knownSex = (sex?: MatchSex | null): boolean => sex === 'MALE' || sex === 'FEMALE';

function parentMatchCount(query: MatchQuery, parents: MatchCandidateParent[]): number {
  const matched = new Set<string>();
  const ids = new Set(query.parentPersonIds ?? []);
  for (const parent of parents) if (ids.has(parent.personId)) matched.add(parent.personId);
  const hints: Array<[string | null | undefined, MatchSex]> = [
    [query.fatherNameHint, 'MALE'],
    [query.motherNameHint, 'FEMALE'],
  ];
  for (const [hint, wanted] of hints) {
    if (!hint || !hint.trim()) continue;
    const hintKeys = nameKeys(hint);
    if (!hintKeys.givenKey) continue;
    const notOpposite = (sex?: MatchSex | null): boolean => !knownSex(sex) || sex === wanted;
    const hit = parents.find(
      (parent) =>
        !matched.has(parent.personId) &&
        notOpposite(parent.sex) &&
        parent.names.some((name) => givenSimilarity(hintKeys, nameKeys(name)).value >= MATCHING_THRESHOLDS.parentGivenMin),
    );
    if (hit) matched.add(hit.personId);
  }
  return Math.min(2, matched.size);
}

/** True when the query has at least one usable name key (spec M-12: callers reject an empty query). */
export function hasUsableName(names: string[]): boolean {
  return names.some((name) => nameKeys(name).nameKey.length > 0);
}

export function scoreMatch(query: MatchQuery, candidate: MatchCandidate): MatchResult {
  const queryKeys = query.names.map((name) => ({ name, keys: nameKeys(name) })).filter((k) => k.keys.nameKey);
  const candidateKeys = candidate.names.map((name) => ({ name, keys: nameKeys(name) })).filter((k) => k.keys.nameKey);

  let best = { rank: -1, given: 0, family: 0, phoneticOnly: false, matchedName: '' };
  for (const q of queryKeys) {
    for (const c of candidateKeys) {
      const given = givenSimilarity(q.keys, c.keys);
      const family = familySimilarity(q.keys, c.keys);
      const rank = WEIGHT_GIVEN * given.value + WEIGHT_FAMILY * family;
      if (rank > best.rank) best = { rank, given: given.value, family, phoneticOnly: given.phoneticOnly, matchedName: c.name };
    }
  }

  const distance = birthYearDistance(query.birth, candidate.birth);
  const sameBranch = Boolean(query.branchId && candidate.branchId && query.branchId === candidate.branchId);
  const parentMatches = parentMatchCount(query, candidate.verifiedParents ?? []);
  const sexMismatch = knownSex(query.sex) && knownSex(candidate.sex) && query.sex !== candidate.sex;
  const excluded = query.intent === 'self_registration' && Boolean(candidate.deceased);

  const raw =
    Math.max(0, best.rank) +
    birthAdjustment(distance) +
    (sameBranch ? 0.15 : 0) +
    (parentMatches >= 2 ? 0.3 : parentMatches === 1 ? 0.2 : 0) +
    (sexMismatch ? -0.4 : 0);

  return {
    score: round2(Math.min(SCORE_MAX, Math.max(SCORE_MIN, raw))),
    excluded,
    signals: {
      given: round2(best.given),
      family: round2(best.family),
      phoneticOnly: best.phoneticOnly,
      birthYearDiff: distance,
      sameBranch,
      parentMatches,
      sexMismatch,
      matchedName: best.matchedName,
    },
  };
}

/** Spec section 6: auto-propose needs the 0.80 score and a parent signal. */
export function isAutoProposable(result: MatchResult): boolean {
  return !result.excluded && result.score >= MATCHING_THRESHOLDS.autoProposeThreshold && result.signals.parentMatches > 0;
}
