import { BadRequestException, Injectable } from '@nestjs/common';
import { DatabaseService } from '../../database/database.service';
import { classifyPushKind } from '../analytics';

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_RANGE_DAYS = 92;
const MAX_LATENCY_SECONDS = 7 * 24 * 3600; // beyond this a receipt is not a delivery-latency signal
const ROW_CAP = 100_000;

export interface PushReceiptGroup {
  kind: string;
  platform: 'android' | 'ios' | 'unknown' | 'all';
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
    const all = [...buckets.values()];
    const totals = all.reduce((t, { g }) => ({ sent: t.sent + g.sent, received: t.received + g.received, opened: t.opened + g.opened }), { sent: 0, received: 0, opened: 0 });
    return { from: start, to: end, totals, groups: suppressSmallCells(all) };
  }
}

/** Groups with fewer sends than this are merged so a small cell cannot point at one family member. */
export const MIN_REPORT_CELL = 5;

/**
 * Builds the report rows. Groups below MIN_REPORT_CELL sends are merged into one
 * { kind: 'other', platform: 'all' } row; if even that merged row is below the threshold it is
 * left out (its counts stay in the totals).
 */
export function suppressSmallCells(buckets: Array<{ g: PushReceiptGroup; lat: number[] }>, minCell = MIN_REPORT_CELL): PushReceiptGroup[] {
  const finish = ({ g, lat }: { g: PushReceiptGroup; lat: number[] }): PushReceiptGroup => {
    const sorted = [...lat].sort((x, y) => x - y);
    return { ...g, p50Seconds: percentile(sorted, 0.5), p90Seconds: percentile(sorted, 0.9), p95Seconds: percentile(sorted, 0.95) };
  };
  const big = buckets.filter((b) => b.g.sent >= minCell);
  const small = buckets.filter((b) => b.g.sent < minCell);
  const rows = big.map(finish).sort((a, b) => (a.kind + a.platform).localeCompare(b.kind + b.platform));
  if (small.length) {
    const merged = small.reduce(
      (m, { g, lat }) => ({ g: { ...m.g, sent: m.g.sent + g.sent, received: m.g.received + g.received, opened: m.g.opened + g.opened }, lat: m.lat.concat(lat) }),
      { g: { kind: 'other', platform: 'all', sent: 0, received: 0, opened: 0, p50Seconds: null, p90Seconds: null, p95Seconds: null } as PushReceiptGroup, lat: [] as number[] },
    );
    if (merged.g.sent >= minCell) rows.push(finish(merged));
  }
  return rows;
}
