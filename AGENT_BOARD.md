# Agent board

Supervisor: **Claude Code (Opus)**. It writes story specs, reviews every branch, runs the real tests, and merges into `feat/application-completion`. It implements only critical work (privacy or trust-model core) or work an agent failed at. Builders: **two agy instances** (trial from 9 Dec 2026; Claude Sonnet is the fallback). agy credits restored again: **up to three agy agents, one story each, as RAM allows**. **Backend only** (user, 9 Dec 2026): no mobile or admin stories. User (10 Dec 2026): one agy and one Sonnet. **opencode is paused** (free models only, usage-capped).
Rules for everyone: `AGENTS.md`. Story specs: `docs/redesign/16-R0-Backlog.md`. Acceptance criteria: `docs/redesign/14-Acceptance-Criteria.md`.

## Lanes (one agent per module area at a time, so branches never conflict)

| Lane | Owner | Modules it may change |
|---|---|---|
| Platform, chat, notifications | **Sonnet** (supervisor-specced) | `platform/`, `common/`, `chat/`, `notifications/`, CI, lint config |
| Genealogy core (trust model) | Supervisor | `genealogy/`, `claims/`, architecture baselines and `tsconfig.strict.json` |
| Calendar and events | **agy** | `modules/calendar/`, `packages/localization` (dates), calendar migrations |
| Identity and community | **agy** (was opencode) | `modules/auth/` (except `index.ts` and `membership.policy.ts`), `modules/community/`, `media/` for Reels |
| Profile and onboarding | **Claude Sonnet** | `modules/profile/`, onboarding, `packages/contracts` profile DTOs |

