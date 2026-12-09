// translit.v1: Devanagari to Latin transliteration and name keys for MATCHING only (never display).
// Spec: docs/redesign/15-Matching-and-Transliteration.md sections 2 to 5.
//
// scripts/generate-translit.py mirrors this file into Flutter (apps/mobile/lib/services/translit_v1.dart).
// The generator READS the tables below with a regex, so keep each entry on one line in the shape
//   'key': 'value',        (maps)        'item',        (lists)        ['from', 'to'],   (ordered pairs)
// Any change to a table or to the algorithm needs a new version constant and regenerated Dart.
//
// The functions are pure and deterministic. They deliberately avoid String.normalize() so the Dart copy,
// which has no Unicode normalization in its core library, produces identical keys: precomposed nukta
// letters and Latin diacritics are mapped through explicit tables instead.

export const TRANSLIT_VERSION = 'translit.v1';

// BEGIN INDEPENDENT_VOWELS
const INDEPENDENT_VOWELS: Readonly<Record<string, string>> = {
  'अ': 'a',
  'आ': 'a',
  'इ': 'i',
  'ई': 'i',
  'उ': 'u',
  'ऊ': 'u',
  'ऋ': 'ri',
  'ए': 'e',
  'ऐ': 'ai',
  'ओ': 'o',
  'औ': 'au',
};
// END INDEPENDENT_VOWELS

// BEGIN VOWEL_SIGNS
const VOWEL_SIGNS: Readonly<Record<string, string>> = {
  'ा': 'a',
  'ि': 'i',
  'ी': 'i',
  'ु': 'u',
  'ू': 'u',
  'ृ': 'ri',
  'े': 'e',
  'ै': 'ai',
  'ो': 'o',
  'ौ': 'au',
};
// END VOWEL_SIGNS

// BEGIN CONSONANTS
const CONSONANTS: Readonly<Record<string, string>> = {
  'क': 'k',
  'ख': 'kh',
  'ग': 'g',
  'घ': 'gh',
  'ङ': 'ng',
  'च': 'ch',
  'छ': 'chh',
  'ज': 'j',
  'झ': 'jh',
  'ञ': 'n',
  'ट': 't',
  'ठ': 'th',
  'ड': 'd',
  'ढ': 'dh',
  'ण': 'n',
  'त': 't',
  'थ': 'th',
  'द': 'd',
  'ध': 'dh',
  'न': 'n',
  'प': 'p',
  'फ': 'ph',
  'ब': 'b',
  'भ': 'bh',
  'म': 'm',
  'य': 'y',
  'र': 'r',
  'ल': 'l',
  'व': 'b',
  'श': 's',
  'ष': 's',
  'स': 's',
  'ह': 'h',
};
// END CONSONANTS

// Precomposed nukta letters U+0958 to U+095F (in this order) map to their base consonant; the nukta
// itself (U+093C) is ignored. Indexed by code point minus 0x0958.
// BEGIN NUKTA_BASES
const NUKTA_BASES: ReadonlyArray<string> = [
  'क',
  'ख',
  'ग',
  'ज',
  'ड',
  'ढ',
  'फ',
  'य',
];
// END NUKTA_BASES

// Consonant + halant + consonant pairs with their own key.
// BEGIN CONJUNCTS
const CONJUNCTS: Readonly<Record<string, string>> = {
  'क्ष': 'ksh',
  'त्र': 'tr',
  'ज्ञ': 'gy',
};
// END CONJUNCTS

const HALANT = '्';
const NUKTA = '़';
const ANUSVARA_KEY = 'n'; // ं and ँ
const ANUSVARA = 'ं';
const CHANDRABINDU = 'ँ';

