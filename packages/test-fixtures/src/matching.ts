// Matching v1 fixtures M-01 to M-12 (docs/redesign/15-Matching-and-Transliteration.md section 8).
// All names are fictional. The API test (services/api/test/matching-fixtures.spec.ts) runs every row.

export interface MatchFixtureQuery {
  names: string[];
  birth?: { ad?: number; bs?: number };
  branchId?: string;
  sex?: string;
  fatherNameHint?: string;
  intent?: 'self_registration' | 'proposal';
}

export interface MatchFixtureCandidate {
  personId: string;
  names: string[];
  birth?: { ad?: number; bs?: number };
  branchId?: string;
  sex?: string;
  deceased?: boolean;
  verifiedParents?: Array<{ personId: string; sex?: string; names: string[] }>;
}

export interface MatchFixtureExpect {
  /** Score bounds for every candidate listed in `byCandidate`, or for the single candidate. */
  minScore?: number;
  maxScore?: number;
  minGiven?: number;
  excluded?: boolean;
  /** Per-candidate overrides, keyed by personId (M-05). */
  byCandidate?: Record<string, { minScore?: number; maxScore?: number }>;
  /** Key relations between the query's first name and the candidate's first name (M-07, M-09, M-10). */
  sameNameKey?: boolean;
  samePhoneticKey?: boolean;
  differentNameKey?: boolean;
  differentPhoneticKey?: boolean;
  /** HTTP-level rejection for an empty query (M-12). */
  errorCode?: 'QUERY_REQUIRED';
}

export interface MatchFixture {
  id: string;
  title: string;
  query: MatchFixtureQuery;
  candidates: MatchFixtureCandidate[];
  expect: MatchFixtureExpect;
}

export const MATCH_FIXTURES: MatchFixture[] = [
  {
    id: 'M-01',
    title: 'Devanagari query with a BS year finds the Latin record with the AD year',
    query: { names: ['राम प्रसाद अधिकारी'], birth: { bs: 2042 } },
    candidates: [{ personId: 'c1', names: ['Ram Prasad Adhikari'], birth: { ad: 1985 } }],
    expect: { minScore: 0.8 },
  },
  {
    id: 'M-02',
    title: 'Shyam / Syam and Adhikari / Adhikary give a high given-name score',
    query: { names: ['Shyam Adhikari'] },
    candidates: [{ personId: 'c1', names: ['Syam Adhikary'] }],
    expect: { minGiven: 0.9 },
  },
  {
    id: 'M-03',
    title: 'Krishna / Krisna with no birth data is still reported',
    query: { names: ['Krishna Prasad'] },
    candidates: [{ personId: 'c1', names: ['Krisna Prasad'] }],
    expect: { minScore: 0.55 },
  },
  {
    id: 'M-04',
    title: 'A same-name grandfather is a weak candidate, never strong',
    query: { names: ['Ram Adhikari'], birth: { ad: 1985 }, branchId: 'b1' },
    candidates: [{ personId: 'c1', names: ['Ram Adhikari'], birth: { ad: 1955 }, branchId: 'b1' }],
    expect: { minScore: 0.55, maxScore: 0.69 },
  },
  {
    id: 'M-05',
    title: 'A verified father named in the hint separates two same-name cousins',
    query: { names: ['Hari Adhikari'], fatherNameHint: 'Bhakta' },
    candidates: [
      { personId: 'with-father', names: ['Hari Adhikari'], verifiedParents: [{ personId: 'p1', sex: 'MALE', names: ['Bhakta Adhikari'] }] },
      { personId: 'other-cousin', names: ['Hari Adhikari'], verifiedParents: [{ personId: 'p2', sex: 'MALE', names: ['Gopal Adhikari'] }] },
    ],
    expect: { byCandidate: { 'with-father': { minScore: 0.8 }, 'other-cousin': { maxScore: 0.79 } } },
  },
  {
    id: 'M-06',
    title: 'A recorded-sex mismatch (data error) caps the score',
    query: { names: ['Sita Adhikari'], sex: 'FEMALE' },
    candidates: [{ personId: 'c1', names: ['Sita Adhikari'], sex: 'MALE' }],
    expect: { maxScore: 0.55 },
  },
  {
    id: 'M-07',
    title: 'The honorific is dropped, so the keys are equal',
    query: { names: ['श्री हरि अधिकारी'] },
    candidates: [{ personId: 'c1', names: ['Hari Adhikari'] }],
    expect: { sameNameKey: true, minScore: 0.7 },
  },
  {
    id: 'M-08',
    title: 'A memorial proposal matches the deceased Krishna; a living self-registration excludes him',
    query: { names: ['स्व. कृष्ण'], intent: 'proposal' },
    candidates: [{ personId: 'c1', names: ['Krishna'], deceased: true }],
    expect: { minScore: 0.55, excluded: false },
  },
  {
    id: 'M-08b',
    title: 'The same candidate is excluded for a living self-registration',
    query: { names: ['स्व. कृष्ण'], intent: 'self_registration' },
    candidates: [{ personId: 'c1', names: ['Krishna'], deceased: true }],
    expect: { excluded: true },
  },
  {
    id: 'M-09',
    title: 'Biswas, Wiswas and Viswas share a phonetic key',
    query: { names: ['Biswas'] },
    candidates: [
      { personId: 'c1', names: ['Wiswas'] },
      { personId: 'c2', names: ['Viswas'] },
    ],
    expect: { samePhoneticKey: true },
  },
  {
    id: 'M-10',
    title: 'Phurba and Furba stay different (no ph to f fold)',
    query: { names: ['Phurba'] },
    candidates: [{ personId: 'c1', names: ['Furba'] }],
    expect: { differentNameKey: true, differentPhoneticKey: true },
  },
  {
    id: 'M-11',
    title: 'Kumari is not dropped when it is the only given name',
    query: { names: ['Kumari Adhikari'] },
    candidates: [{ personId: 'c1', names: ['Kumari Adhikari'] }],
    expect: { minScore: 0.7 },
  },
  {
    id: 'M-12',
    title: 'An empty or whitespace query is rejected, with no full-table scan',
    query: { names: ['   '] },
    candidates: [],
    expect: { errorCode: 'QUERY_REQUIRED' },
  },
];
