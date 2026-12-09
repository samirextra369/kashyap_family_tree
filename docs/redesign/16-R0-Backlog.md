# 16 · R0 pilot backlog

Status: **Proposed.** This closes readiness-review item A-04 and replaces the stage durations in doc 10 for R0 (G-30).

Baseline: repo HEAD `393a7ff` (8 Dec 2026) and the progress log `PILOT_PROGRESS_20261201.md`. The backlog lists **only what is not built yet**. Everything else in R0 already exists (doc 13 §2, doc 04 §12).

## 1. Estimation and sizing

- Sizes are in ideal engineer-days, including tests and docs: **S** = 1–2, **M** = 3–5, **L** = 6–10. Nothing bigger than L is allowed: split it.
- One story = one PR, tied to requirement IDs. It ships with a regression test that fails on the old behaviour (repo rule), plus a new numbered migration and `.down.sql` for any schema change.
- **Decision gate** names the D-xx decision that must be signed before the story can *ship*. It can be *built* behind a switch that stays off.

## 2. Definition of Ready and Definition of Done

**Ready** when:

1. Every requirement it touches has acceptance criteria (CSV or doc 14).
2. Its decision gate is signed, or the story is explicitly built switched off.
3. Fixture data is named (doc 14 §2 family).
4. Physical table names are confirmed against doc 04 §12.
5. The size is S, M or L.

**Done** when:

1. The PR is merged into `feat/application-completion` (never `main` or `develop`).
2. CI is green **on that SHA**. A neighbouring job's result doesn't count.
3. Every acceptance criterion has a passing test that cites its `AC-` ID.
4. Docs are updated in the same PR where behaviour changed.
5. An evidence row is added to `docs/development-control/` with the exact SHA.
6. No personal data, OTP or token appears in logs or fixtures.

## 3. Epics and stories

### E0 · Architecture groundwork and capacity (no decision gate; do first)

From the architecture review (13 §8). These stories make the R0 features cheaper to build and remove the two blockers to 10k users.

| # | Story | Reqs / AC | Size | Gate |
|---|---|---|---|---|
| E0-1 | Move the general validators (`allowedFields`, `textField`, `uuid`, `member`) from `community/community-policy.ts` to `common/validation`, and the membership checks (`member`, `globalAdmin`, `canModerate`, `branchAccess`) to `modules/auth/membership.policy.ts`. Update all 35 importers and delete `community-policy.ts`. No behaviour change: existing tests stay green, and `test/architecture-boundaries.spec.ts` guards against a relapse. **Done locally, uncommitted (8 Dec 2026).** | 13 §8 A-7 | S | — |
| E0-2 | Typed, validated config module (zod, fails at boot). New code reads config only through it. Global `ThrottlerGuard` and `helmet`, plus a test that an unthrottled route now returns 429. **Done locally (8 Dec 2026):** zod config fails boot with all problems listed, no values echoed; now also requires `JWT_SECRET` in staging (previously only production, so staging could fall back to the public dev secret); `TRUST_PROXY` for correct client IPs behind a proxy; tests ignore local `.env`. | A-6, A-9 | M | — |
| E0-3 | `main.worker.ts` with `ROLE=api` or `ROLE=worker`. The 8 pollers and media processing start only in the worker. Test: in API mode, no interval is registered. **Done locally (8 Dec 2026):** `ROLE=api|worker|all` (default `all`, one process), `main.worker.ts` / `pnpm start:worker`; all 8 loops gated; chat socket skipped in the worker; status reports `IN_WORKER_PROCESS`. Proven on Supabase: with `ROLE=api` an outbox entry stays PENDING, the worker delivers it. **Not included:** Reels transcoding still runs inside the upload request (needs a job queue and a processing state in the app); tracked as E0-3b. | A-5 | M | — |
| E0-3b | Move Reels `ffprobe`/`ffmpeg` out of the upload request: durable job row, worker transcodes, reel stays `PROCESSING` until done; mobile shows the state. Needed before Reels is enabled. | A-5 | M | — |
| E0-4 | Strict TypeScript for new folders, an `any` ratchet in CI, and `eslint-plugin-boundaries` with a baseline of existing violations. **Done locally (9 Dec 2026), as Jest ratchets instead of ESLint** (the repo has no ESLint config or dependency, so `pnpm lint` cannot run): `tsconfig.strict.json` for `platform/` and `common/` inside `pnpm typecheck`; per-file `any` budget (baseline 561 in 86 files); cross-module internal-import baseline (127 edges, 96 into `auth`) with `auth/index.ts` as its public surface. Both baselines may only shrink. | A-4, A-8 | S | — |
| E0-4b | Restore ESLint (flat config, typescript-eslint) so `pnpm lint` runs in CI; fix or baseline the first findings | A-8 | S | — |
| E0-5 | Chat push instead of polling. After a message commits, publish through Redis. Sockets get deltas by `seq`. Auth is re-checked when the token expires and on membership revocation, not every 1.5 s. Works across 2 API instances. | A-1, MSG-02/05/06 | M | — |
| E0-6 | Push throughput: batched FCM sends (up to 500 per call), bounded parallelism, and the dispatcher shortening its interval while a backlog exists. k6 scenario: 10,000 reminders dispatched by 08:15. | 13 §8.2, EVT-04 | M | — |

