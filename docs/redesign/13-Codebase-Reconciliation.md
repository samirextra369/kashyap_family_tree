# 13 · Codebase reconciliation (Stage 0 findings)

| | |
|---|---|
| Repo | `samirextra369/kashyap_family_tree`, branch `feat/application-completion` |
| Inspected HEAD | `d564769` (2 Dec 2026, 416 commits). This is newer than the `9309262` cited in the handbook. |
| Method | Static reading of code, migrations, workflows and `docs/development-control/*`. Nothing was built or run in this pass. |
| Inspected | 8 December 2026 |

## 1. Headline

The codebase is **much further along than the handbook suggests**:

- NestJS API with 16 modules (≈ 18k lines excluding tests)
- 73 migrations
- Flutter app with about 40 screens
- Next.js admin portal
- CI that the repo's own records (`PILOT_PROGRESS_20261201.md`) report as 787 unit, 668 PostgreSQL integration, 88 browser and 433 Flutter widget tests. I have not run these suites.

Much of this redesign **already exists in code under different names**. The redesign must therefore be applied as **targeted amendments**, not a rewrite. Where docs 02–06 describe a table or endpoint, read them as the *target logical model*. Section 4 maps them to the physical names in the repo.

## 2. Redesign claims checked against code

| Redesign element | In code? | Evidence | Verdict |
|---|---|---|---|
| Account ≠ Person (ADR-0002) | ✅ Yes | `user_accounts`, `persons`, claims module, migration 010 (unlinked account profile) | Already done. Keep. |
| Postgres outbox and job leases (ADR-0005) | ✅ Yes | `audit_outbox`, migrations 009 (leases and retry), 055 (outbox claims), 057 (push provider journal) | Already done. Redis is still used for OTP throttling (repo ADR-005), which matches the redesign. |
| One BS dataset for TS and Dart (ADR-0006) | ✅ Yes | `packages/localization/src/calendar.ts` holds BS 2000–2090. `scripts/generate-bs-calendar.py` generates `apps/mobile/lib/services/bs_calendar_data.dart` and asserts no drift. All 91 years are identical in both files (checked). | Already done. **The missing piece is approval of the dataset, not engineering** (see 3.1). |
| NPT "today" on mobile | ✅ Yes | `BsDay.today()` uses `nepalWallClock` (UTC+05:45) | Correct |
| Exact-Person invitation (GEN-05) | ✅ Yes | Migration 073 `person_link_invitations`. Redemption is atomic, recipient-bound, includes recusal and is audited. | Done. Pending device acceptance. |
| Mutual-consent link requests (GEN-06, FAM 01) | ❌ No | No link-request or mutual-consent code in `services/api/src`. The progress log says it "remain[s] separate work". | **Gap.** Build it per ADR-0004. |
| Event-day reminder plus quiet hours (EVT-04) | ✅ Yes, Gregorian only | Migration 072: 08:00 NPT, quiet hours 21:00–07:00, publication push represents both on the same day, RSVP-declined recipients skipped | Done for AD-timed events. **Gap for BS-dated events** (see 3.2). |
| Audience presets (EVT-02) | ✅ Partial | Calendar module uses `IMMEDIATE_FAMILY`, `DESCENDANTS`, `BRANCH`, `GENERATION` | Matches the redesign presets. The default preset (D-03) is still undecided. |
| RSVP change → one organizer notification, counts | ✅ Yes | Progress log (EVT, FAM 04) | Done. The individual roster is open. |
| Event cards in chat, event groups | ❌ No | Progress log: "event cards and group coordination are still open" | **Gap** (EVT-10) |
| Server-driven capabilities (ADR-0010) | ❌ No, dual flags | Client: `review_features.dart` sets `communityReelsEnabled = offlineReview \|\| ENABLE_COMMUNITY_REELS`. Signed build: `build_internal_preview.py` sets it true only if the CI env `KASHYAP_PREVIEW_REELS_ENABLED=true`. Server: `COMMUNITY_REELS_ENABLED`. Calls work the same way (`ENABLE_CHAT_CALL_SIGNALING` plus `CHAT_CALLS_ENABLED`). | **Root cause of "Reels absent" confirmed** (see 3.3) |
| Phone and email OTP (ADR-0009) | ✅ Yes | auth module has phone and email paths. Migration 068 adds `email_identities`. Flags `ENABLE_EMAIL_PILOT` and `AUTH_EMAIL_PILOT_ENABLED`. | Done. D-01 becomes only "which channel is primary at GA". |
| Nata/Saino as versioned data (ADR-0008) | ✅ Partial | `cultural-rules/nata-saino-rules.ts`, migration 063 (rule proposal governance) | Governance exists. Activation still waits on RG-02. |
| Media quarantine, scan, promote (ADR-0011) | ✅ Yes | Migrations 024–028 (versioned locations, private derivatives, inventory, write journal), ClamAV in CI | Done. The photo-save failure needs runtime diagnosis, not a redesign. |
| Hash-chained audit | ✅ Yes | Migration 014 `serialized_audit_chain`, repo ADR-011 | Done |
| Cultural CMS, map, follows, broadcasts, import, branch admin, disputes | ✅ Yes (varies) | Migrations 013, 016–018, 041, 045–047, 066–067 | Built ahead of the phased plan. The phase table in 01 should reflect what exists. |

