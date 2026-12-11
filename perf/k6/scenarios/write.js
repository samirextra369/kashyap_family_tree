// Write scenario: event preview + create (organizers), RSVP, chat send with clientMessageId.
// Latency target: write p95 <= 800 ms (01 section 7). Events are tagged "(Fictional) k6" in the title.
import { sleep } from 'k6';
import { THRESHOLDS, scenario, withAbort, ORGANIZERS, MEMBERS, ACCOUNTS } from '../lib/config.js';
import { accountForVu, get, post, uuid, nptDate } from '../lib/http.js';

export const options = {
  scenarios: { write: scenario('writeJourney', 'http') },
  thresholds: withAbort({
    write_latency: THRESHOLDS.write_latency, read_latency: THRESHOLDS.read_latency,
    server_errors: THRESHOLDS.server_errors, rate_limited: THRESHOLDS.rate_limited,
  }),
};

// Organizers create one event each; members RSVP to the first organizer event listed for them.
export function writeJourney() {
  const organizer = ORGANIZERS.length > 0 && __VU % 5 === 0; // roughly 1 in 5 VUs, only if organizers exist
  const a = organizer ? ORGANIZERS[(__VU / 5) % ORGANIZERS.length | 0] : accountForVu(MEMBERS.length ? MEMBERS : ACCOUNTS);

  if (organizer) {
    const preview = post(a, '/calendar/events/preview', { audienceScope: 'FAMILY' }, 'POST /calendar/events/preview');
    if (preview.status === 201) {
      const body = preview.json();
      post(a, '/calendar/events', {
        title: 'Goth Puja (Fictional) k6',
        eventType: 'KUL_PUJA',
        audienceScope: 'FAMILY',
        audienceSelection: body.selection,
        audiencePreviewId: body.previewId,
        startsAt: new Date(`${nptDate(3)}T10:00:00+05:45`).toISOString(),
      }, 'POST /calendar/events');
    }
  } else {
    const list = get(a, '/calendar/events', 'GET /calendar/events (for RSVP)');
    const events = list.status === 200 ? list.json() : [];
    if (Array.isArray(events) && events.length > 0) {
      const ev = events[__ITER % events.length];
      post(a, '/calendar/events/' + ev.id + '/rsvp', { response: ['YES', 'MAYBE', 'NO'][__ITER % 3] }, 'POST /calendar/events/:id/rsvp');
    }
    const convs = get(a, '/chat/conversations', 'GET /chat/conversations');
    const list2 = convs.status === 200 ? convs.json() : [];
    if (Array.isArray(list2) && list2.length > 0) {
      // A fresh clientMessageId per message; retry of the same id must be idempotent (not exercised here).
      post(a, '/chat/conversations/' + list2[0].id + '/messages',
        { content: 'k6 fictional message ' + __ITER, clientMessageId: uuid() }, 'POST /chat/conversations/:id/messages');
    }
  }
  sleep(2 + Math.random() * 3);
}
