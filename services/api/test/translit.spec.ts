import { execFileSync } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import { resolve } from 'path';
import { TRANSLIT_VERSION, nameKeys, phoneticToken } from '@kashyap/localization';

// E3-1 / doc 15 sections 2 to 5. translit.v1 is mirrored into Dart by scripts/generate-translit.py; Flutter
// cannot run here, so these tests pin the TypeScript side to the shared vectors AND check the generated Dart
// files are current and carry the same vectors.
const ROOT = resolve(__dirname, '../../..');
const vectors = JSON.parse(readFileSync(resolve(ROOT, 'packages/localization/fixtures/translit-v1-vectors.json'), 'utf8')) as {
  version: string;
  vectors: Array<{ source: string; nameKey: string; phoneticKey: string }>;
};

describe('translit.v1 keys (doc 15)', () => {
  it('is versioned and the vector file matches the version', () => {
    expect(TRANSLIT_VERSION).toBe('translit.v1');
    expect(vectors.version).toBe(TRANSLIT_VERSION);
    expect(vectors.vectors.length).toBeGreaterThan(20);
  });

  it.each(vectors.vectors.map((v) => [v.source, v] as const))('keys for %j', (_source, v) => {
    const keys = nameKeys(v.source);
    expect(keys.nameKey).toBe(v.nameKey);
    expect(keys.phoneticKey).toBe(v.phoneticKey);
  });

  it('transliterates Devanagari and Latin spellings of one name to the same key (M-01, M-07)', () => {
    expect(nameKeys('राम प्रसाद अधिकारी').nameKey).toBe('ram prasad adhikari');
    expect(nameKeys('राम प्रसाद अधिकारी').nameKey).toBe(nameKeys('Ram Prasad Adhikari').nameKey);
    expect(nameKeys('श्री हरि अधिकारी').nameKey).toBe(nameKeys('Hari Adhikari').nameKey);
  });

  it('applies word-final schwa deletion but keeps medial vowels (doc 15 section 3)', () => {
    expect(nameKeys('राम').nameKey).toBe('ram');
    expect(nameKeys('हरि').nameKey).toBe('hari');
    expect(nameKeys('संस्कृत').nameKey).toBe('sanskrit');
  });

  it('folds Latin spelling variants and diacritics (section 4)', () => {
    expect(nameKeys('Raam').nameKey).toBe('ram');
    expect(nameKeys('Seeta').nameKey).toBe('sita');
    expect(nameKeys('Hari Prasād Ādhikārī').nameKey).toBe('hari prasad adhikari');
    expect(nameKeys('Biswas').nameKey).toBe(nameKeys('Viswas').nameKey);
    // ph -> f is deliberately NOT applied (M-10)
    expect(nameKeys('Phurba').nameKey).not.toBe(nameKeys('Furba').nameKey);
    expect(nameKeys('Phurba').phoneticKey).not.toBe(nameKeys('Furba').phoneticKey);
  });

  it('builds the phonetic key with aspiration folds, trailing a and final y (section 4)', () => {
    expect(nameKeys('Adhikari').phoneticKey).toBe(nameKeys('Adhikary').phoneticKey);
    expect(phoneticToken('rama')).toBe('ram');
    expect(phoneticToken('adhikary')).toBe('adikari');
    expect(nameKeys('Shyam').nameKey).toBe('syam');
  });

  it('drops honorifics and handles kumari per section 5 (M-11)', () => {
    expect(nameKeys('Dr. Ram-Prasad Adhikari ji').nameKey).toBe('ram prasad adhikari');
    expect(nameKeys('स्व. कृष्ण').nameKey).toBe('krisn');
    expect(nameKeys('Kumari Adhikari').nameKey).toBe('kumari adhikari');
    expect(nameKeys('Sita Kumari Adhikari').nameKey).toBe('sita kumari adhikari');
    expect(nameKeys('Kumari Sita Adhikari').nameKey).toBe('sita adhikari');
  });

  it('returns empty keys, never throws, for empty or honorific-only input (M-12 support)', () => {
    for (const text of ['', '   ', 'श्री', 'Shree', '12345', '...']) {
      expect(nameKeys(text).nameKey).toBe('');
    }
    expect(nameKeys(undefined as unknown as string).nameKey).toBe('');
  });
});

describe('translit.v1 Dart copy (generated)', () => {
  const lib = resolve(ROOT, 'apps/mobile/lib/services/translit_v1.dart');
  const dartTest = resolve(ROOT, 'apps/mobile/test/translit_v1_vectors_test.dart');

  it('exists, carries a do-not-edit header and the same version', () => {
    expect(existsSync(lib) && existsSync(dartTest)).toBe(true);
    expect(readFileSync(lib, 'utf8')).toMatch(/^\/\/ GENERATED FILE\. DO NOT EDIT\./);
    expect(readFileSync(lib, 'utf8')).toContain(`const String translitVersion = '${TRANSLIT_VERSION}';`);
  });

  it('is up to date with translit.ts and the shared vectors (generator --check)', () => {
    execFileSync('python3', ['-B', resolve(ROOT, 'scripts/generate-translit.py'), '--check'], { stdio: 'pipe' });
  });

  it('asserts every shared vector in the generated Dart test', () => {
    const text = readFileSync(dartTest, 'utf8');
    for (const v of vectors.vectors) {
      expect(text).toContain(`expect(translitNameKeys('${v.source}').nameKey, '${v.nameKey}');`);
      expect(text).toContain(`expect(translitNameKeys('${v.source}').phoneticKey, '${v.phoneticKey}');`);
    }
  });
});
