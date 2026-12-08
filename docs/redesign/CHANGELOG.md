# Documentation changelog

Every amendment to this set is listed here with the readiness-review item it closes (G-xx gap, A-xx artifact). Status of each doc stays **Proposed** until Jyphra signs D-01…D-11.

## 2026-12-08 · Batch 1: S1 domain gaps

| Item | Change | Files |
|---|---|---|
| G-01 | Defined *verified account* and *linked account*. The parent side of a mutual-consent link must be linked. A newcomer child gets its Person, claim and edge created in one commit transaction, after a duplicate check. `link_request.child_person_id` is now nullable, with a new `child_account_id`. ADR-0004 amended. | 02 §1, §4.1, §4.3, I-13 · 04 §4 · 01 GEN-06 · ADR-0004 |
| G-02 | Archiving an edge marks affected published events `audience_stale` in the same transaction. A re-resolution job writes a system revision. The dispatcher won't send for stale events. Added a revert race test. | 02 §4.8, I-11 · 04 §6 · 06 §4, §6, §7 · 07 §4 |
| G-03 | Visibility never uses a stale kinship-cache row. A stale row is recomputed first and treated as "not related" until then. Archiving deletes the endpoint rows. | 02 §4.8, I-12 · 04 kinship cache · 07 §3 |
| G-04 | *Relatives* = kinship distance ≤ 4 (config `visibility.relatives_max_distance`). Exact definitions of all four visibility levels. | 02 §1 · 07 §3 · 01 PRF-04 |
| G-05 | New decision D-11 (GA registration, default invite-only). Find-my-family suggestions are scoped to the access-invite issuer's neighbourhood and rate-limited. | 00 §3 · 07 §4 |
| G-06 | *Access invite* (sign-in allowlist) separated from *Person invitation*. New requirement IAM-09 and an `access_invite` table, which replaces the env-var allowlist in code. | 02 §1 · 01 IAM-01, IAM-09 · 04 §2 |

## 2026-12-08 · Batch 2: S2 consistency (verified against repo HEAD `393a7ff`)

| Item | Change | Files |
|---|---|---|
| G-07 | 16–17 year old accounts get locked minor defaults and are excluded from mutual consent and from issuing invitations. Under-16 Persons are guardian-managed (R1, new `guardian` table). Code has no age floor yet. | 07 §3 · 01 IAM-08, PRF-10 · 04 §4 · 13 §7 |
| G-08 | Person kinds fixed to living, deceased and historical. Child = `is_minor`. Non-user = no active claim. | 01 GEN-01 |
| G-09 | PRF-07 now uses the 02 §4.1 link states | 01 PRF-07 |
| G-10 | One material-change list: date, time, venue, audience, cancellation | 02 §4.4 |
| G-11 | Unlinked organizer can't publish family events. "Both families" marriage preset (EVT-13). Late claimers inherit their Person's snapshot slot. | 06 §4 · 01 EVT-13 |
| G-12 | RSVP on behalf (EVT-12, R0). Assisted elder onboarding (IAM-10, R1). `rsvp.proxy_by`. | 01 · 04 §6 |
| G-13 | Defined a "clear match" and the sampling policy (rate, deadline, escalation, reviewer) | 02 §4.3 |
| G-15 | Per-year `confidence` and source. D-04 approves the list of official years. Provisional-year reminders wait. | 06 §1 · 13 §7 |
| G-16 | Pre-BS-2000 dates: stored as BS only, never scheduled (CAL-08) | 06 §1 · 01 |
| G-17 | Three uncovered reminder cases raised as new decision D-12, with proposals. D-05 itself is unchanged. | 06 §5 · 00 §3 |
| G-18 | Show device-local start time for relatives abroad (CAL-07) | 01 |
| G-19 | No URL prefix (matches code). `/v1/` removed everywhere. WebSocket path `/chat/socket`. OpenAPI at `/api/docs`. | 03 · 05 · 10 · 12 · 13 · ADR-0010 · 00 |
| G-20 | Redis is required (OTP throttle). Small Redis on the staging VM. | 03 · 11 |
| G-21 | Staging VM raised to 8 GB (CX32-class, still within USD 20) | 03 · 11 |
| G-22 | Proposed GA NFR commitments vs. frozen stretch values (change control) | 01 §7 |
| G-23 | Grafana Cloud free tier through Alloy. Alerts routed to the RACI on-call. | 03 · 11 |
| G-24 | Logical → physical migration map, with gaps marked | 04 §12 |
| G-26 | Prisma reference removed | 03 §4 |
| G-27 | Chat attachment limits recorded from code (5 MiB, PNG/JPEG/WebP/PDF). Inline base64 noted as a gap. | 01 MSG-03 · 13 §7 |
| G-28 | Reactions are R1 everywhere | 01 §4, COM-03 |
| G-29 | Follows in R1, follows-based feeds in R2 | 01 §4 |
| — | New repo facts at `393a7ff`: capabilities endpoint done, no age floor, no year confidence, allowlist is an env var | 13 §7 |

