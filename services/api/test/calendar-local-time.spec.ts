import { BadRequestException } from '@nestjs/common';
import { deviceLocalStart, validateViewerTimeZone, withDeviceLocal } from '../src/modules/calendar/calendar-local-time';

describe('CAL-07 device-local start time (AC-CAL-07-1)', () => {
  // 10:00 NPT = 04:15Z. In June London is on BST (UTC+1) -> 05:15.
  const june = '2027-06-01T04:15:00.000Z';
  it('shows "10:00 NPT · 05:15 London" during BST', () => {
    const local = deviceLocalStart(june, 'Europe/London');
    expect(local).toEqual({ timeZone: 'Europe/London', date: '2027-06-01', time: '05:15', utcOffsetMinutes: 60, label: '10:00 NPT · 05:15 London' });
  });
  it('uses GMT in winter and crosses the date line honestly', () => {
    expect(deviceLocalStart('2027-01-02T04:15:00.000Z', 'Europe/London')?.time).toBe('04:15');
    const ny = deviceLocalStart('2027-01-02T04:15:00.000Z', 'America/New_York');
    expect(ny).toMatchObject({ date: '2027-01-01', time: '23:15', utcOffsetMinutes: -300 });
    expect(ny?.label).toBe('10:00 NPT · 23:15 New York');
  });
  it('adds nothing for Nepal viewers, all-day events or missing zones', () => {
    expect(deviceLocalStart(june, 'Asia/Kathmandu')).toBeNull();
    expect(deviceLocalStart(null, 'Europe/London')).toBeNull();
    expect(deviceLocalStart(june, undefined)).toBeNull();
    const allDay = { startsAt: june, isAllDay: true };
    expect(withDeviceLocal(allDay, 'Europe/London')).toBe(allDay);
  });
  it('keeps the canonical startsAt untouched', () => {
    const dto = { startsAt: june, isAllDay: false };
    const out = withDeviceLocal(dto, 'Europe/London');
    expect(out.startsAt).toBe(june);
    expect(out.deviceLocal?.label).toBe('10:00 NPT · 05:15 London');
  });
  it('validates the viewer zone against the runtime IANA list', () => {
    expect(validateViewerTimeZone(undefined)).toBeUndefined();
    expect(validateViewerTimeZone('Europe/London')).toBe('Europe/London');
    expect(validateViewerTimeZone('UTC')).toBe('UTC');
    for (const bad of ['Mars/Base', '+05:00', 'europe/london ', 'x'.repeat(200), 42, {}]) {
      expect(() => validateViewerTimeZone(bad)).toThrow(BadRequestException);
    }
  });
});
