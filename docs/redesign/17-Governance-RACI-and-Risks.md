# 17 · Governance, RACI and risk register

Status: **Proposed.** This closes readiness-review items A-05 and A-08. Every `[to be named]` cell must hold a real person before the R0 pilot starts. A role may be held by the same person as another role, **except** where §2 says they must be different people.

## 1. People and roles

| Role | Responsibility | Person | Backup |
|---|---|---|---|
| Product Owner (Jyphra) | Signs D-01…D-12, owns scope and change control (BAC-020 replacement), accepts releases | [to be named] | [to be named] |
| Tech Lead | Architecture, ADRs, code review standard, technical sign-off on gates RG-04/05/06 | [to be named] | [to be named] |
| Mobile Lead | Flutter app, device evidence | [to be named] | |
| Backend Lead | API, migrations, workers | [to be named] | |
| QA Lead | Test strategy, gate evidence, release ledger | [to be named] | |
| Platform / On-call | Staging and production infrastructure, alerts, backups, incidents | [to be named] | [to be named] |
| Privacy Owner | ROPA, privacy notice, data requests, RG-07 | [to be named] | |
| Data Steward | Imports, exports, data quality, dual approval with Super Admin | [to be named] | |
| Religious Representative | Approves Nata/Saino, Jutho and Shraddha rule sets and CMS content, RG-02 (D-08) | [to be named] | [to be named] |
| Calendar Dataset Maintainer | Annual BS dataset update, sources, per-year confidence (D-04) | [to be named] | |
| Super Admin | Global governance, role grants, escalations | [to be named] | [to be named] |
| Branch Verifiers (pilot branches) | Claims, change requests, link samples for their branch | [to be named, one per pilot branch] | |
| Moderator | Community, Reels and chat reports (R1) | [to be named] | |

## 2. Separation rules

These pairs must be **different people**:

- Data Steward ≠ Super Admin, because imports need dual approval.
- Religious Representative ≠ Content Manager, because the author can't approve their own content.
- A Branch Verifier can't decide requests about themselves or anyone within distance ≤ 1 of them (07 §2), so each pilot branch needs **at least two** verifiers.
- Whoever writes a rule-set fixture can't be the only person who signs it.

## 3. RACI

R = responsible (does the work), A = accountable (one per row, signs off), C = consulted, I = informed.

| Activity | PO | Tech Lead | Mobile | Backend | QA | Platform | Privacy | Data Steward | Religious Rep | Dataset Maint. |
|---|---|---|---|---|---|---|---|---|---|---|
| Sign decisions D-01…D-12 | **A** | C | I | I | I | I | C (D-07, D-11) | I | C (D-08) | C (D-04) |
| Scope and phase changes | **A** | R | C | C | C | I | I | I | I | I |
| Architecture and ADRs | I | **A** R | C | C | C | C | C | | | |
| Mobile stories | I | C | **A** R | C | C | | | | | |
| API, migrations, workers | I | C | C | **A** R | C | C | | | | |
| Test strategy and gate evidence | I | C | R | R | **A** R | R | | | | |
| BS dataset updates and fixtures | I | C | | R | C | | | | C (signs fixtures) | **A** R |
| Rule sets (Nata/Saino, Jutho) | I | C | | R | C | | | | **A** | |
| Privacy notice, ROPA, data requests | C | C | | C | | | **A** R | C | | |
| Import of the real family data | C | C | | R | C | | C | **A** R | | |
| Staging and production infrastructure, budget | C (budget) | C | | | | **A** R | | | | |
| Incident response | I | C | C | C | | **A** R | C (data incidents) | | | |
| Release acceptance (per release) | **A** | R | R | R | R | R | C | C | C | C |

## 4. Decision log process

1. A decision is raised as a row in doc 00 §3, with a proposed default.
2. The PO records the outcome in the repo's `docs/development-control/DECISION_LOG.md`: ID, decision, date, signer, and any conditions.
3. Doc 00 §3 is updated to "✅ Settled" with a link to the log entry. Docs that relied on the default are checked in the same PR.
4. Reversing a settled decision needs a new decision ID. A settled row is never edited.

