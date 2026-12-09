import { MATCH_FIXTURES } from '@kashyap/test-fixtures';
import { nameKeys } from '@kashyap/localization';
import { BadRequestException } from '@nestjs/common';
import { DuplicateService } from '../src/modules/genealogy/duplicate.service';
import {
  MATCHING_THRESHOLDS,
  birthYearDistance,
  hasUsableName,
  isAutoProposable,
  scoreMatch,
} from '../src/common/matching/name-matcher';
import { trigramSimilarity } from '../src/common/matching/trigram';

// Fixtures M-01 to M-12 from docs/redesign/15-Matching-and-Transliteration.md section 8 (fictional data).
describe('Matching v1 fixtures (doc 15 section 8)', () => {
  it.each(MATCH_FIXTURES.filter((f) => f.expect.errorCode === undefined).map((f) => [f.id, f.title, f] as const))(
    '%s %s',
    (_id, _title, fixture) => {
      const results = fixture.candidates.map((candidate) => ({ candidate, result: scoreMatch(fixture.query, candidate) }));
      const e = fixture.expect;
      for (const { candidate, result } of results) {
        const bounds = e.byCandidate?.[candidate.personId] ?? e;
        if (bounds.minScore !== undefined) expect(result.score).toBeGreaterThanOrEqual(bounds.minScore);
        if (bounds.maxScore !== undefined) expect(result.score).toBeLessThanOrEqual(bounds.maxScore);
        if (e.minGiven !== undefined) expect(result.signals.given).toBeGreaterThanOrEqual(e.minGiven);
        if (e.excluded !== undefined) expect(result.excluded).toBe(e.excluded);
        const q = nameKeys(fixture.query.names[0]);
        const c = nameKeys(candidate.names[0]);
        if (e.sameNameKey) expect(q.nameKey).toBe(c.nameKey);
        if (e.samePhoneticKey) expect(q.phoneticKey).toBe(c.phoneticKey);
        if (e.differentNameKey) expect(q.nameKey).not.toBe(c.nameKey);
        if (e.differentPhoneticKey) expect(q.phoneticKey).not.toBe(c.phoneticKey);
      }
    },
  );

  it('M-04 is never strong: a same-name grandfather must not block a new Person', () => {
    const f = MATCH_FIXTURES.find((x) => x.id === 'M-04')!;
    const r = scoreMatch(f.query, f.candidates[0]);
    expect(r.score).toBeLessThan(MATCHING_THRESHOLDS.strongThreshold);
    expect(r.score).toBeGreaterThanOrEqual(MATCHING_THRESHOLDS.reportThreshold);
  });

  it('M-05 auto-propose needs the parent signal: only the cousin with the verified father qualifies', () => {
    const f = MATCH_FIXTURES.find((x) => x.id === 'M-05')!;
    const [withFather, other] = f.candidates.map((c) => scoreMatch(f.query, c));
    expect(isAutoProposable(withFather)).toBe(true);
    expect(isAutoProposable(other)).toBe(false);
    expect(withFather.signals.parentMatches).toBe(1);
  });

  it('M-01 a name-only perfect match stays below auto-propose (needs birth or parent)', () => {
    const r = scoreMatch({ names: ['Ram Prasad Adhikari'] }, { personId: 'c', names: ['Ram Prasad Adhikari'] });
    expect(r.score).toBe(0.7);
    expect(isAutoProposable(r)).toBe(false);
  });

  it('M-12 an empty or whitespace query has no usable name and the service rejects it with QUERY_REQUIRED', async () => {
    const f = MATCH_FIXTURES.find((x) => x.id === 'M-12')!;
    expect(hasUsableName(f.query.names)).toBe(false);
    const repo = { findPotentialDuplicateMatches: jest.fn() };
    const service = new DuplicateService({} as never, {} as never, {} as never, repo as never, {} as never, {} as never);
    const dto = { names: [{ language: 'en' as const, firstName: '', lastName: '', fullName: '   ', isPrimary: true }] };
    await expect(service.evaluateProposedPerson(dto as never, { userId: 'u1', roles: [] })).rejects.toMatchObject({
      response: { errorCode: 'QUERY_REQUIRED' },
    });
    await expect(service.evaluateProposedPerson(dto as never, { userId: 'u1', roles: [] })).rejects.toBeInstanceOf(BadRequestException);
    expect(repo.findPotentialDuplicateMatches).not.toHaveBeenCalled(); // no table scan
  });

  it('never invents kinship or merges: a result carries only suggestion data', () => {
    const r = scoreMatch({ names: ['Hari Adhikari'] }, { personId: 'c', names: ['Hari Adhikari'] });
    expect(Object.keys(r).sort()).toEqual(['excluded', 'score', 'signals']);
  });

  it('compares birth years across calendars without a calendar table, and treats unknown as no signal', () => {
    expect(birthYearDistance({ bs: 2042 }, { ad: 1985 })).toBe(0);
    expect(birthYearDistance({ bs: 2042 }, { ad: 1986 })).toBe(0); // a BS year spans two AD years
    expect(birthYearDistance({ bs: 2042 }, { ad: 1990 })).toBe(4);
    expect(birthYearDistance({ ad: 1985 }, { ad: 1955 })).toBe(30);
    expect(birthYearDistance({ bs: 2042 }, { bs: 2040 })).toBe(2);
    expect(birthYearDistance({}, { ad: 1985 })).toBeUndefined();
  });

  it('trigram similarity follows pg_trgm (identical = 1, disjoint = 0, padded word trigrams)', () => {
    expect(trigramSimilarity('ram', 'ram')).toBe(1);
    expect(trigramSimilarity('ram', 'xyz')).toBe(0);
    expect(trigramSimilarity('', 'ram')).toBe(0);
    // pg_trgm: similarity('word','words') = 0.5714286 (4 of 7)
    expect(trigramSimilarity('word', 'words')).toBeCloseTo(4 / 7, 5);
  });
});
