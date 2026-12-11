// Read-heavy scenario: /me, tree, person with relatives, calendar list and period, inbox, community feed.
// Latency target: read p95 <= 500 ms (01 section 7).
import { sleep } from 'k6';
import { THRESHOLDS, scenario, withAbort } from '../lib/config.js';
import { accountForVu, get, nptDate } from '../lib/http.js';

export const options = {
  scenarios: { read: scenario('readJourney', 'http') },
  thresholds: withAbort({
    read_latency: THRESHOLDS.read_latency, server_errors: THRESHOLDS.server_errors, rate_limited: THRESHOLDS.rate_limited,
  }),
};

export function readJourney() {
  const a = accountForVu();
  get(a, '/me', 'GET /me');
  if (a.personId) {
    get(a, '/genealogy/people/' + a.personId, 'GET /genealogy/people/:id');
    get(a, '/genealogy/people/' + a.personId + '/tree', 'GET /genealogy/people/:id/tree');
  }
  get(a, '/calendar/period?source=AD&view=DAY&date=' + nptDate(0), 'GET /calendar/period');
  get(a, '/calendar/events', 'GET /calendar/events');
  get(a, '/notifications?limit=20', 'GET /notifications');
  get(a, '/chat/conversations', 'GET /chat/conversations');
  get(a, '/community/posts?page=1', 'GET /community/posts');
  sleep(1 + Math.random() * 2); // think time
}
