import { percentile } from '../src/modules/notifications/push-receipt-report.service';

describe('NTF-09 percentile', () => {
  it('returns null for no samples and interpolates otherwise', () => {
    expect(percentile([], 0.5)).toBeNull();
    expect(percentile([10], 0.95)).toBe(10);
    expect(percentile([0, 10, 20, 30], 0.5)).toBe(15);
    expect(percentile([1, 2, 3, 4, 5], 0.9)).toBe(4.6);
  });
});