## 3. Confirmed defects and gaps (priority order)

### 3.1 P0: Every BS feature is blocked on one approval, not on code

The dataset (BS 2000–2090) is implemented and identical on both platforms. Code and comments, however, deliberately refuse BS conversion until it is approved:

- **Onboarding** accepts only a Gregorian DOB. It shows: *"Approved BS dates are unavailable. Choose AD only if you know your exact Gregorian birth date."* (`personal_profile_onboarding.dart`). This contradicts CH-01 (BS or AD DOB).
- **Reminders** fail with: *"Reminders require an explicit future Gregorian event time; BS/Tithi conversion is unavailable"* (`calendar.service.ts`).

**Action.** Decision **D-04** becomes the highest-leverage decision in the project. Jyphra approves `calendar.ts` BS 2000–2090 as the reusable mapping, names a maintainer and records it as an active `calendar` rule-set version. Engineering then removes both guards behind that approval, with the existing generator and drift check as the safeguard. Tithi stays gated.

### 3.2 P0: BS-dated ceremonies get no event-day reminder

This follows from 3.1. In a BS-first calendar, an organizer who picks a date from the BS grid creates a BS-source event, and that event cannot schedule the event-day reminder. Today the two-alert lifecycle works only when an AD instant is entered explicitly.

**Fix after D-04.** Convert BS day-precision dates to an NPT local date with the approved dataset version, and store that version with the occurrence (CAL-03). Then reuse the existing migration-072 path.

### 3.3 P1: Reels missing from signed APKs (root cause)

The connected signed preview compiles Reels **off** unless a CI environment variable is set, and the server has its own flag. The offline preview turns Reels on implicitly through `offlineReview`. Testers who see Reels in the offline APK and not in the connected one are seeing **correct behavior for the flags**, not a rendering bug.

**Fix (ADR-0010):**

1. Add `GET /capabilities` that reflects `COMMUNITY_REELS_ENABLED` and `CHAT_CALLS_ENABLED` per user.
2. In Flutter, keep the compile-time define only as a *permit*: it defaults to true for Reels, and the store build can force it off.
3. Show the Reels tab with an explicit "not enabled for your family yet" state when the capability is off.
4. Add a widget test that fails on the old behavior (connected build, server says on, tab shows content).

### 3.4 P1: Mutual-consent family linking (FAM 01) not built

