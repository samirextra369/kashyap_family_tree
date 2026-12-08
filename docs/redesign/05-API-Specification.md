# 05 · API specification (v1)

The source of truth is the OpenAPI document generated from the NestJS controllers (Swagger UI at `/api/docs` in the code today). The Dart and TypeScript SDKs are generated from it in CI, and a contract-diff job blocks breaking changes. This document defines the conventions and the endpoint inventory. Paths are written exactly as the controllers serve them, **with no version prefix** (G-19, 03 §5 Versioning).

## 1. Conventions

| Topic | Rule |
|---|---|
| Base | `https://api.<env>.bansawali.app` (no version prefix; a future breaking change uses `/v2/...` alongside the old path) |
| Auth | `Authorization: Bearer <access JWT>` (15 min). Refresh through `/auth/refresh`. The admin web uses httpOnly SameSite=strict cookies plus a CSRF token. |
| Headers | `X-Request-Id` (echoed), `Idempotency-Key` (required where marked ⓘ), `Accept-Language: ne|en`, `X-App-Version` |
| Errors | RFC 9457 problem+json: `{type, title, status, code, detail, requestId, fields?}`. `code` is stable, for example `OTP_EXPIRED` or `INVITE_NOT_FOR_YOU`. Errors never reveal whether another account or Person exists. |
| Not found vs forbidden | A resource the caller may not see returns **404**, never 403, so its existence does not leak. |
| Pagination | Cursor-based: `?cursor=&limit=` (≤ 50) → `{items, nextCursor}`. Ordering is deterministic (`created_at desc, id desc`). |
| Dates | Family dates are FlexibleDate objects. Instants are ISO-8601 UTC. `localDate` fields are NPT `YYYY-MM-DD`. |
| Concurrency | Mutable resources return `ETag`. `PATCH` requires `If-Match`. A mismatch returns 412. |
| Rate limits | `429` with `Retry-After`. Limits are set per route class (OTP, search, invitation, message, post). |

## 2. Endpoint inventory

### 2.0 As built (HEAD `393a7ff`) — the authority for paths

The controllers already serve these route groups. **New endpoints go into the matching group.** The target tables below (§2.1 onward) describe behaviour. Where a target path differs from the built one, **the built path wins** and the target path is an alias at most.

| Group (controller prefix) | Routes (abridged) | Covers |
|---|---|---|
| `auth` | `otp/request`, `otp/verify`, `refresh`, `native/verify`, `native/refresh`, `logout`, `logout-all`, `me`, `roles/assign`, `roles/revoke` | Phone OTP, sessions, roles. Three `test-*` routes return 404 unless `NODE_ENV=test`. **Staging and production must never set `NODE_ENV=test`, and the deploy health check asserts it.** |
| `auth/email` | `request`, `verify`, `native/verify`, `link/request`, `link/verify` | Email OTP (pilot), linking an email to an account |
| `auth/mfa` | `status`, `enroll`, `confirm`, `verify`, `recover`, `replace/*`, `recovery-codes/renew` | Admin TOTP |
| `auth/sessions` | list, `:id/revoke` | IAM-03 |
| `me` = `profile` | `onboarding`, `privacy`, `preferences`, `photo`, `media/*`, `sessions`, `policies`, `policies/acknowledgements`, `delete-challenge`, `delete`, `retention/review`, `claim-evidence` | PRF-*, PRIV-01, PRF-09 |
| `genealogy` | `search`, `people/:id`, `people/:id/tree`, `branches`, `people` (create), `people/:id/parents`, `people/:id/spouses`, `people/:id/archive`, `duplicates/*`, `export` | GEN-*, SRCH-01, GEN-13 |
| `person-invitations` | create, `redeem`, `:id/revoke`, `person/:personId` | GEN-05 |
| `claims` | create, `mine`, `:id`, `correction-request`, `resubmit`, `tier1-review`, `tier2-review`, `escalate`, `withdraw`, `dispute*` | GEN-07 claims |
| `change-requests` | create, list, `:id`, `evidence`, `correction-request`, `resubmit`, `escalate`, `review` | GEN-07 changes |
| `calendar` | `period`, `browse`, `invitees`, `events/preview`, `events/creation-resolution`, `events/:id` (get, patch), `events/:id/cancel`, `events/:id/history`, `events/:id/rsvp` | CAL-*, EVT-* |
| `calendar/recurrences` | list, create, `:id/decisions`, `:id/preview` | Birthdays and annual events |
| `notifications` | list, `:id/read`, `:id/unread`, `read-all`, `preferences`, `follows` | NTF-01/02/07 |
| `notifications/broadcasts` | list, `eligible-members`, `preview`, create | NTF-08 |
| `notifications/push-registration` | put, get, delete | IAM-04 |
| `chat` | `conversations` (list, create, get, patch, join, leave, block, owner, members), `messages` (list, send, delete, delivered, read, report), `attachments`, `call`, `event-organizers/:eventId`, `reports` | MSG-*, CALL-*, part of EVT-10 |
| `community` | `posts` (CRUD, like, comments, flag, moderate, appeal, revisions, media, sharing), `reels`, `reels/:id/video` | COM-*, REEL-* |
| `cultural/content` | `published`, `documents` (+ revisions, approver, transition, history) | CMS-* |
| `cultural` | `rule-proposals/*`, `rulesets`, `kinship/lookup`, `marriage/eligibility`, `jutho/calculate`, `tithi/calculate`, `articles` | KIN-*, RIT-* (flag-gated) |
| `map` | `households`, `clusters`, `mine`, `review-queue` | MAP-01 (R2 surface) |
| `capabilities` | get | ADR-0010 |
| `admin/*` | `branches`, `genealogy-imports` (dry runs, erase payload), `lookup`, `settings` (+ history) | ADM-* |
| `audit` | list, `dashboard`, `integrity`, `delivery/*` (push journal, recovery) | AUD-01, ADM-08 |

