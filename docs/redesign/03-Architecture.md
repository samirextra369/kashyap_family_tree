# 03 · System architecture

> **Code status (8 Dec 2026):** most of this architecture already exists in the repo under different names. Use the mapping in [13 §4](13-Codebase-Reconciliation.md#4-logical-model-docs-0206--physical-names-in-the-repo). The repo's own ADR-001…012 remain authoritative. The redesign ADRs 0004, 0007 and 0010 are the new decisions.

## 1. Principles

1. **Modular monolith.** One NestJS codebase with modules aligned to the bounded contexts in [02](02-Domain-Model.md). It runs as two processes: `api` (HTTP and WebSocket) and `worker` (jobs). There are no microservices until a measured need appears.
2. **Postgres is the source of truth for everything durable,** including the job queue and outbox. Redis holds only ephemeral data: OTP throttling, WebSocket fan-out across API replicas, and caches. Nothing in Redis needs a backup. It is still a **required** runtime dependency, because the OTP throttle lives there (G-20).
3. **The server decides.** Authorization, audience, visibility and capabilities are computed on the server. Clients render what they receive.
4. **Every side effect is durable before it is attempted.** Writes commit intents in the same transaction. Workers execute them idempotently.
5. **The same date logic runs on both sides.** The BS dataset and conversion code are generated from one source package for Dart and TypeScript.
6. **Cost-aware by default.** Staging must fit within USD 20/month.

## 2. Context (C4 level 1)

```
   Member (Android/iOS, Flutter) ─┐                    ┌─ Brevo (email OTP, pilot)
   Admin (web, Next.js) ──────────┼──HTTPS/WSS──▶ Bansawali Platform ──┼─ SMS gateway (GA, D-01)
                                  │                    ├─ FCM / APNs (push)
                                  │                    ├─ S3-compatible storage (private)
                                  │                    ├─ LiveKit (calls, R2)
                                  │                    └─ Error tracking / logs / metrics
```

## 3. Containers (C4 level 2)

| Container | Tech | Responsibility | Scales by |
|---|---|---|---|
| `mobile` | Flutter 3.x, Riverpod, go_router, drift (SQLite cache), dio | Member UI, offline cache, outbox for writes, bundled calendar dataset | n/a |
| `admin` | Next.js (App Router), server components, same OpenAPI SDK | Verifier, moderator, content and rules tooling. MFA-gated. | stateless |
| `api` | NestJS 11 (Express adapter), raw `pg` repositories, `ws` (as in the repo) | REST, WebSocket gateway, authz, validation | horizontal |
| `worker` | Same codebase, `WORKER=1` | Outbox relay, scheduled intents, push dispatch, media scan orchestration, rule cache rebuild, retention | horizontal (`SKIP LOCKED`) |
| `scanner` | ClamAV (`clamd`) sidecar | Virus scan for uploads | 1 |
| `postgres` | PostgreSQL 16 | Durable data, queue, audit | vertical, then read replica |
| `redis` | Redis 7 (**required**: the code uses it for OTP throttling, G-20) | OTP throttle, WS pub/sub across API replicas | 1 |
| `object store` | S3 API (Cloudflare R2, Backblaze B2 or MinIO locally) | `quarantine/` and `private/` buckets | managed |

## 4. Module layout (backend)

> **Current vs target (8 Dec 2026).** The tree below groups the *bounded contexts* by domain. The repo actually has 17 Nest modules under `services/api/src/modules/` (auth, profile, genealogy, claims, change-requests, calendar, notifications, chat, community, cultural-rules, map, audit, admin-lookup, application-settings, branch-administration, genealogy-import, capabilities), plus `database/`, `media/`, `redis/`, `common/`, `health/` and `security/`. **Don't rename modules to match this tree.** Use it as the logical map. The internal per-module layout and the rules below are the **target**. They aren't enforced in the code yet (13 §8).

**Target layout inside each module:**

```
modules/<name>/
  <name>.module.ts
  index.ts            the only file other modules may import (services, types, events)
  api/                controllers and request/response schemas (zod, shared via packages/contracts)
  application/        one service per use case. Owns transactions.
  domain/             pure rules: policies, state machines, value objects. No I/O.
  infrastructure/     repositories (all SQL lives here) and external adapters
  jobs/               pollers and consumers. Started only when ROLE=worker.
common/               validation, errors, clock, typed config, pagination (no feature logic)
```

**Logical map of bounded contexts:**

```
services/api/src/
  platform/        config, logger, correlation-id, db (raw pg pool + repositories), outbox, jobs, capabilities, rate-limit
  identity/        otp, sessions, devices, accounts, roles, mfa
  profile/         profiles, visibility, preferences
  genealogy/       persons, edges, claims, invitations, link-requests, change-requests, duplicates, import
  kinship/         path-finder, rule-engine (nata), cache
  calendar/        dataset (generated), conversion, observances
  events/          events, revisions, audience, occurrences, rsvp, cards
  life/            birthdays, memorials
  rituals/         jutho/shraddha engine (flag-gated)
  notifications/   intents, dispatcher, inbox, preferences, push providers
  messaging/       conversations, messages, membership, ws-gateway, calls(livekit)
  community/       posts, comments, reels, reports, moderation
  media/           uploads, scan, derivatives, signed-reads
  cms/             cultural content lifecycle
  governance/      audit, evidence, config, admin queues
```

Module rules (**target**; groundwork G4 in 13 §8 adds the lint rule):

- A module exposes its public API through `index.ts`. Other modules import only that, never another module's repositories or internal services.
- `eslint-plugin-boundaries` enforces this in CI. New violations fail the build, and existing ones are listed in a baseline file that may only shrink.
- Cross-module reactions ("an edge was archived, so re-resolve audiences") go through the outbox or an in-process event, not a direct call into another module's internals.
- Every process starts as either `ROLE=api` (HTTP and WebSocket only) or `ROLE=worker` (pollers, dispatcher, media processing). Today everything runs in the API process (13 §8, A-5).

## 5. Key runtime flows

### 5.1 OTP → profile → link

```
App ──POST /auth/otp/request──▶ api ──(throttle in Redis/PG)──▶ OtpChannel(email|sms)
App ──POST /auth/otp/verify───▶ api: create/find Account, Session, refresh token family
App ──PUT  /me/profile────────▶ api: validate DOB (dataset), save Profile (state=unlinked)   ← user is done here
App ──POST /invitations/{token}/redeem──▶ tx{lock invite, checks, insert claim, audit} ──▶ linked
  or ─GET /me/family-suggestions──▶ candidate Persons (scored, privacy-minimal)
     ─POST /link-requests──▶ LinkRequest(proposed) + notification intents to counterpart
     ─POST /link-requests/{id}/accept (×2)──▶ tx{recheck invariants, insert edge(trust=mutual_consent), audit, enqueue sample}
```

### 5.2 Publish → announcement → event-day reminder

```
POST /events/{id}/publish  (Idempotency-Key)
  tx:
    event.status = published, revision = n
    audience_snapshot ← resolve(audience_rule, verified graph @ now)   -- stored rows
    occurrence(s) ← from FlexibleDate
    intents ← for each recipient × {announcement@now, reminder@occurrence 08:00 NPT} × channels
    outbox ← EventPublished
  commit
worker (every 5 s, FOR UPDATE SKIP LOCKED, due intents):
    load intent → fence(revision, status) → EligibilityPort.check(recipient, event)
    → preferences/quiet-hours → render privacy-safe payload → provider.send
    → record delivery(provider_msg_id) | retry with backoff (1m, 5m, 30m, 2h) | dead
```

Same-day publish: if the occurrence date is today in NPT, the reminder intent is created with `coalesced_into = announcement`. The push uses the "today" template and no second push is sent. The in-app inbox still shows the "Today" badge on the day.

### 5.3 Media

```
POST /media/uploads {purpose, mime, size, sha256} → {uploadId, presigned PUT to quarantine/, expires 10m}
client PUT → POST /media/uploads/{id}/complete
worker: HEAD+checksum → clamd scan → sniff magic bytes → derivatives (images) → copy to private/ → state=available
GET /media/{id} → authz(owner entity) → 302 to signed URL (TTL 5 min)
```

The profile photo is committed only when the new object reaches `available`. The previous object is retained for 30 days.

### 5.4 Chat realtime

- WebSocket handshake carries the access JWT. The server re-authorizes every `subscribe(conversationId)`.
- Messages are written to Postgres first, with a per-conversation monotonic `seq`, then fanned out over Redis pub/sub (or in-process with a single replica).
- Client sends include `clientMsgId`, and a unique key on (conversation, sender, clientMsgId) gives idempotency.
- On reconnect: `GET /conversations/{id}/messages?afterSeq=…`.
- A membership change publishes `membership.revoked`. The gateway force-unsubscribes that socket at once.

## 6. Cross-cutting concerns

| Concern | Design |
|---|---|
| Correlation | `X-Request-Id` is accepted or generated. It propagates to logs, audit, outbox and push payload metadata. |
| Idempotency | An `Idempotency-Key` header is required on non-idempotent POSTs (publish, redeem, accept, RSVP, send). Results are stored for 24 h in `idempotency_record`. |
| Authorization | Policy functions per resource (`can(actor, action, resource)`), backed by a role-scope table. Field visibility is applied by a serializer layer, never in controllers. |
| Capabilities | `GET /capabilities` is computed from config, the user's role and cohort, and the platform version. The client caches it with an ETag. See [ADR-0010](adr/0010-server-driven-capabilities.md). |
| Versioning | **No URL prefix** (G-19). Shipped builds already call unprefixed paths (`/calendar`, `/community/reels`, `/capabilities`), so the current path set *is* v1. Only additive changes are allowed. A breaking change gets a new path under `/v2/...`, and the old path is served alongside it for at least one store release. The `Min-App-Version` response header lets the server force-upgrade unsupported clients. |
| Time | Store `timestamptz` in UTC. Every family-date computation uses `Asia/Kathmandu`. Tests inject a clock. |
| Observability | pino JSON logs, OpenTelemetry traces, Prometheus metrics (`intent_lag_seconds`, `dispatch_total{result}`, `ws_connections`), Sentry for API, admin and mobile. **Backend (G-23):** Grafana Cloud free tier (metrics, logs and traces) through Grafana Alloy on the VM, which costs USD 0 within the free limits. Alerts go to the on-call contact named in the RACI (doc 17), by email plus a team chat webhook. |

## 7. Deployment topology

| Env | Footprint | Notes |
|---|---|---|
| local | docker compose: postgres, redis, minio, clamav, mailpit, api, worker, admin | Fictional seed data |
| staging (≤ USD 20/mo) | 1 VM, 8 GB (api, worker, clamd, redis, caddy TLS; G-21) + managed Postgres free or lowest tier + R2 or B2 + Brevo free tier | Separate origins `api.staging…` and `admin.staging…`. Fictional data only. |
| production | 2+ api, 1+ worker, managed Postgres with PITR (RPO 15 min), Redis, object store with versioning, CDN for signed media | Infrastructure as code (Terraform). Blue-green API deploys. |

## 8. Architecture decision records

| ADR | Decision |
|---|---|
| [0001](adr/0001-modular-monolith.md) | Modular monolith with separate api and worker processes |
| [0002](adr/0002-account-person-separation.md) | Account, Profile and Person are separate entities |
| [0003](adr/0003-graph-in-postgres.md) | Genealogy graph in Postgres (adjacency plus recursive CTE and a kinship cache), no graph DB |
| [0004](adr/0004-linking-trust-model.md) | Three linking paths with explicit trust levels |
| [0005](adr/0005-postgres-outbox-and-jobs.md) | Transactional outbox and job queue in Postgres |
| [0006](adr/0006-native-bs-calendar-dataset.md) | Native BS calendar from one versioned dataset shared by Dart and TS |
| [0007](adr/0007-audience-snapshot-plus-recheck.md) | Audience snapshot at publish, eligibility rechecked at send |
| [0008](adr/0008-rules-as-versioned-data.md) | Nata/Saino, Jutho and observances as versioned, approved data |
| [0009](adr/0009-otp-channel-abstraction.md) | OTP channel abstraction (email for the pilot, SMS for GA) |
| [0010](adr/0010-server-driven-capabilities.md) | Server-driven capabilities replace compile-time feature flags |
| [0011](adr/0011-media-quarantine-pipeline.md) | Quarantine → scan → promote media pipeline with signed reads |
