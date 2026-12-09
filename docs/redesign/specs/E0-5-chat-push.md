# Spec E0-5 · Chat push instead of polling

Owner: Claude Sonnet (builder). Supervisor: Claude Code (Opus). Lane: platform/chat.
Refs: 13 §8 (A-1, capacity), MSG-02/05/06, NFR-PERF-005 (send→receive p95 ≤ 2 s).

## Problem
`ChatGateway.connect()` (`services/api/src/modules/chat/chat.gateway.ts`) runs `snapshot()` every **1.5 s per open socket**. Each call re-verifies the JWT, re-validates the user, reads up to 100 messages with receipt subqueries, and reads the typing hash. 1,000 idle sockets make about 1,300 DB queries per second. The API also cannot scale beyond one instance for chat, because each instance only sees its own sockets' polling.

## Goal
Sockets receive updates **when something changes**, across any number of API instances, with authorization still enforced per viewer. Idle sockets cost no DB queries apart from a slow safety resync.

## Non-goals
- **No wire-protocol change.** Clients keep receiving the same `{type:'snapshot', conversationId, messages, typingUserIds}` frame with the same shape, plus `authenticated` and `pong`. The mobile app (Flutter) cannot be tested locally, so the protocol must not change. Delta frames are a later story.
- No change to REST endpoints, schema, or `ChatService` read queries.

## Design
1. **Change signals over Redis pub/sub, never content.**
   - Channel: `chat:<DB_NAME>:conv:<conversationId>`. Use the same `DB_NAME` prefix the typing keys use, so disposable test databases stay isolated.
   - Payload: `{"k":"message"|"receipt"|"typing"|"membership"|"conversation","seq"?:number}`.
   - **Never publish message text, user names or tokens.** Each socket fetches through `ChatService` as its own viewer, so `history_from_sequence`, removal and blocking rules still apply.
2. **Publish after commit only.** Add a small `ChatEvents` publisher (`chat-events.ts`) that `ChatService` and the gateway call:
   - `send`, `edit`/`delete` if they exist, `delivered`, `read`: publish once the transaction has committed. If `send` runs inside a caller's `transactionClient`, the caller must publish after its own commit. Find those callers (`grep "send(" across modules`) and handle them. Never publish inside an open transaction.
   - typing frames: replace the HSET-then-poll pattern with HSET (keep it, for the snapshot's `typingUserIds`) plus publish `typing`.
   - participant leave, removal and role change, and conversation archive or delete: publish `membership`.
3. **One subscriber connection per process.**
   - `ChatEventsSubscriber` uses `redis.getClient().duplicate()` with `psubscribe('chat:<DB_NAME>:conv:*')` and keeps `Map<conversationId, Set<SocketState>>`.
   - A socket registers on `subscribe` and unregisters on `close` or on switching conversation.
4. **Coalesce per socket.** On an event, mark the socket dirty and run its existing `snapshot()` after **≤100 ms** (debounce). Keep the existing `busy` flag, so a burst of 50 messages produces at most about 2 snapshots per socket. If a snapshot is running, schedule exactly one more.
5. **Authorization re-check without polling.**
   - At authentication, schedule a timer for the access token's `exp`. When it fires, close with `4401 'Session expired'`, the same code as today.
   - On `membership` events, run `chat.access(conversation, user)`. On failure, close with `4403`, as today.
   - **Safety resync every 60 s** per socket (the current `snapshot()` path). This covers lost pub/sub messages, since Redis pub/sub is at-most-once, and server-side revocations without events. It replaces the 1.5 s interval.
6. **Degraded mode.** If Redis is not ready or the subscriber is disconnected, fall back to a **5 s** interval per socket and log `CHAT_PUSH_DEGRADED` once per transition (no PII). When Redis is back, return to event mode.
7. **Process roles.** The subscriber runs where the gateway runs (`ROLE=api` or `all`). The worker publishes nothing for chat.
8. Config through `APP_CONFIG` only. Add `CHAT_RESYNC_SECONDS` (default 60, range 15–600) and `CHAT_DEGRADED_POLL_SECONDS` (default 5, range 2–30) to `app-config.ts`, with validation and `.env.example` entries.

## Tests (all must fail on the old code where noted)
**Unit** (fake Redis or event emitter):
- A burst of 50 events gives ≤ 2 snapshots per socket (coalescing).
- A socket in another conversation receives 0 snapshots.
- Token `exp` closes the socket with 4401.
- A `membership` event plus failed `access()` closes the socket with 4403.
- Degraded fallback switches the interval, and recovery switches back.
- The published payload contains no text, names or tokens (assert the exact keys).

**Integration** (hosted, `scripts/test-integration-hosted.sh`, real Postgres plus `REDIS_URL`):
- **Two API instances.** Two `INestApplication`s share the same disposable DB and Redis, each listening on its own ephemeral port. Socket on A, message sent via HTTP to B: A receives a snapshot containing it in **< 2 s**. *(Old code: delivery depends on the 1.5 s poll; assert that no `snapshot` is sent during an idle 5 s window. This fails on the old code.)*
- Idle cost: with 3 sockets idle for 10 s and `CHAT_RESYNC_SECONDS=60`, `chat.messages` is called **0 times**. Spy on `ChatService.messages`.
- Removal on B closes A's socket with 4403 within 2 s.
- Typing on B shows in A's next snapshot `typingUserIds`.
- Read receipt on B updates A's snapshot.

Run `test/architecture` (ratchets) and `npx tsc -p tsconfig.strict.json`. No new `any`, and new files should be strict-clean.

## Done when
All tests above pass. The existing chat unit and integration specs still pass (`ls services/api/test | grep -i chat`). The wire protocol is byte-compatible. The hand-off includes measured send→receive latency from the two-instance test.