### 2.0.1 Missing endpoints (G-25)

These are needed by the requirements but **not served** at `393a7ff`. Paths follow the as-built groups.

| Endpoint | Purpose | Requirement | Phase | Backlog |
|---|---|---|---|---|
| `POST /auth/access-invites` · `GET /auth/access-invites/mine` · `POST /auth/access-invites/:id/revoke` | Access invites (sign-in allowlist) | IAM-09 | R0 | E1-3 |
| `GET /genealogy/family-suggestions` | Find my family, scoped (doc 15 §7) | GEN-06 | R0 | E3-2 |
| `POST /genealogy/link-requests` · `GET /genealogy/link-requests/mine` · `POST …/:id/accept` · `/decline` · `/withdraw` | Mutual consent | GEN-06 | R0 | E3-3 |
| `GET /admin/link-samples` · `POST /admin/link-samples/:id/decision {keep, revert, reason}` | Post-hoc sample queue | GEN-06, G-13 | R0 | E3-5 |
| `GET /calendar/events/:id/roster` | Individual roster (organizer only) | EVT-07 | R0 | E4-1 |
| `POST /calendar/events/:id/rsvp` with `{onBehalfOfPersonId}` | Proxy RSVP | EVT-12 | R0 | E4-4 |
| `POST /calendar/events/:id/share {conversationId}` | Event card into chat | EVT-10 | R0 | E4-2 |
| `POST /calendar/events/:id/group` | Create event group | EVT-10 | R0 | E4-3 |
| `POST /notifications/:intentId/received` | Device receipt, separate from dispatch evidence (06 §6) | NTF, 09 | R0 | E5-5 |
| `GET /calendar/dataset?since=` | Signed runtime dataset download (06 §1) | CAL-02 | R1 | — |
| `GET /genealogy/people/:id/path` | Kinship path explanation | KIN-04 | R1 | — |
| `POST /me/export` · `GET /me/export/:id` | Subject access export (doc 19 §3) | PRIV, A-10 | R1 | — |
| `POST /genealogy/people/:id/guardians` · `DELETE …/:guardianId` | Guardians | PRF-10 | R1 | — |
| `POST /admin/genealogy-imports/:id/promote` · `/rollback` | Import promotion | GEN-14 | R1 | — |
| `GET /community/posts/:id/reactions` and a reaction type per D-09 | Reactions (a `like` toggle exists) | COM-03 | R1 | — |
| `POST /privacy/removal-requests` (public web form) | Removal of a living non-user's Person | doc 19 §3 | R1 | — |