## 5. Risk register

Scoring: likelihood (L) and impact (I) are each 1–3, and score = L × I. Risks scoring 6 or more are reviewed at every planning meeting.

| # | Risk | L | I | Score | Owner | Mitigation | Early warning |
|---|---|---|---|---|---|---|---|
| R-01 | Decisions D-02/D-03/D-04 stay unsigned, and R0 can't ship its core loop | 3 | 3 | **9** | PO | Build gated stories switched off (doc 16). Weekly decision review with a deadline per decision. | No signature 2 weeks after this doc is published |
| R-02 | A private event reaches someone outside its audience | 2 | 3 | **6** | Backend Lead | Snapshot plus recheck, stale fence (I-11), the 404 rule, race tests AC-REV-3, and the core-journey negative check | Any audit row where `delivered` is not in the snapshot |
| R-03 | A wrong mutual-consent link exposes relatives' data | 2 | 3 | **6** | Branch Verifiers | 100% sampling in the pilot, the revert cascade, the freshness rule I-12 | The sample queue is older than its deadline |
| R-04 | BS dataset errors give wrong dates and reminders | 2 | 3 | **6** | Dataset Maintainer | Signed fixtures in both languages, per-year confidence, runtime dataset update without a store release | A fixture mismatch, or a user report of a date mismatch |
| R-05 | Android OEM battery management kills push, so reminders are missed | 3 | 2 | **6** | Mobile Lead | Device matrix (09 §7) with Xiaomi, Realme, Vivo and Samsung. In-app guidance to exclude the app from battery optimization. An inbox fallback. | Device receipt rate below 95% in the pilot |
| R-06 | Elders can't sign in without email (pilot is email only) | 3 | 2 | **6** | PO | Proxy RSVP (EVT-12) in R0, assisted onboarding (IAM-10), and phone OTP primary at GA (D-01) | Elder sign-up rate in the pilot |
| R-07 | The team is smaller than doc 10 assumes, and the dates slip | 3 | 2 | **6** | PO | Confirm the team (doc 16 §5). Re-plan with the real capacity. | Velocity after 2 sprints |
| R-08 | Long-lived PR #5 (400+ commits) becomes unreviewable and conflict-prone | 3 | 2 | **6** | Tech Lead | Branching plan (12 §7): split into reviewable PRs by module | Merge conflicts, or reviews taking more than 3 days |
| R-09 | Cultural terms or ritual guidance are shown wrongly and offend family members | 1 | 3 | 3 | Religious Rep | Neutral labels until approved, flag-gated guidance, a disclaimer | — |
| R-10 | The staging budget of USD 20 is exceeded | 2 | 1 | 2 | Platform | Footprint in 11 §1 and budget alerts at 80% | Provider billing alert |
| R-11 | Privacy-law change (Nepal data protection bill), or GDPR applying to relatives abroad | 2 | 2 | 4 | Privacy Owner | Legal review before GA (doc 19 §4) | New law is published |
| R-12 | The real-data import introduces duplicates and wrong edges | 2 | 3 | **6** | Data Steward | Import spec (doc 19 §5), dry run, a closed beta with real data before GA (doc 18 §6) | Dry-run duplicate count |
| R-13 | A Redis outage blocks OTP sign-in | 1 | 2 | 2 | Platform | Health check and alert. Restarting a container on the VM takes under a minute. | `/health/ready` fails on Redis |
| R-14 | Store review rejects the app (account deletion, data-safety form) | 2 | 2 | 4 | Mobile Lead | In-app and web deletion paths (07 §6), privacy labels prepared from doc 19 | Reviewer feedback |
| R-15 | A minor's data is exposed | 1 | 3 | 3 | Privacy Owner | Age floor (E1-1), locked minor defaults (E1-2), no real minors in R0 | — |