// Latin diacritics folded without Unicode normalization. Combining marks U+0300 to U+036F are stripped.
// BEGIN LATIN_DIACRITICS
const LATIN_DIACRITICS: Readonly<Record<string, string>> = {
  'ā': 'a',
  'á': 'a',
  'à': 'a',
  'â': 'a',
  'ä': 'a',
  'ī': 'i',
  'í': 'i',
  'ì': 'i',
  'î': 'i',
  'ï': 'i',
  'ū': 'u',
  'ú': 'u',
  'ù': 'u',
  'û': 'u',
  'ü': 'u',
  'ē': 'e',
  'é': 'e',
  'è': 'e',
  'ê': 'e',
  'ë': 'e',
  'ō': 'o',
  'ó': 'o',
  'ò': 'o',
  'ô': 'o',
  'ö': 'o',
  'ṛ': 'r',
  'ṝ': 'r',
  'ḷ': 'l',
  'ḹ': 'l',
  'ṃ': 'm',
  'ṁ': 'm',
  'ḥ': 'h',
  'ṅ': 'n',
  'ñ': 'n',
  'ṇ': 'n',
  'ṭ': 't',
  'ḍ': 'd',
  'ś': 's',
  'ṣ': 's',
  'ç': 'c',
};
// END LATIN_DIACRITICS

// Spelling folds applied, in order, to the Latin side and to transliterated output (spec section 4).
// BEGIN SPELLING_FOLDS
const SPELLING_FOLDS: ReadonlyArray<readonly [string, string]> = [
  ['shh', 's'],
  ['sh', 's'],
  ['aa', 'a'],
  ['ee', 'i'],
  ['oo', 'u'],
  ['ii', 'i'],
  ['w', 'b'],
  ['v', 'b'],
];
// END SPELLING_FOLDS

// Aspiration folds applied, in order, for phonetic_key only (spec section 4).
// BEGIN PHONETIC_FOLDS
const PHONETIC_FOLDS: ReadonlyArray<readonly [string, string]> = [
  ['kh', 'k'],
  ['gh', 'g'],
  ['chh', 'ch'],
  ['jh', 'j'],
  ['th', 't'],
  ['dh', 'd'],
  ['bh', 'b'],
];
// END PHONETIC_FOLDS

// Honorifics and particles dropped from keys (spec section 5). "kumari" is handled separately.
// BEGIN HONORIFICS
const HONORIFICS: ReadonlyArray<string> = [
  'shri',
  'sri',
  'shree',
  'श्री',
  'smt',
  'श्रीमती',
  'late',
  'स्व',
  'स्वर्गीय',
  'ji',
  'जी',
  'babu',
  'dr',
];
// END HONORIFICS

const KUMARI = 'kumari';

export interface NameKeys {
  version: typeof TRANSLIT_VERSION;
  /** Tokens joined by a space, e.g. "ram prasad adhikari". Empty when nothing usable remains. */
  nameKey: string;
  /** name_key with the phonetic folds, e.g. "ram prasad adikari". */
  phoneticKey: string;
  /** Given-name tokens (all but the last token when there are at least two), name_key form. */
  givenKey: string;
  givenPhonetic: string;
  /** Family-name token (the last token when there are at least two), or an empty string. */
  familyKey: string;
  familyPhonetic: string;
}

const isDevanagari = (code: number): boolean => code >= 0x0900 && code <= 0x097f;

function replaceAll(value: string, from: string, to: string): string {
  return value.split(from).join(to);
}

function foldSpelling(value: string): string {
  let out = value;
  for (const [from, to] of SPELLING_FOLDS) out = replaceAll(out, from, to);
  return out;
}

