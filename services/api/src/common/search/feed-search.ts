import { BadRequestException } from '@nestjs/common';

export const FEED_MAX_PAGE_SIZE = 50;
export const SEARCH_MIN_LENGTH = 2;
export const SEARCH_MAX_LENGTH = 100;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}$/;

export interface FeedCursor { ts: string; id: string }

/** Escape LIKE/ILIKE wildcards so user text is matched literally (use with ESCAPE '\'). */
export function escapeLike(term: string): string {
  return term.replace(/[\\%_]/g, ch => `\\${ch}`);
}

/** Validate a search term; returns an ILIKE pattern or null when absent. */
export function searchPattern(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') throw new BadRequestException({ code: 'INVALID_SEARCH_TERM', message: 'Invalid search term' });
  const term = raw.trim();
  if (term.length < SEARCH_MIN_LENGTH || term.length > SEARCH_MAX_LENGTH) {
    throw new BadRequestException({ code: 'INVALID_SEARCH_TERM', message: `Search term must be ${SEARCH_MIN_LENGTH}-${SEARCH_MAX_LENGTH} characters` });
  }
  return `%${escapeLike(term)}%`;
}

export function feedLimit(raw: unknown): number {
  if (raw === undefined) return FEED_MAX_PAGE_SIZE;
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^[0-9]{1,4}$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > FEED_MAX_PAGE_SIZE) {
    throw new BadRequestException({ code: 'INVALID_LIMIT', message: `limit must be 1..${FEED_MAX_PAGE_SIZE}` });
  }
  return n;
}

/** ts is a UTC timestamp with microseconds, formatted by SQL as YYYY-MM-DDTHH24:MI:SS.US. */
export function encodeCursor(c: FeedCursor): string {
  return Buffer.from(JSON.stringify([c.ts, c.id]), 'utf8').toString('base64url');
}

export function decodeCursor(raw: string): FeedCursor {
  const bad = () => new BadRequestException({ code: 'INVALID_CURSOR', message: 'Invalid cursor' });
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 200 || !/^[A-Za-z0-9_-]+$/.test(raw)) throw bad();
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')); } catch { throw bad(); }
  if (!Array.isArray(parsed) || parsed.length !== 2) throw bad();
  const [ts, id] = parsed;
  if (typeof ts !== 'string' || !TS.test(ts) || typeof id !== 'string' || !UUID.test(id)) throw bad();
  return { ts, id: id.toLowerCase() };
}