### E1 · Account safety (no decision gate except D-07)

| # | Story | Reqs / AC | Size | Gate |
|---|---|---|---|---|
| E1-1 | Enforce the minimum age of 16 on profile save, and set `min_age_attested_at` | IAM-08, AC-IAM-08-1/2 | S | D-07 |
| E1-2 | Minor defaults for 16–17 year olds: locked fields, blocked actions, the turning-18 prompt | IAM-08, PRF-10, AC-IAM-08-3/4/5 | M | D-07 |
| E1-3 | `access_invite` table, issuing (quota 10 per month), revoking, OTP check, migrating the env allowlist | IAM-09, AC-IAM-09-1…5 | M | — |
| E1-4 | Capabilities: add `minAppVersion`, the calendar dataset version and an ETag to `GET /capabilities` (ADR-0010 remainder) | ADR-0010, AC-CAP-3 | S | — |

### E2 · BS calendar switch (gate D-04)

| # | Story | Reqs / AC | Size | Gate |
|---|---|---|---|---|
| E2-1 | Add per-year `confidence` and `source` to `calendar.ts`, regenerate the Dart copy, and add a test that both copies agree | CAL-02, G-15 | S | — |
| E2-2 | Config gate `calendar.bsConversionApproved` (audited) that removes both BS guards when on | 13 §6 item 2, AC-BS-SWITCH-1 | M | built off; ship needs D-04 |
| E2-3 | BS DOB onboarding behind the gate | PRF-01, CAL-03 | S | D-04 |
| E2-4 | Schedule reminders for BS-dated events (store the dataset version on the occurrence). Provisional years wait. | EVT-04, CAL-03, AC-CAL-02-2 | M | D-04 |
| E2-5 | Pre-BS-2000 "BS only" dates | CAL-08, AC-CAL-08-1 | S | — |
| E2-6 | Device-local start time for relatives abroad | CAL-07, AC-CAL-07-1 | S | — |

### E3 · Linking (gate D-02)

| # | Story | Reqs / AC | Size | Gate |
|---|---|---|---|---|
| E3-1 | Matching v1: `name_key` and `phonetic_key` columns plus backfill, `translit.v1` (TS and generated Dart), scorer with parent and sex signals, fixtures M-01…M-12 | GEN-08, SRCH-01, doc 15 | L | — |
| E3-2 | Find my family scoped to the access-invite issuer's neighbourhood, with rate limits | GEN-06, 07 §4 | M | D-11 default |
| E3-3 | `link_request` table and API: propose, accept, decline, withdraw, expire | GEN-06, AC-GEN-06-4…7 | M | D-02 |
| E3-4 | Commit transaction, including the newcomer Person, the duplicate stop and `needs_review` | GEN-06, I-13, AC-GEN-06-1…3 | M | D-02 |
| E3-5 | Sample queue, review deadline, escalation and the admin screen for the queue | GEN-06, G-13, AC-GEN-06-8/9 | M | D-02 |
| E3-6 | Edge-archive cascade: `graph_version`, `audience_stale_since`, re-resolve job, dispatcher fence, stale alert | I-11, AC-REV-1…5 | L | — (needed by any revert) |
| E3-7 | Kinship freshness for visibility (I-12), and the `relatives_max_distance` config | PRF-04, AC-PRF-04-1…4 | M | — |
| E3-8 | Mobile: Find my family, the proposal and accept flows, and the link-state banners | PRF-07, AC-PRF-07-1/2 | L | D-02 |

