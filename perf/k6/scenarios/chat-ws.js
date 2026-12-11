// WebSocket chat scenario against GET /chat/socket (services/api/src/modules/chat/chat.gateway.ts).
// Protocol: send {type:"auth",token} within 5 s -> {type:"authenticated"}; send
// {type:"subscribe",conversationId} -> {type:"snapshot",...}. Max 20 frames/s, 16 KB frames.
// 01 section 7: 1,000 concurrent WebSockets (GA commitment). The gateway currently caps at 500 per
// process (chat.gateway.ts), so load runs above 500 need two API processes: see README.
import http from 'k6/http';
import ws from 'k6/ws';
import { check, sleep } from 'k6';
import { Trend, Rate } from 'k6/metrics';
import { BASE_URL, WS_URL, scenario, withAbort } from '../lib/config.js';
import { accountForVu, authHeaders } from '../lib/http.js';

const wsConnect = new Trend('ws_auth_latency', true);
const wsErrors = new Rate('ws_errors');

export const options = {
  scenarios: { chat_ws: scenario('chatSocket', 'ws') },
  thresholds: withAbort({
    ws_auth_latency: ['p(95)<' + (__ENV.K6_WS_AUTH_P95_MS || 800)], // assumption: write-class budget
    ws_errors: ['rate<' + (__ENV.K6_ERROR_RATE || 0.005)],
  }),
};

export function chatSocket() {
  const a = accountForVu();
  const convs = http.get(BASE_URL + '/chat/conversations', { headers: authHeaders(a), tags: { name: 'GET /chat/conversations' } });
  const list = convs.status === 200 ? convs.json() : [];
  if (!Array.isArray(list) || list.length === 0) { sleep(5); return; }
  const conversationId = list[0].id;
  const holdMs = Number(__ENV.K6_WS_HOLD_SECONDS || 30) * 1000;

  let started = 0;
  let authenticated = false;
  const res = ws.connect(WS_URL, {}, (socket) => {
    socket.on('open', () => { started = Date.now(); socket.send(JSON.stringify({ type: 'auth', token: a.token })); });
    socket.on('message', (raw) => {
      const msg = JSON.parse(raw);
      if (msg.type === 'authenticated') {
        authenticated = true;
        wsConnect.add(Date.now() - started);
        socket.send(JSON.stringify({ type: 'subscribe', conversationId }));
      }
    });
    socket.on('error', () => wsErrors.add(true));
    socket.setTimeout(() => socket.close(), holdMs);
  });
  wsErrors.add(!(res && res.status === 101 && authenticated));
  check(res, { 'ws upgraded (101)': (r) => r && r.status === 101 });
}
