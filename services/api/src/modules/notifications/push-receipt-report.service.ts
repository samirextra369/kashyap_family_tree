import { BadRequestException, Injectable } from '@nestjs/common';
import { DatabaseService } from '../../database/database.service';
import { classifyPushKind } from '../analytics';

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_RANGE_DAYS = 92;
const MAX_LATENCY_SECONDS = 7 * 24 * 3600; // beyond this a receipt is not a delivery-latency signal
const ROW_CAP = 100_000;

export interface PushReceiptGroup {
  kind: string;
  platform: 'android' | 'ios' | 'unknown';
  sent: number;
  received: number;
  opened: number;
  p50Seconds: number | null;
  p90Seconds: number | null;
  p95Seconds: number | null;
}

export interface PushReceiptReport {
  from: string;
  to: string;
  totals: { sent: number; received: number; opened: number };
  groups: PushReceiptGroup[];
}

export function percentile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx), hi = Math.ceil(idx);
  return Math.round((sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo)) * 10) / 10;
}

/** NTF-09 pilot report: aggregate only (kind x platform). No user, device or dispatch identifiers leave this class. */
@Injectable()
export class PushReceiptReportService {
  constructor(private readonly db: DatabaseService) {}

  async report(from?: string, to?: string): Promise<PushReceiptReport> {
    const today = new Date().toISOString().slice(0, 10);
    const end = to ?? today;
    const start = from ?? new Date(Date.parse(`${end}T00:00:00Z`) - 6 * 86400000).toISOString().slice(0, 10);
    if (!ISO_DAY.test(start) || !ISO_DAY.test(end) || Number.isNaN(Date.parse(start)) || Number.isNaN(Date.parse(end)) || start > end ||
      (Date.parse(end) - Date.parse(start)) / 86400000 > MAX_RANGE_DAYS) throw new BadRequestException('INVALID_DATE_RANGE');
    // "Sent" means the provider accepted at least one device attempt (acceptance is dispatch evidence, not delivery).
    const rows = await this.db.query<{ event_type: string; platform: string | null; latency: string | null; opened: boolean }>(
      `SELECT d.event_type, a.platform,
         CASE WHEN d.device_received_at IS NULL THEN NULL
              ELSE EXTRACT(EPOCH FROM (d.device_received_at - COALESCE(d.dispatched_at, d.created_at))) END AS latency,
         (d.device_opened_at IS NOT NULL) AS opened
       FROM notification_dispatches d
       JOIN LATERAL (
         SELECT lower(r.platform) AS platform
         FROM push_delivery_attempts p LEFT JOIN push_token_registrations r ON r.id = p.registration_id
         WHERE p.dispatch_id = d.id AND p.status = 'ACCEPTED'
         ORDER BY p.created_at LIMIT 1) a ON true
       WHERE d.channel = 'PUSH' AND d.created_at >= $1::date AND d.created_at < ($2::date + 1)
       LIMIT ${ROW_CAP}`, [start, end]);
    const buckets = new Map<string, { g: PushReceiptGroup; lat: number[] }>();
    for (const r of rows.rows) {
      const kind = classifyPushKind(r.event_type);
      const platform = r.platform === 'android' || r.platform === 'ios' ? r.platform : 'unknown';
      const key = `${kind}|${platform}`;
      let b = buckets.get(key);
      if (!b) { b = { g: { kind, platform, sent: 0, received: 0, opened: 0, p50Seconds: null, p90Seconds: null, p95Seconds: null }, lat: [] }; buckets.set(key, b); }
      b.g.sent++;
      if (r.latency !== null) {
        b.g.received++;
        const l = Number(r.latency);
        // Server clocks only. Skewed or implausible values count as received but are not used for latency.
        if (Number.isFinite(l) && l >= 0 && l <= MAX_LATENCY_SECONDS) b.lat.push(l);
      }
      if (r.opened) b.g.opened++;
    }
    const groups = [...buckets.values()].map(({ g, lat }) => {
      lat.sort((x, y) => x - y);
      return { ...g, p50Seconds: percentile(lat, 0.5), p90Seconds: percentile(lat, 0.9), p95Seconds: percentile(lat, 0.95) };
    }).sort((a, b) => (a.kind + a.platform).localeCompare(b.kind + b.platform));
    const totals = groups.reduce((t, g) => ({ sent: t.sent + g.sent, received: t.received + g.received, opened: t.opened + g.opened }), { sent: 0, received: 0, opened: 0 });
    return { from: start, to: end, totals, groups };
  }
}