## 2026-12-08 · Batch 3: new artifacts

| Item | New document | Notes |
|---|---|---|
| A-02 | [14 · Acceptance criteria](14-Acceptance-Criteria.md) | Frozen IDs keep their criteria in the CSV. Given/When/Then for every redesign, `X-` and G-fix item, with a shared fictional fixture family and the core-journey spine. |
| G-14, A-06 | [15 · Matching and transliteration](15-Matching-and-Transliteration.md) | Builds on the existing scorer (thresholds 0.55/0.70 unchanged). Adds Devanagari→Latin keys, spelling folds, and parent and sex signals. Fixtures M-01…M-12. |
| A-04, G-30 (R0) | [16 · R0 backlog](16-R0-Backlog.md) | 37 stories in 6 epics (E0 added after the architecture review), ≈ 127 ideal days. DoR and DoD, decision gates, critical path. Only unbuilt work at `393a7ff`. |
| A-05, A-08 | [17 · Governance, RACI and risks](17-Governance-RACI-and-Risks.md) | Role slots to fill with names, separation rules, RACI, decision-log process, 15 risks |
| A-07, A-14 | [18 · Pilot plan and analytics](18-Pilot-Plan-and-Analytics.md) | Cohort, 4-week script, first-party pseudonymous analytics, exit criteria, a real-data closed beta before GA |
| A-09, A-10, A-11 | [19 · Retention, legal and import](19-Data-Retention-Legal-and-Import.md) | Retention schedule, rights requests, legal document list (needs counsel), import spec mapped to the existing `GenealogyImportPayload` v1 |
| A-03 | — | Already satisfied: `adr/` and `traceability/` are in this folder. The review missed them. |

## 2026-12-08 · Batch 4: expanded docs

| Item | Change | Files |
|---|---|---|
| G-25 | As-built route map at `393a7ff` (the authority for paths) plus 16 missing endpoints with phase and backlog story. Test-only auth routes documented (404 unless `NODE_ENV=test`), with a deploy check. | 05 §2.0, §2.0.1 · 11 §3 |
| A-15 | Admin portal screen inventory with roles, guards and states, including the new link-sample queue | 08 §8 |
| — | Stitch designs: screen → Flutter screen → requirement map, the real tokens, and 8 design questions (DS-01…DS-08) deferred | 08 §7 |
| A-16 | Device matrix (Nepal-common OEMs), per-device evidence list, OEM battery checklist (new story E5-6) | 09 §7 · 16 |
| — | New race tests for the revert, freshness, newcomer and stale-fence cases. Acceptance fixture family. | 09 §2, §3 |
| G-30 | Delivery plan rebuilt from the real gap list: Stages A–G, each backlog story assigned to a stage | 10 |
| A-12, A-13 | Production cost model (≈ USD 50–135/month plus one-offs). SMS provider options with country routing. | 11 §7, §8 |
| — | New alerts (stale audience, sample deadline, Redis, calendar horizon, `NODE_ENV`) and runbooks | 11 §3, §5 |
| A-17 | Branching plan: baseline tag, split PR #5 by module, story branches, release branches | 12 §7 |
| — | Developer guide matches the repo: real layout, Flutter 3.47.5, migrations run on API start, real scripts, ClamAV not in compose | 12 §1–§3 |

## 2026-12-08 · Architecture review and 10k-user capacity

| Change | Files |
|---|---|
| Backend structure review: findings A-1…A-10, a no-rewrite policy, groundwork G1–G4 | 13 §8.1 |
| Capacity at 10k users: the architecture fits. Chat polling and sequential push dispatch are blockers, and a load test is required as evidence. | 13 §8.2 |
| Docs now separate the *current* module layout from the *target* layout and module rules | 03 §4 · 12 §4 |
| NFR proposal raised to the owner's 10,000-account target (1,000 sockets, 10k-push morning burst) | 01 §7 |
| Cost model re-sized for 10k accounts (≈ USD 70–205/month) | 11 §7 |
| New backlog epic E0 (6 stories) | 16 · 10 |