/** Transliterates one Devanagari token to the Latin key alphabet, before spelling folds. */
function transliterateDevanagari(token: string): string {
  const chars: string[] = [];
  for (const ch of Array.from(token)) {
    if (ch === NUKTA || ch === '\u200c' || ch === '\u200d') continue;
    const code = ch.codePointAt(0) ?? 0;
    chars.push(code >= 0x0958 && code <= 0x095f ? NUKTA_BASES[code - 0x0958] : ch);
  }
  let out = '';
  let i = 0;
  const n = chars.length;
  while (i < n) {
    const c = chars[i];
    if (CONSONANTS[c] !== undefined) {
      let key = CONSONANTS[c];
      let lastChar = c;
      let lastKey = key;
      i += 1;
      while (i + 1 < n && chars[i] === HALANT && CONSONANTS[chars[i + 1]] !== undefined) {
        const next = chars[i + 1];
        const conjunct = CONJUNCTS[lastChar + HALANT + next];
        if (conjunct !== undefined) {
          key = key.slice(0, key.length - lastKey.length) + conjunct;
          lastKey = conjunct;
        } else {
          lastKey = CONSONANTS[next];
          key += lastKey;
        }
        lastChar = next;
        i += 2;
      }
      if (i < n && chars[i] === HALANT) {
        out += key;
        i += 1;
      } else if (i < n && VOWEL_SIGNS[chars[i]] !== undefined) {
        out += key + VOWEL_SIGNS[chars[i]];
        i += 1;
      } else if (i >= n) {
        out += key; // schwa deletion at the end of a word
      } else {
        out += key + 'a';
      }
    } else if (INDEPENDENT_VOWELS[c] !== undefined) {
      out += INDEPENDENT_VOWELS[c];
      i += 1;
    } else if (c === ANUSVARA || c === CHANDRABINDU) {
      out += ANUSVARA_KEY;
      i += 1;
    } else {
      // Visarga, stray marks and other Devanagari signs are dropped; non-Devanagari letters pass through.
      if (!isDevanagari(c.codePointAt(0) ?? 0)) out += c;
      i += 1;
    }
  }
  return out;
}

function stripToLatin(value: string): string {
  let out = '';
  for (const ch of Array.from(value.toLowerCase())) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x0300 && code <= 0x036f) continue;
    const folded = LATIN_DIACRITICS[ch] ?? ch;
    if (folded >= 'a' && folded <= 'z') out += folded;
  }
  return out;
}

/** name_key form of one already-cleaned token (letters and combining marks only). */
function tokenKeyOf(token: string): string {
  let hasDevanagari = false;
  for (const ch of Array.from(token)) {
    if (isDevanagari(ch.codePointAt(0) ?? 0)) {
      hasDevanagari = true;
      break;
    }
  }
  const latin = stripToLatin(hasDevanagari ? transliterateDevanagari(token) : token);
  return foldSpelling(latin);
}

/** phonetic_key form of one name_key token. */
export function phoneticToken(token: string): string {
  let out = token;
  for (const [from, to] of PHONETIC_FOLDS) out = replaceAll(out, from, to);
  if (out.length > 1 && out.endsWith('a') && !'aeiou'.includes(out[out.length - 2])) out = out.slice(0, -1);
  if (out.length > 1 && out.endsWith('y')) out = out.slice(0, -1) + 'i';
  return out;
}

let honorificKeys: ReadonlySet<string> | undefined;
function honorificKeySet(): ReadonlySet<string> {
  honorificKeys ??= new Set(HONORIFICS.map(tokenKeyOf));
  return honorificKeys;
}

/** Source tokens: hyphens and underscores split, other punctuation, digits and symbols are removed. */
function sourceTokens(text: string): string[] {
  const cleaned = text.replace(/[-_]/g, ' ').replace(/[^\p{L}\p{M}\s]/gu, '');
  return cleaned.split(/\s+/u).filter((t) => t.length > 0);
}

/** Token keys for a name after honorific and kumari handling (spec sections 2, 5). */
export function nameTokens(text: string): string[] {
  if (typeof text !== 'string') return [];
  const honorifics = honorificKeySet();
  const keys = sourceTokens(text)
    .map(tokenKeyOf)
    .filter((k) => k.length > 0 && !honorifics.has(k));
  // "kumari" is dropped from the given names unless it is the last given-name token (or the whole name).
  const givenCount = keys.length >= 2 ? keys.length - 1 : keys.length;
  return keys.filter((k, idx) => !(k === KUMARI && idx < givenCount - 1));
}

export function nameKeys(text: string): NameKeys {
  const tokens = nameTokens(text);
  const given = tokens.length >= 2 ? tokens.slice(0, -1) : tokens;
  const family = tokens.length >= 2 ? tokens[tokens.length - 1] : '';
  const phonetic = (list: string[]): string => list.map(phoneticToken).join(' ');
  return {
    version: TRANSLIT_VERSION,
    nameKey: tokens.join(' '),
    phoneticKey: phonetic(tokens),
    givenKey: given.join(' '),
    givenPhonetic: phonetic(given),
    familyKey: family,
    familyPhonetic: family ? phoneticToken(family) : '',
  };
}
