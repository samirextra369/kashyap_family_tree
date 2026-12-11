import { decodeCursor, encodeCursor, escapeLike, feedLimit, searchPattern } from '../src/common/search/feed-search';

const id = '3f2b8c1e-5d4a-4b7e-9a10-0c2d3e4f5a6b';
const ts = '2026-03-04T05:06:07.123456';

describe('feed cursor and search helpers', () => {
  it('round-trips a cursor and keeps microseconds', () => {
    expect(decodeCursor(encodeCursor({ ts, id }))).toEqual({ ts, id });
  });
  it.each(['', '!!!', 'abc', Buffer.from('{"a":1}').toString('base64url'), Buffer.from(JSON.stringify(['2026-03-04', id])).toString('base64url'),
    Buffer.from(JSON.stringify([ts, 'not-a-uuid'])).toString('base64url'), 'A'.repeat(500)])('rejects invalid cursor %#', raw => {
    expect(() => decodeCursor(raw)).toThrow(expect.objectContaining({ response: expect.objectContaining({ code: 'INVALID_CURSOR' }) }));
  });
  it('escapes LIKE wildcards and the escape character', () => {
    expect(escapeLike('50%_off\\x')).toBe('50\\%\\_off\\\\x');
    expect(searchPattern('  a%b ')).toBe('%a\\%b%');
  });
  it('bounds search terms to 2..100 characters', () => {
    expect(searchPattern(undefined)).toBeNull();
    expect(() => searchPattern('a')).toThrow();
    expect(() => searchPattern('a'.repeat(101))).toThrow();
    expect(() => searchPattern(['ab'])).toThrow();
    expect(searchPattern('a'.repeat(100))).toHaveLength(102);
  });
  it('bounds page size to 1..50', () => {
    expect(feedLimit(undefined)).toBe(50);
    expect(feedLimit('10')).toBe(10);
    for (const bad of ['0', '51', '-1', '1.5', 'x']) expect(() => feedLimit(bad)).toThrow();
  });
});