### E4 · Ceremony loop completion (gate D-03 for the default audience)

| # | Story | Reqs / AC | Size | Gate |
|---|---|---|---|---|
| E4-1 | Individual RSVP roster, grouped, with the "no app" marker | EVT-07, AC-EVT-07-3 | M | — |
| E4-2 | Event card in chat, with a permission-checked render | EVT-10, AC-EVT-10-1 | M | — |
| E4-3 | "Create event group". ("Message organizer" already exists as `POST /chat/event-organizers/:eventId`. Only AC-EVT-10-2 tests are added for it.) | EVT-10, AC-EVT-10-2/3 | S | — |
| E4-4 | RSVP on behalf (`proxy_by`) | EVT-12, AC-EVT-12-1/2 | S | — |
| E4-5 | Default audience preset per D-03, plus the "both families" marriage preset | EVT-02, EVT-13, AC-EVT-02-1, AC-EVT-13-1 | M | D-03 |
| E4-6 | Block family-scope publish for an unlinked organizer. Late claimers inherit their Person's snapshot slot. | G-11, AC-EVT-02-2, AC-G11-LATE-1 | S | — |
| E4-7 | Reminder edge cases (early event, late publish, device timezone) | D-12 | M | D-12 |

### E5 · Pilot readiness and evidence

| # | Story | Reqs / AC | Size | Gate |
|---|---|---|---|---|
| E5-1 | Authenticated staging: real email provider, domains and TLS, a fictional seed of the doc 14 family | 11 §1 | M | — |
| E5-2 | Grafana Cloud plus Alloy, the alerts in 11 §3, and an on-call route | G-23 | S | A-05 names |
| E5-3 | Core-journey e2e (doc 14 §8) on an emulator in CI | 01 §5 | M | E3, E4 |
| E5-4 | Physical-device run of the core journey on the matrix in 09 §7 (evidence separate) | 09 §7 | M | E5-3 |
| E5-5 | Pilot analytics events (doc 18 §4) with privacy review | A-14 | M | — |
| E5-6 | OEM background-activity checklist screen, with deep links to battery and autostart settings | 09 §7, R-05 | S | — |

## 4. Totals and critical path

| Epic | Stories | Ideal days (midpoint) |
|---|---|---|
| E0 | 6 | 19 |
| E1 | 4 | 11 |
| E2 | 6 | 14 |
| E3 | 8 | 44 |
| E4 | 7 | 20.5 |
| E5 | 6 | 19 |
| **Total** | **37** | **≈ 127 ideal engineer-days** (S = 1.5, M = 4, L = 8) |

With the 5.5-person team that doc 10 assumes and a focus factor of 0.6 (16.5 ideal days per week), that is about **8 calendar weeks**. With one full-time engineer at the same focus factor (3 ideal days per week), it is about **42 weeks**. A coding agent may shorten that, but don't plan on any speed-up until it has been measured on the first few stories. **The actual team must be confirmed** (open question 1 below), because the plan depends on it.

**Critical path:** D-04 → E2-2 → E2-4 (BS reminders), **and** D-02 → E3-3 → E3-4 → E3-8 → E5-3 → E5-4. E3-1 (matching) and E3-6 (cascade) have no gate and should start first.

**Suggested order:**

1. E0-1 to E0-4 first (about a week). Then E0-5, E0-6, E1-1, E1-3, E2-1, E3-1 and E3-6 in parallel. None of them is gated.
2. E2-2 and E3-7.
3. E4-1 to E4-4 and E4-6.
4. The gated stories, as each decision lands.
5. E5.

## 5. Open questions for the owner

1. Who is actually on the team (mobile, backend, QA, platform), and at what allocation?
2. Who signs D-02, D-03, D-04, D-07, D-11 and D-12, and by when?
3. Is the pilot cohort only the core team, or also a few real relatives using fictional data (doc 18 §2)?
