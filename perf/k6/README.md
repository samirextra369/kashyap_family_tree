# k6 load tests (story H-1, doc 10 Stage F)

Dependency-free k6 scripts for the API, meant for **staging** with **fictional accounts only**.
No application code or server endpoint was added for them.

## Install k6

k6 is a standalone binary (not an npm package, so the pnpm lockfile is untouched): https://grafana.com/docs/k6/latest/set-up/install-k6/

## Files

| File | Purpose |
|---|---|
| `lib/config.js` | env config, thresholds, profile to executor mapping |
| `lib/http.js` | authenticated GET/POST helpers, metrics (`read_latency`, `write_latency`, `server_errors`, `rate_limited`) |
| `scenarios/read.js` | `/me`, person + relatives, tree, calendar period and list, inbox, chat list, community feed |
| `scenarios/write.js` | event preview + create (organizer accounts), RSVP, chat send with a fresh `clientMessageId` |
| `scenarios/chat-ws.js` | WebSocket `/chat/socket`: `auth` then `subscribe`, hold, close |

## Environment

| Variable | Meaning |
|---|---|
| `K6_BASE_URL` | API origin, e.g. `https://api.staging.example` (required) |
| `K6_TOKENS_FILE` | path to a **local, gitignored** JSON file (required) |
| `K6_PROFILE` | `smoke` (default), `load`, `stress` |
| `K6_ALLOW_LOAD=1` | required for `load` and `stress` (budget guard) |
| `K6_LOAD_VUS` (50), `K6_STRESS_MAX_VUS` (200), `K6_WS_CONNECTIONS` (1000), `K6_LOAD_DURATION` (8m), `K6_SMOKE_DURATION` (1m), `K6_WS_HOLD_SECONDS` (30) | tuning |
| `K6_READ_P95_MS`, `K6_READ_P99_MS`, `K6_WRITE_P95_MS`, `K6_WRITE_P99_MS`, `K6_ERROR_RATE`, `K6_RATE_LIMITED_MAX` | threshold overrides |

Tokens file shape (keep it under `perf/k6/`, patterns `tokens*.json` are gitignored):

```json
[
  { "token": "<access token>", "personId": "<person uuid>", "role": "organizer" },
  { "token": "<access token>", "personId": "<person uuid>", "role": "member" }
]
```

Use at least one `organizer` (can create events for the audience) and several `member` accounts that share a family, a calendar event and one chat conversation, so reads are not empty.

## Run

```bash
export K6_BASE_URL=https://api.staging.example
export K6_TOKENS_FILE=perf/k6/tokens.local.json

# smoke: 2 VUs, 1 minute, safe for the staging budget
k6 run perf/k6/scenarios/read.js        # or: pnpm perf:smoke
k6 run perf/k6/scenarios/write.js
k6 run perf/k6/scenarios/chat-ws.js

# load: ramp to 50 VUs (pilot size, 01 section 7), hold 8 min. Explicit opt-in only.
K6_PROFILE=load K6_ALLOW_LOAD=1 k6 run perf/k6/scenarios/read.js

# stress: ramp 25/50/75/100% of K6_STRESS_MAX_VUS and abort on the first broken threshold
K6_PROFILE=stress K6_ALLOW_LOAD=1 k6 run perf/k6/scenarios/read.js

# GA-scale websocket proof (1,000 connections; stress goes to 2,000 = 2x headroom)
K6_PROFILE=load K6_ALLOW_LOAD=1 K6_WS_CONNECTIONS=1000 k6 run perf/k6/scenarios/chat-ws.js
```

## Thresholds and sources

From `docs/redesign/01-Product-Requirements.md` section 7:

| Threshold | Value | Source |
|---|---|---|
| `read_latency` p95 | < 500 ms | "latency p95 <= 500 ms reads" (frozen, unchanged) |
| `write_latency` p95 | < 800 ms | "<= 800 ms writes" |
| `server_errors` | < 0.5% | derived from 99.5% monthly availability (proposed GA commitment) |
| WebSocket connections | 1,000 (2x headroom in stress) | "Concurrent WebSocket connections: 1,000" |
| 50 users | default load VUs | "R0 must meet the latency targets with 50 users on the staging footprint" |
| p99 (read < 1000 ms, write < 1600 ms) | **assumption** | not specified in 01 section 7; override via env |

## Things that will bite you (read before a load run)

1. **Per-IP throttle.** The API limits every HTTP route per IP (`THROTTLE_LIMIT`, default 300 per 60 s, `app-throttler.guard.ts`). One k6 host is one IP, so load above roughly 5 requests per second gets 429s. 429s are tracked in `rate_limited` and **excluded** from `server_errors`, and `rate_limited < 1%` fails the run. For load runs, raise `THROTTLE_LIMIT` on the staging API for the test window (an ops decision, not done here) and revert afterwards.
2. **Access tokens last 15 minutes** (`JWT_ACCESS_EXPIRY`). Mint tokens right before the run. The default load profile is 2 + 8 + 1 minutes so it fits; do not lengthen it without refreshing tokens. 401 responses show up as failed `status ok` checks.
3. **WebSocket cap.** `chat.gateway.ts` refuses upgrades above 500 sockets per process, so 1,000 needs two API processes or a raised cap. The staging VM (4 vCPU / 8 GB, 11-Operations section 1) is not sized for 1,000 sockets plus load; smoke is the budget-safe default.
4. **Data written.** The write scenario creates events titled "Goth Puja (Fictional) k6", RSVPs and chat messages. Run it only against staging with fictional cohorts, and clean up afterwards.
5. Browser `Origin` is not sent by k6, which matches native clients, so the gateway origin check passes.

## Creating fictional accounts and tokens on staging

No new endpoints are needed, and `POST /auth/dev/login` is **not available** on staging (it only works when `NODE_ENV` is `development` or `test`; staging must not run with `NODE_ENV=test`, 11-Operations).

- **Local or disposable stack (rehearsal):** run `pnpm --filter @kashyap/api seed:dev-family` with `NODE_ENV=development` and `DATABASE_URL` set (`services/api/scripts/seed-dev-family.ts`). It creates 10 fictional persons and 4 accounts (`*.fictional@example.test`). With `AUTH_DEV_LOGIN_ENABLED=true`, `POST /auth/dev/login {"email": "..."}` returns `accessToken`. Use the person ids from the seed output.
- **Staging:** use the pilot email OTP flow, which `test/r0-core-journey.integration.spec.ts` (steps 1 to 3) shows end to end: an admin issues an access invite (`POST /auth/access-invites`), the account requests an OTP (`POST /auth/email/request`), then verifies (`POST /auth/email/native/verify` with `otpSessionId` and `code`), which returns `accessToken`. Use fictional mailboxes you control (for example plus-addressed addresses on a test domain) and the staging Brevo budget (300/day). Complete onboarding (`POST /profile/onboarding`) and the link-request flow (`/genealogy/link-requests`) so each account has a Person, then create one event and one group chat (`POST /chat/conversations`) the accounts share.
- Write the tokens into `perf/k6/tokens.local.json` (gitignored). Never paste tokens into tickets or logs.
