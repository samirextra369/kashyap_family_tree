import { percentile, suppressSmallCells, PushReceiptGroup } from '../src/modules/notifications/push-receipt-report.service';

describe('NTF-09 percentile', () => {
  it('returns null for no samples and interpolates otherwise', () => {
    expect(percentile([], 0.5)).toBeNull();
    expect(percentile([10], 0.95)).toBe(10);
    expect(percentile([0, 10, 20, 30], 0.5)).toBe(15);
    expect(percentile([1, 2, 3, 4, 5], 0.9)).toBe(4.6);
  });
});

describe('NTF-09 small-cell suppression', () => {
  const b = (kind: string, platform: PushReceiptGroup['platform'], sent: number, lat: number[] = []) =>
    ({ g: { kind, platform, sent, received: lat.length, opened: 0, p50Seconds: null, p90Seconds: null, p95Seconds: null }, lat });
  it('keeps groups of 5 or more and merges smaller ones into one "other" row', () => {
    const rows = suppressSmallCells([b('event', 'android', 9, [1, 2]), b('chat', 'ios', 1, [3]), b('birthday', 'ios', 4, [5])]);
    expect(rows.map((r) => [r.kind, r.platform, r.sent])).toEqual([['event', 'android', 9], ['other', 'all', 5]]);
    expect(rows[1].p50Seconds).toBe(4);
  });
  it('drops the merged row when it is still too small', () => {
    expect(suppressSmallCells([b('chat', 'ios', 1), b('event', 'android', 2)])).toEqual([]);
  });
});