Anything outside your lane (`app.module.ts`, `package.json`, `pnpm-lock.yaml`, another lane's module, shared contracts) must be called out in the hand-off.

## Queue

| Story | Lane / owner | Status | Notes |
|---|---|---|---|
| E0-1, E0-2, E0-3 | Supervisor | Merged | |
| P0 seed + HTTP, E1-4, E2-1, E4-4 | opencode | Merged | Reviewed. E4-4 got a 409 fix for proxy answers to app users |
| E0-4 strict TS, `any` ratchet, boundary ratchet | Supervisor | Done (this commit) | Jest-based because ESLint is not set up; `auth/index.ts` is the public surface |
| E0-4b restore ESLint (flat config, typescript-eslint) | Sonnet | Merged (`455b5f97`) | 0 errors, 158 warnings (6 rules at warn); CI lint step; admin lint skipped |
| E0-5 chat push via Redis pub/sub | Sonnet | Merged (`4a8bd236`) | Review fix: 10 s auth re-check (closes revoked sockets in about 10.6 s) |
| E0-6 push batching | Sonnet | Merged (`1385df23`, fix `306e5475`) | Supervisor fixes: INVALID_ARGUMENT keeps tokens; per-process parallelism cap |
| E4-1 RSVP roster | agy | Merged (`a750df58`) | Organizer-only `GET /calendar/events/:id/roster` |
| E4-6 unlinked organizer, late claimers | agy #1 | Merged (`c3d22717`) | Supervisor fix: reminder sync outside the event-locked transaction |
| E2-6 device-local start time + E2-5 BS-only dates | Sonnet | Merged (`bd0c95b8`) | Supervisor fix: death-date label guard. 083 unused. Mobile display not built |
| E1-3 access invites | agy | Merged (`13cdf6f2`) | Supervisor fix: email delivery moved off the response path (timing oracle) |
| E0-3b Reels transcoding in the worker | agy #1 | Merged (`8c1a4aaf`) | No fixes needed. Migration 080. Reels tests no longer need libx264 |
| E1-1 age floor 16 | Sonnet | Merged (`dfb8d8d`) | Switch default off (D-07 open); migration 076 |
| E1-2 minor defaults 16–17 | Sonnet | Merged (`16f888ef`) | Migration 078; `MinorPolicyService` via `'../profile'` for other lanes |
| E4-2 event card | agy #2 | Merged (`0b08fe4e`) | Passed review with no fixes. Migration 079 |
| E4-3 event group | agy #2 | Merged (`81524c06`) | Supervisor fix: migration renumbered 080 → 081 (parallel clash) |
| E3-2 Find my family (scoped, rate limits) | agy #2 | Merged (`f4d8a453`) | Migration 087. Also fixed the create-person candidate leak. Passed review with no fixes |
| E5-6 OEM background checklist | agy #2 | Merged (`f9f00edf`) | E5-6 commit only. Flutter is CI-only |
| M-2 send ?tz= from the app | agy #2 | **Dropped** | Its commit added flutter_timezone without a lockfile update (would break --enforce-lockfile CI); not merged. User: backend only from 9 Dec 2026 |
| E3-3 + E3-4 mutual-consent linking (D-02 decided) | agy #1 | Merged (`7641ae63`) | Critical; reviewed against the spec, no fixes. Migration 093 |
| E3-5 + AC-REV-1 link review queue, escalation, revert | agy #1 | Merged (`eb8956e4`) | Critical; reviewed, no fixes. Migration 095 |
| B-1 age check uses exact AD DOB (R0 blocker) | Supervisor | Merged (`ad8a1d0d`) | Newly linked members were treated as minors and blocked from chat |
| B-2 RSVP notices coalesced per 2 min (R0 blocker, AC-EVT-07-2) | Sonnet | Merged (`2edcba6b`) | Migration 096 |
| R0 core-journey API smoke test | Sonnet | Merged (`d50f3852`) | Release regression, doc 14 §8 |
| C-1 ESLint warnings + any-budget cleanup | Sonnet | Merged (`4939d960`) | Warnings 160 -> 84, any 579 -> 534 |

### R1 wave (backend only, after `r0-rc1`)

| Story | Builder | Status | Notes |
|---|---|---|---|
| R1-1 self-service data export (doc 19 §3) | Supervisor | Merged (`26866391`) | GET /me/export; no migration |
| R1-2 retention jobs, dry run by default (doc 19 §2) | Sonnet | Merged (`8cc3c1fd`) | Migration 098; RETENTION_PURGE_ENABLED=false |
| R1-3 import promotion, dual approval, rollback (GEN-14, RG-03) | Sonnet | Merged (`90d59ae0`) | Migration 099; IMPORT_PROMOTION_ENABLED=false |
| R1-4 capability cohorts (ADR-0010) | Sonnet | Merged (`835ac5bb`) | Migration 100; Reels only |
| R1-5 removal requests + privacy redaction (doc 19 §3) | Supervisor | Merged (`b5b63cc3`) | Migration 097 |
| R1-6 kinship path explanation (KIN-04) | Sonnet | Merged (`d24f3399`) | Neutral steps only; no migration |
| R1-7 account deletion flow to doc 19 §2 (PRF-09) | Sonnet | Merged (`903caf01`) | 30-day grace; migration 102 |
| R1-8 birthday notifications, AD only (LIFE-01/02) | Sonnet | Merged (`23cbd670`) | Migration 101; BIRTHDAY_NOTIFICATIONS_ENABLED=false |
| LIFE-04 life-date sanity | Supervisor | Merged (`acf030b7`) | Migration 103 |
| MSG-07 per-member report quota | Supervisor | Merged (`098ce4ca`) | 20/hour, per account |
| MSG-03 chat attachments via media pipeline | Sonnet | Merged (`5eeb14a3`) | Migration 104; legacy inline path kept |
| NTF-09 push delivery receipts | Sonnet | Merged (`990c12eb`) | Migration 105 |
| H-1 k6 load-test scripts | Sonnet | Merged (`b20ee10f`) | Not yet run (k6 not installed) |
| T-1 integration template database | Supervisor | Merged (`5c70030d`) | Small suite 31 s -> 6 s |
| NTF-09b small-cell suppression in delivery report | Supervisor | Merged (`31a6ac69`) | Groups < 5 sends merged |
| R1-9 retention gaps: removed posts, abandoned chat uploads | Sonnet | Merged (`0c05e2d4`~) | No migration |
| D-1 migration upgrade/rollback proof r0-rc1 -> current | Sonnet | Merged (`0c05e2d4`) | Test only; only 098 down is lossy |
| R1-10 evidence documents retention | Sonnet | Merged (`f4163ecc`) | No migration |
| R1-11 chat deletion (MSG-08 deletion half) | Sonnet | Merged (`224137c3`) | Migration 107; break-glass not built (decision) |

**Remaining work needs owner decisions:** staging deploy go-ahead; D-04 BS dates; D-01 phone sign-in; MSG-08 break-glass; PRF-10 guardians; LIFE-03 memorials (death Tithi); D-09 reactions; group-close authority (R1-11 Q2).

**Full pass (11 Dec 2026), laptop against disposable hosted Postgres:** typecheck clean (normal and strict); unit 114 suites, 1193/1193; architecture 8/8; all 96 integration suites pass. Four needed fixes in `97c1c144` (report quota hit by community-http; three hosted-environment timing issues in tests). Reels deferred (DL-20261211-001).
| E4-5 default audience + both-families preset (D-03 decided) | agy #2 | Merged (`2dcc3565`) | Supervisor fix: default is a confirmed preview, never a silent invite. 094 unused |
| F-2 analytics opt-out | agy #3 | Merged (`df79eb6b`) | Backend only; the branch's mobile toggle was not merged. Opt-out deletes rows immediately (doc 19) |
| E4-7 reminder edge cases | agy #1 | Merged (`59dbb803`) | D-12 parts behind CALENDAR_REMINDER_EDGES_ENABLED=false. AC-REV-3 race timed out once under load (853 s), passed alone (115/115 held) |
| E5-5 pilot analytics (privacy-reviewed, off by default) | agy #3 | Merged (`602a6439`) | Supervisor fix: minors excluded even with the age gate off, fail closed. No analytics opt-out yet (needed before closed beta) |
| F-1 review follow-ups (gender default, name-key tick) | agy #2 | Merged (`baa4fa88`) | No fixes; 089 unused |
| M-1 mobile follow-ups (RELATIVES option, BS-only labels, event card/group, device-local time) | agy #2 | Merged (`cf187459`) | All 4 items; Flutter verified by CI only. `?tz=` not sent yet (needs a timezone plugin, follow-up) |
| E2-2 BS conversion gate (audited, default off) | agy #3 | Merged (`253aab40`) | Migration 088. Turning it on needs D-04 approval |
| E3-1 matching and transliteration | Sonnet | Merged (`245ed874`) | Migration 084. Dart copy is generated (CI-only check) |
| E3-6 revert cascade | agy #1 | Merged (`14df4598`) | Critical. Migration 085. Supervisor race run: 123/123 reverts-before-check held, 0 sends. AC-REV-1 waits for D-02 |
| E3-7 relatives visibility | Sonnet | Merged (`09833970`) | Critical. Spec: `docs/redesign/specs/E3-7-relatives-visibility.md`. Migration 086 |

## Capacity
At most **two builder agents run at once** (5.6 GB laptop), and one agy run at a time. agy owns two lanes, so its stories run in this order: E4-1 → E1-3 → E4-6 → E0-3b → E2-6 → E2-5.

## Hand-off and review flow
1. The builder works in its own worktree and branch (`agent/<story>-<slug>`), then **commits on that branch** once its tests pass. It never merges or pushes.
2. It writes the hand-off summary (format in `AGENTS.md`) at the end of `opencode_output.md`, `agy_output.md` or `sonnet_output.md` in its worktree root. These files are not committed.
3. The supervisor reviews the diff, runs the unit and hosted integration tests, fixes or returns the work, merges, and updates this board.

## Follow-ups from reviews
- **E3-2:** the create-person duplicate stop (`POST /people`, admins and verifiers) returns full `candidateMatches`, including Persons hidden from the actor. This is pre-existing. Return neutral candidates and no scores (doc 15 §7).
- **E3-7, deferred by the user (9 Dec 2026):** divorced and separated spouses count as one kinship hop (mirrors the immediate-family rule). Do not change it unless the user reopens it.
- **Change requests:** gender defaults to `MALE` when missing. With the E3-1 sex signal, this penalises real female duplicates. Make the default unknown.
- **person_names writers outside genealogy** (auth, change requests, seed) don't set match keys. The startup backfill and trigram fallback cover them; a periodic backfill tick would close the gap.
- **Mobile:** add the RELATIVES option to the privacy screen (unknown values are not preselected today). Show `deviceLocal.label`, the BS-only labels and event-group and event-card UI. Needs a time-zone plugin.

## Migration numbers
The supervisor reserves a number for each story in its prompt (parallel agents clashed on 080). Next free: 108 (083, 089, 094, 106 unused).

## Test notes
- Run `calendar-audience.integration.spec.ts` on its own: inside a large hosted batch it timed out (7 of 10 failed after 19 min), alone it passes 10/10.

**Full pass on the final R1 code (11 Dec 2026, laptop, disposable hosted Postgres, template DB, 2 lanes):** 100 integration suites ran on `1bad2de5` (code = `f38a1b7b`) in 29 min, 914 tests passing; `audit-chain` failed only under two-lane load and passed 6/6 alone; `email-redis` had the hosted-Redis expiry timing, fixed in the test and passing 5/5 twice. Then `9e45c63f` (+ email-redis test fix, H-2 websocket cap, architecture ratchet): typecheck clean, chat-socket-cap + architecture 10/10, chat-http 23/23, chat-groups 19/19. Unit suite last full run 1202/1202 on `f38a1b7b`.

| PRF-10 guardians for under-16 Persons | Sonnet | Merged (`4c6c0172`) | Migration 108 |
| COM-03 reactions (D-09 default behind config, off) | Sonnet | Merged (`e116673c`) | Migration 109 |
| COM-02/SRCH-02 feed cursor, category, search; event search | Sonnet | Merged (`56619dc2`) | No migration; 110 free |

Verification on `56619dc2`: typecheck clean; unit 119 suites 1230/1230; feed-search 5/5, community-http 36/36, calendar-delivery 35/35; guardians 8/8, genealogy-http 36/36, community-reactions 5/5 (on their merge commits).
| MSG-08 break-glass (off: CHAT_BREAK_GLASS_ENABLED=false) | Sonnet | Merged (`1ced63f7`) | Migration 110 |
| LIFE-03 memorial profiles (Tithi as entered, unverified) | Sonnet | Merged (`1ae17658`) | Migration 111; next free 112 |

**Full pass on `1ae17658` (11 Dec 2026, laptop, disposable hosted Postgres, template DB, 2 lanes):** typecheck (normal + strict) clean; unit 121 suites 1242/1242; integration 105/105 suites, 948 tests, 0 failures, 29.5 min.

**Staging live (12 Dec 2026):** Render free web service `kashyap-api-staging` (Singapore, Docker, ROLE=all) deployed from `251be7c1`. `GET /health/ready` = 200 with database up (Supabase session pooler, TLS option B: encrypted, unverified), media storage up (Supabase Storage S3), latency 85 ms. `GET /capabilities` without auth = 401 as expected. Not yet done: first Super Admin, BS setting on, phone (physical-device) journeys, keep-alive pinger, virus scanner (uploads held back).
