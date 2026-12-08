# 10 · Delivery plan

Status: **Proposed.** This plan was rebuilt on 8 Dec 2026 from what the code actually contains at HEAD `393a7ff` (G-30). Doc 13 lists what exists. [16 · R0 backlog](16-R0-Backlog.md) lists the stories that are left.

The plan is sequenced by **dependency and decision**, not by calendar date. Dates are set once the team is confirmed (doc 16 §5, question 1). Durations below assume the team in doc 16 §4 (5.5 people, focus factor 0.6). Recalculate them with the real team.

## 1. Where we actually are

| Area | Built and evidenced | Left for R0 |
|---|---|---|
| Identity | Phone and email OTP, sessions, MFA, deletion, policies | Age floor, access invites (E1) |
| Profile | Instant profile (AD DOB), privacy, photo pipeline | BS DOB behind the D-04 gate (E2-3) |
| Genealogy | Persons, edges, claims, change requests, Person invitations, branches, duplicates, import staging, search | Mutual consent, Find my family, matching v1, revert cascade, kinship freshness (E3) |
| Calendar | Shared BS 2000–2090 dataset (TS plus generated Dart), period and browse, recurrences | Per-year confidence, BS gate, BS-event reminders, CAL-07/08 (E2) |
| Events | Create, preview, publish, two alerts with D-05 timing, RSVP, counts, cancel and reschedule fencing, organizer chat | Roster, event card, event group, proxy RSVP, D-03 preset, both-families preset, D-12 (E4) |
| Notifications | Inbox, preferences, follows, broadcasts, push registry and journal, outbox with leases | Device-receipt endpoint (E5-5) |
| Messaging | Direct and group chat, receipts, reports, attachments (inline), calls (gated) | — for R0 |
| Community | Posts, comments, likes, moderation, appeals, notices, Reels (gated by capability) | — for R0 (R1 surface) |
| Platform | Capabilities endpoint, audit hash chain, settings with history, CI (unit, integration, browser, Android device jobs) | Grafana and Alloy, authenticated staging, the core-journey e2e on devices (E5) |

## 2. Stages

### Stage A · Decisions and team (in parallel with Stage B, ≈ 1–2 weeks)

1. The PO signs **D-04** (critical path), then D-02, D-03, D-07, D-11 and D-12, in the order of doc 16 §4.
2. Fill in the names in [17 §1](17-Governance-RACI-and-Risks.md#1-people-and-roles), at least for the PO, Tech Lead, Dataset Maintainer, two verifiers per pilot branch, and on-call.
3. Confirm the team and set dates for Stages B–D.

**Exit:** decisions are recorded in `DECISION_LOG.md`, the roles are named, and a dated plan exists.

### Stage B · Ungated foundations (≈ 2 weeks)

Stories with no decision gate. **E0-1 to E0-4 go first** (the architecture groundwork, 13 §8), then in parallel: **E0-5, E0-6, E1-1, E1-3, E1-4, E2-1, E2-5, E2-6, E3-1, E3-6, E3-7, E4-1, E4-2, E4-3, E4-4, E4-6, E5-1, E5-2, E5-6.**

**Exit:** every story meets the Definition of Done (doc 16 §2). The race tests in 09 §2 pass for the cascade (AC-REV-3) and freshness (AC-PRF-04-3).

### Stage C · Gated features (≈ 2–3 weeks once the decisions land)

| Gate | Stories |
|---|---|
| D-04 | E2-2 switched on in staging, E2-3, E2-4 |
| D-02 | E3-2, E3-3, E3-4, E3-5, E3-8 |
| D-03 | E4-5 |
| D-07 | E1-2 |
| D-12 | E4-7 |

**Exit:** the core journey (doc 14 §8) passes in CI on an emulator (E5-3).

### Stage D · Device evidence and the R0 pilot (≈ 1 week of evidence, then 4 weeks of pilot)

1. Run the core journey on every device row marked "R0 pilot entry" (09 §7), with evidence kept separate (E5-4).
2. Analytics live (E5-5).
3. Run the pilot as described in [18](18-Pilot-Plan-and-Analytics.md).

**Exit:** the pilot exit criteria (18 §6) are met, along with the R0 gates in [09 §6](09-Testing-Strategy.md#6-release-gates).

### Stage E · Closed beta with real data (≈ 4 weeks)

2–3 real households in production (18 §7). Before it starts: RG-03 (import promotion is built, doc 19 §5), RG-07, the privacy notice and terms (doc 19 §4), and a restore drill (11 §4).

### Stage F · R1 GA (≈ 8–10 weeks, parallel tracks)

| Track | Scope (only the parts that are not built yet) |
|---|---|
| Governance | Import promotion and rollback, guardians (PRF-10), subject-access export, removal requests |
| Life events | Birthday calendar choice and leap policy (LIFE-02), memorial reminders (flag) |
| Rituals | Jutho and Shraddha guidance stays flag-off until RG-02 |
| Community | Reaction type per D-09, chat attachments moved to the media pipeline |
| Identity | Phone OTP as primary (D-01), assisted elder onboarding (IAM-10), SMS provider (11 §7) |
| Calendar | Runtime dataset download, kinship path explanation (KIN-04) |
| Capabilities | Per-user cohorts |
| Hardening | Pentest, k6 at the re-baselined NFRs (01 §7), restore drill, store submission (RG-10) |

### Stage G · R2

Calls (CallKit and ConnectionService, background ringing), map and households, follows-based feeds, and any guidance flags not turned on during R1.

## 3. Mapping from the original roadmap

| Original | Here |
|---|---|
| "First 48 working hours" and the initial defect queue | Done: doc 13 (static Stage 0) |
| Waves 1–2 (fixes, connected pilot) | Stages B–D |
| Wave 3 (complete release acceptance) | Stages E–F |
| Wave 4 (store and rollout) | End of Stage F (RG-10…12) |

## 4. Working agreements

- Small PRs, each citing its requirement IDs and `AC-` IDs. Branching follows [12 §7](12-Developer-Guide.md).
- Nothing is merged to `main` or `develop`, deployed, imported with real data, paid for, or switched on for cultural or ritual rules without the named owner's explicit approval.
- Daily report during Stages B–D: stories done (with their SHA), open P0 and P1 defects, and the next decision needed.