### 2.1 Target behaviour by area

> The tables below were written before the code was reconciled. Read their paths as **behaviour descriptions**: `/persons/{id}` means `genealogy/people/:id`, `/invitations` means `person-invitations`, `/me/profile` means the `me` group, `/conversations` means `chat/conversations`.

### Identity

| Method and path | ⓘ | Purpose | Notable errors |
|---|---|---|---|
| POST `/auth/otp/request` `{channel, destination}` | | Start a challenge. The response is always 202 with a generic message. | 429 |
| POST `/auth/otp/verify` `{destination, code, device}` | | Returns `{accessToken, refreshToken, account, isNew}` | `OTP_INVALID`, `OTP_EXPIRED`, `OTP_LOCKED`, `NOT_INVITED` (pilot) |
| POST `/auth/refresh` | | Rotate. Reuse revokes the whole family. | `SESSION_REVOKED` |
| POST `/auth/logout` · `/auth/logout-all` | | | |
| GET `/auth/me` · GET `/auth/sessions` · DELETE `/auth/sessions/{id}` | | | |
| POST `/admin/auth/mfa/verify` | | Raises the session to privileged | `MFA_REQUIRED` |
| GET `/capabilities` | | `{features:{reels:true,calls:false,…}, minAppVersion, calendarDatasetVersion}` | |

### Profile

| Method and path | ⓘ | Purpose |
|---|---|---|
| GET `/me/profile` · PUT `/me/profile` | ✓ | Create or replace a self-reported profile. Validates the DOB. Returns `linkState`. |
| PATCH `/me/profile/visibility` | | Set visibility per field |
| PUT `/me/profile/photo` `{mediaId}` | ✓ | Commit an avatar (media must be `available`) |
| GET/PUT `/me/preferences` | | Notification, language and privacy preferences |
| POST `/me/deletion-request` | ✓ | Requires recent re-authentication |

### Genealogy and linking

| Method and path | ⓘ | Purpose |
|---|---|---|
| GET `/persons/{id}` | | Visibility-filtered Person, including `relationToViewer` |
| GET `/persons/{id}/neighbourhood?depth=2` | | Tree context for progressive loading |
| GET `/persons/search?q=&branch=&generation=&lifeStatus=` | | Permitted fields only |
| GET `/me/family-suggestions` | | Candidates from parent-name and DOB hints. Shows only display name, generation and branch; never the private inputs that produced the match. |
| POST `/invitations` `{personId, recipient}` | ✓ | Issuer role or verified close relative. Returns a share link once. |
| POST `/invitations/{token}/redeem` | ✓ | Atomic claim. Errors: `INVITE_NOT_FOR_YOU`, `INVITE_EXPIRED`, `INVITE_USED`, `PERSON_ALREADY_CLAIMED`, `CLAIM_CONFLICT` |
| DELETE `/invitations/{id}` | | Revoke |
| POST `/link-requests` `{myRole:'child'|'parent', counterpartPersonId}` | ✓ | Propose a parent–child link |
| GET `/me/link-requests` | | Inbox, including the proposed direction ("This is my father") |
| POST `/link-requests/{id}/accept` · `/decline` · `/withdraw` | ✓ | Errors: `LINK_CONFLICT` (returns `needs_review`), `CYCLE`, `TOO_MANY_PARENTS` |
| POST `/change-requests` `{type, subjectPersonId?, payload, evidenceIds[]}` | ✓ | Claim, add a relative, correct, record a death, create a memorial |
| GET `/me/change-requests` · POST `/change-requests/{id}/resubmit` · `/withdraw` | | |

### Calendar and events

