import { BadRequestException } from '@nestjs/common';
import { DeviceLocalStartDto } from '@kashyap/contracts';

/** CAL-07: the viewer's device zone, shown beside (never instead of) the canonical Asia/Kathmandu start. */
const NEPAL_ZONES = new Set(['Asia/Kathmandu', 'Asia/Katmandu']);
let supported: Set<string> | undefined;

function supportedZones(): Set<string> {
  if (!supported) {
    const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
    supported = new Set([...(intl.supportedValuesOf ? intl.supportedValuesOf('timeZone') : []), 'UTC']);
  }
  return supported;
}

/** Returns the zone when it is a real IANA zone known to this runtime, otherwise 400. Never echoes the input. */
export function validateViewerTimeZone(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || value.length > 64 || (!supportedZones().has(value) && !NEPAL_ZONES.has(value))) {
    throw new BadRequestException('Unsupported viewer time zone. Use an IANA zone such as Europe/London');
  }
  return value;
}

/**
 * Device-local rendering of a stored instant. Null for all-day events (NPT date only) and for
 * viewers already in Nepal. Stored times are never changed.
 */
export function deviceLocalStart(startsAt: string | null | undefined, viewerTimeZone: string | undefined): DeviceLocalStartDto | null {
  if (!startsAt || !viewerTimeZone || NEPAL_ZONES.has(viewerTimeZone)) return null;
  const instant = new Date(startsAt);
  if (!Number.isFinite(instant.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: viewerTimeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(instant);
  const part = (type: string) => parts.find((p) => p.type === type)!.value;
  const date = `${part('year')}-${part('month')}-${part('day')}`;
  const time = `${part('hour')}:${part('minute')}`;
  const asUtc = Date.UTC(+part('year'), +part('month') - 1, +part('day'), +part('hour'), +part('minute'));
  const utcOffsetMinutes = Math.round((asUtc - Math.floor(instant.getTime() / 60000) * 60000) / 60000);
  const city = (viewerTimeZone.split('/').pop() ?? viewerTimeZone).replace(/_/g, ' ');
  const nepal = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kathmandu', hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }).format(instant);
  return { timeZone: viewerTimeZone, date, time, utcOffsetMinutes, label: `${nepal} NPT · ${time} ${city}` };
}

export function withDeviceLocal<T extends { startsAt?: string | null; isAllDay?: boolean }>(dto: T, viewerTimeZone: string | undefined): T & { deviceLocal?: DeviceLocalStartDto } {
  if (!viewerTimeZone) return dto;
  const local = dto.isAllDay ? null : deviceLocalStart(dto.startsAt, viewerTimeZone);
  return local ? { ...dto, deviceLocal: local } : dto;
}
