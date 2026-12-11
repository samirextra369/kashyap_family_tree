// Shared k6 configuration. Everything comes from env; nothing is hard-coded.
//   K6_BASE_URL      API origin, e.g. https://api.staging.example (no trailing slash)
//   K6_TOKENS_FILE   path to a local, gitignored JSON file (see perf/k6/README.md)
//   K6_PROFILE       smoke (default) | load | stress
//   K6_ALLOW_LOAD    must be "1" for load or stress
import { SharedArray } from 'k6/data';

export const BASE_URL = (__ENV.K6_BASE_URL || '').replace(/\/+$/, '');
export const WS_URL = BASE_URL.replace(/^http/, 'ws') + '/chat/socket';
export const PROFILE = (__ENV.K6_PROFILE || 'smoke').toLowerCase();

if (!BASE_URL) throw new Error('K6_BASE_URL is required');
if (!['smoke', 'load', 'stress'].includes(PROFILE)) throw new Error('K6_PROFILE must be smoke, load or stress');
if (PROFILE !== 'smoke' && __ENV.K6_ALLOW_LOAD !== '1') {
  throw new Error('K6_PROFILE=' + PROFILE + ' needs K6_ALLOW_LOAD=1 (staging budget guard, docs/redesign/11-Operations.md)');
}

const tokensFile = __ENV.K6_TOKENS_FILE;
if (!tokensFile) throw new Error('K6_TOKENS_FILE is required');

// Entries: { "token": "<access token>", "personId": "<uuid>", "role": "member" | "organizer" }
export const ACCOUNTS = new SharedArray('accounts', () => JSON.parse(open(tokensFile)));
export const ORGANIZERS = ACCOUNTS.filter((a) => a.role === 'organizer');
export const MEMBERS = ACCOUNTS.filter((a) => a.role !== 'organizer');

// NFR sources: docs/redesign/01-Product-Requirements.md section 7.
//  - read p95 <= 500 ms, write p95 <= 800 ms (frozen NFR, unchanged by the re-baseline).
//  - availability 99.5% monthly (proposed GA commitment) -> error budget 0.5%.
//  - p99 is NOT specified in 01 section 7: the defaults below are assumptions, override via env.
const num = (k, d) => (__ENV[k] ? Number(__ENV[k]) : d);
export const THRESHOLDS = {
  read_latency: ['p(95)<' + num('K6_READ_P95_MS', 500), 'p(99)<' + num('K6_READ_P99_MS', 1000)],
  write_latency: ['p(95)<' + num('K6_WRITE_P95_MS', 800), 'p(99)<' + num('K6_WRITE_P99_MS', 1600)],
  // 5xx and network failures only. 429 is counted separately (per-IP throttle, see README).
  server_errors: ['rate<' + num('K6_ERROR_RATE', 0.005)],
  rate_limited: ['rate<' + num('K6_RATE_LIMITED_MAX', 0.01)],
};

// Pilot target: 50 users (01 section 7). GA commitment: 1,000 WebSockets, proven with 2x headroom.
export const LOAD_VUS = num('K6_LOAD_VUS', 50);
export const STRESS_MAX_VUS = num('K6_STRESS_MAX_VUS', 200);
export const WS_LOAD_CONNECTIONS = num('K6_WS_CONNECTIONS', 1000);

/** Executor settings for the chosen profile. `kind` is "http" or "ws". */
export function scenario(name, kind) {
  if (PROFILE === 'smoke') {
    return { executor: 'constant-vus', vus: 2, duration: __ENV.K6_SMOKE_DURATION || '1m', exec: name };
  }
  const peak = kind === 'ws' ? WS_LOAD_CONNECTIONS : LOAD_VUS;
  if (PROFILE === 'load') {
    return {
      executor: 'ramping-vus', exec: name, startVUs: 0, gracefulRampDown: '30s',
      stages: [
        { duration: '2m', target: peak },
        { duration: __ENV.K6_LOAD_DURATION || '8m', target: peak },
        { duration: '1m', target: 0 },
      ],
    };
  }
  const top = kind === 'ws' ? WS_LOAD_CONNECTIONS * 2 : STRESS_MAX_VUS;
  return {
    executor: 'ramping-vus', exec: name, startVUs: 0, gracefulRampDown: '30s',
    stages: [0.25, 0.5, 0.75, 1].map((f) => ({ duration: '2m', target: Math.round(top * f) }))
      .concat([{ duration: '1m', target: 0 }]),
  };
}

/** Stress aborts as soon as a threshold breaks; other profiles run to the end. */
export function withAbort(thresholds) {
  if (PROFILE !== 'stress') return thresholds;
  const out = {};
  for (const k of Object.keys(thresholds)) {
    out[k] = thresholds[k].map((t) => ({ threshold: t, abortOnFail: true, delayAbortEval: '30s' }));
  }
  return out;
}
