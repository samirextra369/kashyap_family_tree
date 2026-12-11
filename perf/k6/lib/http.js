import http from 'k6/http';
import { check } from 'k6';
import { Trend, Rate } from 'k6/metrics';
import { BASE_URL, ACCOUNTS } from './config.js';

export const readLatency = new Trend('read_latency', true);
export const writeLatency = new Trend('write_latency', true);
export const serverErrors = new Rate('server_errors');
export const rateLimited = new Rate('rate_limited');

/** One account per VU, stable across iterations. */
export function accountForVu(pool) {
  const list = pool && pool.length ? pool : ACCOUNTS;
  return list[(__VU - 1) % list.length];
}

export function authHeaders(account) {
  return { Authorization: 'Bearer ' + account.token, 'Content-Type': 'application/json' };
}

function record(res, trend, name, okStatuses) {
  trend.add(res.timings.duration, { name });
  rateLimited.add(res.status === 429);
  // Status 0 is a network failure. 4xx other than 429 are functional bugs and fail the check.
  serverErrors.add(res.status === 0 || res.status >= 500);
  check(res, { [name + ' status ok']: (r) => okStatuses.includes(r.status) });
  return res;
}

export function get(account, path, name, ok) {
  const res = http.get(BASE_URL + path, { headers: authHeaders(account), tags: { name } });
  return record(res, readLatency, name, ok || [200]);
}

export function post(account, path, body, name, ok) {
  const res = http.post(BASE_URL + path, JSON.stringify(body || {}), { headers: authHeaders(account), tags: { name } });
  return record(res, writeLatency, name, ok || [200, 201]);
}

export function uuid() {
  const h = '0123456789abcdef';
  let s = '';
  for (let i = 0; i < 36; i++) {
    if (i === 8 || i === 13 || i === 18 || i === 23) s += '-';
    else if (i === 14) s += '4';
    else if (i === 19) s += h[8 + Math.floor(Math.random() * 4)];
    else s += h[Math.floor(Math.random() * 16)];
  }
  return s;
}

/** Today in Asia/Kathmandu (UTC+05:45), YYYY-MM-DD. */
export function nptDate(offsetDays) {
  return new Date(Date.now() + (5 * 60 + 45) * 60000 + (offsetDays || 0) * 86400000).toISOString().slice(0, 10);
}
