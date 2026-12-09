/**
 * Trigram similarity compatible with PostgreSQL pg_trgm similarity(): lowercase, words are runs of
 * letters and digits, each word is padded with two leading spaces and one trailing space, and the
 * score is |A and B| / |A or B| over the sets of distinct trigrams.
 */
function trigrams(value: string): Set<string> {
  const out = new Set<string>();
  const words = value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  for (const word of words) {
    const padded = `  ${word} `;
    const chars = Array.from(padded);
    for (let i = 0; i + 3 <= chars.length; i += 1) out.add(chars.slice(i, i + 3).join(''));
  }
  return out;
}

export function trigramSimilarity(a: string, b: string): number {
  const left = trigrams(a);
  const right = trigrams(b);
  if (left.size === 0 || right.size === 0) return 0;
  let common = 0;
  for (const gram of left) if (right.has(gram)) common += 1;
  return common / (left.size + right.size - common);
}