Build it per ADR-0004 and [02 §4.3](02-Domain-Model.md#43-link-request-mutual-consent). Reuse the existing claims checks (recusal, branch scope, competing claims) as the commit-time revalidation, and reuse the invitation module's audit and receipt pattern. This needs decision D-02.

### 3.5 P1: Event cards, individual roster, event groups (EVT-10, EVT-07 roster)

These are open according to the progress log. Build them on the existing chat and calendar authorization.

### 3.6 P2: Dataset horizon

The dataset ends at BS 2090-12-30 (13 Apr 2034 AD). That is enough for launch. Add an alert at least 2 years before the horizon, and make extending it an annual maintainer task.

## 4. Logical model (docs 02–06) → physical names in the repo

| Redesign name | Repo name (verify before coding) |
|---|---|
| `account` | `user_accounts` |
| `person` | `persons` |
| `invitation` | `person_link_invitations` (migration 073) |
| `event` / `event_revision` | `calendar_events` with a `version` column |
| `audience_member` / invitees | `event_invitations`, `calendar_notification_recipients` |
| `notification_intent` | `calendar_event_day_reminders` + `audit_outbox` + push journal (057) |
| `outbox` / `job` | `audit_outbox` with leases (009, 055) |
| `rule_set` | cultural-rules tables (063) |
| `audit_event` | serialized audit chain (014) |

Stack corrections to [03](03-Architecture.md): the API uses `@nestjs/platform-express` (not Fastify), raw `pg` repositories (not Prisma or Kysely) and the `ws` library (not Socket.IO). Keep these choices, because changing them would be churn for no gain.

The repo has its own ADR-001…012 in `docs/architecture/ADR/`. The redesign ADRs 0001–0011 should be filed as **amendments**: 0004 (linking trust), 0007 (snapshot plus recheck) and 0010 (capabilities) are new decisions. The others restate existing repo ADRs and can be dropped or folded into them.

## 5. Decisions: what is already settled

| ID | Status after code review |
|---|---|
| D-01 OTP channel | Both channels are implemented. The only open question is which is primary at GA. |
| D-05 Reminder timing | **Settled by the owner:** 08:00 NPT, quiet hours 21:00–07:00, publication push represents both alerts on the same day (migration 072 comment, progress log). Docs 00, 01 and 06 are corrected to match. |
| D-04 Calendar dataset | **Now the critical path** (3.1) |
| D-02 Mutual consent | Open. Blocks 3.4. |
| D-03 Default audience | Open. Presets exist. |
| D-06…D-10 | Open |

## 6. Recommended next batch (in order)

1. **Capabilities endpoint and Reels permit fix** (3.3). This is self-contained and needs no external decision.
2. **Prepare the BS-approval switch** (3.1 and 3.2): a single config gate (`calendar.bsConversionApproved`) that removes both guards, with tests for BS DOB onboarding and BS-event reminders. Keep it off until D-04 is signed.
3. **Event cards and individual roster** (3.5).
4. **Mutual-consent link requests** (3.4), once D-02 is decided.

Each batch follows the repo's existing evidence process: exact SHA, CI links and an entry in `docs/development-control/`.

## 7. Update at HEAD `393a7ff` (8 Dec 2026, documentation batch 2)

These facts were checked against the code while the docs were being completed. They change some of the earlier sections.

| Topic | Finding at `393a7ff` | Effect on the docs |
|---|---|---|
| Capabilities (§3.3, §6 item 1) | **Done.** `GET /capabilities` (`services/api/src/modules/capabilities/`) returns `{communityReels, chatCalls}` from `COMMUNITY_REELS_ENABLED` and `CHAT_CALLS_ENABLED`. The Flutter define now only permits a feature. Tests: `services/api/test/capabilities.spec.ts`, `apps/mobile/test/community_screen_test.dart`. | Next batch starts at item 2. Not yet built from ADR-0010: per-user cohorts, `minAppVersion`, dataset version and the ETag. |
| URL prefix (G-19) | No global prefix and no `enableVersioning`. Controllers are unprefixed (`/calendar`, `/community`, `/capabilities`). | The docs now say no prefix. `/v1/` was removed from every path. |
| Redis (G-20) | Required. `src/redis/` is used by OTP throttling (`auth.service`, `otp-ingress.guard`, `email-auth.service`), claims and the chat gateway. | 03 and 11 now budget a small Redis on the staging VM. |
| Sign-in allowlist (G-06) | **Built 9 Dec 2026 (E1-3):** `access_invites` (migration 077), `modules/auth/access-invites/` (issue, list, revoke, 10 per month for members, admins uncapped, CSV importer command). Gated by `AUTH_ACCESS_INVITES_ENFORCED` (default off); while off, the env allowlist `AUTH_EMAIL_PILOT_ALLOWLIST` still applies. Denied requests get a decoy challenge and the same response and timing. SMS gating waits for the SMS story (D-01). | Turn the switch on for staging once invites are seeded. Run the importer for the pilot list. |
| Minimum age (IAM-08, D-07) | **Built 9 Dec 2026 behind `MIN_AGE_ENFORCEMENT_ENABLED` (default off):** age floor on profile save and `min_age_attested_at` (E1-1, migration 076); minor defaults for 16–17, the turning-18 prompt and `MinorPolicyService` (E1-2, migration 078). | Turn on once D-07 is signed. The mobile UI for locked fields and the prompt is not built. |
| BS year confidence (G-15) | `packages/localization/src/calendar.ts` has no per-year `confidence` or source field. | D-04 approval must include per-year provenance. Add the field before the BS switch is turned on. |
| Chat attachments (G-27) | `chat-attachments.service.ts`: 5 MiB maximum. PNG, JPEG, WebP and PDF only, with a magic-byte check. Sent **inline as base64** in the request body, not through the pre-signed quarantine upload of ADR-0011. | Limits recorded in 01 MSG-03. Moving attachments to the media pipeline is tracked as a gap. |
| Reactions (G-28) | `community_reactions` exists (migration 011). | Reactions are R1 everywhere (D-09 decides only the reaction type and whether counts are shown). |
| Follows, households, push (G-24) | `notification_follows` (016), `household_locations` (013), `push_token_registrations`, `push_delivery_attempts`, `push_provider_observations` (056, 057), `chat_calls` (070). No guardian table. | 04 §12 maps each logical table to its migration. |

## 8. Architecture review and capacity (8 Dec 2026, HEAD `393a7ff`)

### 8.1 Structure findings

The overall shape is right: a modular monolith, Postgres as the source of truth, job leases with `SKIP LOCKED`, an audit hash chain, an outbox, migrations with down scripts, and strong security hygiene. The *internal* structure doesn't follow the layering that docs 03 and 12 describe:

| # | Sev | Finding | Evidence |
|---|---|---|---|
| A-1 | High | Chat real-time polls instead of pushing. Every socket re-checks auth and re-reads up to 100 messages every 1.5 s, then compares JSON to detect changes. | `modules/chat/chat.gateway.ts` (snapshot loop) |
| A-2 | High | Repository layer bypassed: 756 SQL calls in services vs 92 in the 11 repository classes | `chat.service` 69, `change-requests.service` 67, `claims.service` 62 … |
| A-3 | High | Services of 1,000–1,450 lines | `claims`, `genealogy`, `change-requests`, `auth`, `profile` services |
| A-4 | High | TypeScript not strict: `strictNullChecks` and `noImplicitAny` off, 481 uses of `any` | `services/api/tsconfig.json` |
| A-5 | Med | 8 `setInterval` pollers run inside the API process, with no worker entry point. Image processing (`sharp`) also runs on the API's CPU. | dispatcher, calendar delivery and recurrence, audit delivery, media workers, profile deletion |
| A-6 | Med | Config read directly from `process.env` in 123 places across 37 files, with no validated schema | |
| A-7 | Med | General validators and membership checks live in `community/community-policy.ts`, so 35 files (15 modules plus `media/` and one test) depend on Community. 31 files validate by hand, and only 2 use DTO classes. | `allowedFields`, `textField`, `uuid` |
| A-8 | Med | No enforced module boundaries (no public module API, no lint rule, no internal events) | cross-module imports, e.g. claims→genealogy, notifications→calendar/chat |
| A-9 | Med | `ThrottlerModule` has no global guard (only `person-invitations` is throttled). No `helmet`. | `app.module.ts` |
| A-10 | Low | `pg-mem` test fallback in production code. 16 MB JSON body limit (inline attachments). One-line formatting up to 834 characters. | `database.service.ts`, `main.ts` |

**Policy:** no rewrite. New code follows the target layout (03 §4), with strict types, SQL only in repositories, and imports only through a module's public `index.ts`. Old files are improved when a story touches them.

**Groundwork before the R0 features (≈ 4–5 days):**

- **G1.** Validators move to `common/validation`.
- **G2.** Typed, validated config, a global throttler guard and `helmet`.
- **G3.** `main.worker.ts` with `ROLE=api|worker`.
- **G4.** Strict TypeScript for new folders, plus `eslint-plugin-boundaries`.

### 8.2 Capacity at 10,000 registered users

**Assumed load** (to confirm in the pilot):

- About 30% daily active.
- About 1,000 concurrent app sessions at peak (festival evenings).
- 300–1,000 open chat sockets.
- 50–150 HTTP requests per second.
- A morning reminder burst of up to 10,000 pushes.

| Component | At 10k users | Verdict |
|---|---|---|
| HTTP API (NestJS, `pg` pool max 20) | 50–150 req/s is well within one 4 vCPU instance | ✅ OK |
| Postgres (20–50k Persons, recursive graph queries ≤ 12 deep) | Comfortable on a managed 2 vCPU / 4–8 GB instance with the existing indexes | ✅ OK |
| Background jobs | Safe on several replicas (leases, `SKIP LOCKED`) | ✅ OK |
| **Chat polling (A-1)** | 1,000 sockets ≈ 670 message reads/s plus about 670 auth checks/s, **while idle**. That would saturate the 20-connection pool and the database long before 10k users, likely at a few hundred concurrent chatters. | ❌ **Breaks.** Fix before the pilot. |
| **Reminder and push throughput** | The dispatcher wakes every 5 s and processes up to 20 outbox entries **one at a time**. Calendar delivery claims 20 events every 15 s. Pushes are sent per recipient, sequentially. A 10,000-recipient morning would take tens of minutes and miss the 08:00–08:15 target (01 §1). | ❌ **Too slow.** Batch FCM sends (up to 500 per call), run 10–20 in parallel, and shorten the interval when a backlog exists. |
| Image and video processing on the API CPU (A-5) | Latency spikes during uploads | ⚠️ Fixed by G3 (the worker split) |
| Horizontal scaling | Chat state is per process. A second API instance needs fan-out through Redis, which the A-1 fix provides. | ⚠️ Fixed by A-1 |
| Postgres connections | 20 per process × (2 API + 1 worker) = 60, within small managed limits. Add PgBouncer beyond that. | ✅ OK |

**Verdict.** The architecture handles 10k users with room to spare (realistically 50k+ on two API instances and one worker). The implementation needs three fixes first: **chat push instead of polling (≈ 2–3 days)**, **batched and parallel push dispatch (≈ 2 days)**, and **the worker split (G3)**. Prove it with the k6 load test (09 §1) at 10k-user load and 2× headroom before claiming it. Code reading isn't evidence.