| Method and path | ⓘ | Purpose |
|---|---|---|
| GET `/calendar/period?bsYear=&bsMonth=` | | `{days:[{bs, ad, weekday, tithi?, observances[], events[]}], datasetVersion, coverage}`. Events are audience-filtered. Unsupported ranges return `CAL_OUT_OF_RANGE`. |
| POST `/calendar/events` | ✓ | Create a draft |
| PATCH `/calendar/events/{id}` | | Edit a draft or a published event (creates a revision, sets the `material` flag) |
| POST `/calendar/events/preview` `{audienceRule}` | | `{count, sample[≤20], excludedCount, reasons}` |
| POST `/calendar/events/{id}/publish` | ✓ | Snapshot, occurrences, intents |
| POST `/calendar/events/{id}/cancel` | ✓ | Fences intents and notifies invitees |
| GET `/calendar/events/{id}` | | 404 if the caller is not in the audience |
| POST `/calendar/events/{id}/rsvp` `{response}` | ✓ | Returns `{response, version}`. Unchanged responses are a no-op. |
| GET `/calendar/events/{id}/roster` | | Organizer only: `{counts:{going,maybe,notGoing,awaiting}, people[]}` |
| POST `/calendar/events/{id}/share` `{conversationId}` | ✓ | Posts an event card. The sharer must be in the audience and a member of the conversation. |
| POST `/calendar/events/{id}/organizer-chat` | ✓ | Get or create a direct conversation with the organizer |

### Notifications

GET `/notifications?cursor=` · POST `/notifications/{id}/read` · POST `/notifications/read-all` · PUT `/devices/{id}/push-token`.

### Messaging

| Method and path | ⓘ | Purpose |
|---|---|---|
| GET `/conversations` · POST `/conversations` `{kind, memberIds, title?, linkedEventId?}` | ✓ | |
| GET `/conversations/{id}/messages?afterSeq=|beforeSeq=` | | Reconnect sync |
| POST `/conversations/{id}/messages` `{clientMsgId, kind, body|mediaId|eventId}` | (clientMsgId) | |
| POST/DELETE `/conversations/{id}/members` · PATCH roles | | Membership change emits a revocation |
| POST `/blocks` · DELETE `/blocks/{accountId}` · POST `/reports` | | |
| POST `/conversations/{id}/calls` → `{livekitUrl, token(TTL 10m)}` | | R2, `calls` capability |

### Community, Reels, media, CMS

| Method and path | Purpose |
|---|---|
| GET/POST `/community/posts` · PATCH/DELETE `/community/posts/{id}` · comments | Feed and CRUD |
| GET/POST `/community/reels` · GET `/community/reels/{id}/video` (302 → signed URL) | Reels |
| POST `/media/uploads` → presigned PUT · POST `/media/uploads/{id}/complete` · GET `/media/{id}` | Media pipeline |
| GET `/content/articles?topic=` · GET `/content/articles/{slug}` | Published cultural content |

### Admin (`/admin/*`, privileged session required)

Queues: `/admin/queues/{claims|changes|duplicates|reports|link-samples}`. Decisions: `POST /admin/change-requests/{id}/decision {approve|reject|request_correction|escalate, reason}`. Other areas: `/admin/persons`, `/admin/edges`, `/admin/merges`, `/admin/imports`, `/admin/rule-sets` (upload, validate, approve, activate), `/admin/cms`, `/admin/users`, `/admin/roles`, `/admin/audit`, `/admin/config`, `/admin/health`.

## 3. WebSocket protocol (`wss://…/chat/socket`)

```
client → {type:"auth", token}
server → {type:"ready", accountId}
client → {type:"subscribe", conversationId}           server re-authorizes membership
server → {type:"message", conversationId, seq, message}
server → {type:"receipt", conversationId, accountId, deliveredSeq?, readSeq?}
server → {type:"membership.revoked", conversationId}  client drops local view
server → {type:"call.ring"|"call.ended", …}           (R2)
client → {type:"ack", conversationId, seq}
```

The server closes the socket with code 4401 when the token expires and 4403 when the account is restricted. The client refreshes its token and reconnects with backoff (1, 2, 4… up to 30 s plus jitter), then syncs through REST `afterSeq`.

## 4. Push payload contract

```json
{ "notification": {"title": "परिवारिक समारोह", "body": "नयाँ समारोहको सूचना"},
  "data": {"kind": "event_announcement", "deepLink": "bansawali://events/5f1c…", "intentId": "…"} }
```

The visible text is a generic, localized template that never includes names, ritual details or dates. The app fetches details after authorization when the user opens it.

## 5. Contract tests required per changed endpoint

Each changed endpoint needs these cases: success, validation (400 with `fields`), unauthenticated (401), not visible (404), conflict (409 or 412), idempotent replay (same response), and rate limit (429). WebSocket changes also need: subscribing after removal is rejected, and reconnecting after revocation does not leak history.
