# Nepali Bansawali · Engineering documentation (redesign)

Prepared 8 December 2026 as a senior-engineering redesign of the Jyphra handbook (`../Nepali_bansawali/`, dated 27 November 2026, which is kept unchanged for reference).
Status: **Proposed.** It needs Jyphra's decisions D-01 to D-10 and change control before it supersedes the handbook. The frozen v1.1 baseline is still the requirement authority, and every frozen ID is mapped in `traceability/`.

## Start here

1. **[00 · Requirements review](00-Requirements-Review.md):** 24 findings, the contradictions and the 10 decisions Jyphra must make.
2. **[13 · Codebase reconciliation](13-Codebase-Reconciliation.md):** what the repo already does and the confirmed root causes.
3. **[01 · Product requirements](01-Product-Requirements.md):** the consolidated PRD by module, with release phases R0, R1 and R2.
4. **[16 · R0 backlog](16-R0-Backlog.md) and [10 · Delivery plan](10-Delivery-Plan.md):** what is left to build, and in what order.
5. **[Changelog](CHANGELOG.md):** what changed after the readiness review.

## Full set

| # | Document | For |
|---|---|---|
| 00 | [Requirements review](00-Requirements-Review.md) | Product, Tech Lead |
| 01 | [Product requirements](01-Product-Requirements.md) | Everyone |
| 02 | [Domain model](02-Domain-Model.md) (glossary, invariants, state machines, FlexibleDate, kinship paths) | Engineering, QA |
| 03 | [Architecture](03-Architecture.md) (containers, modules, runtime flows, cross-cutting concerns) | Engineering |
| 04 | [Data model](04-Data-Model.md) (PostgreSQL schema and migration rules) | Backend |
| 05 | [API specification](05-API-Specification.md) (conventions, endpoints, WebSocket, push contract) | Backend, Mobile, Admin |
| 06 | [Calendar, events and notifications](06-Calendar-Events-Notifications.md) (BS dataset, audience, two-alert lifecycle, dispatcher) | Backend, Mobile, QA |
| 07 | [Security and privacy](07-Security-and-Privacy.md) (RBAC matrix, visibility, threat model, compliance) | Security, Privacy |
| 08 | [UX and design](08-UX-Design.md) (navigation, screen states, copy, accessibility) | Mobile, Design |
| 09 | [Testing strategy and gates](09-Testing-Strategy.md) | QA, Engineering |
| 10 | [Delivery plan](10-Delivery-Plan.md) | Product, Engineering leads |
| 11 | [Operations](11-Operations.md) (environments, budget, observability, backup, runbooks, incidents) | Platform |
| 12 | [Developer guide](12-Developer-Guide.md) (setup, rules, PR checklist, coding-agent guidance) | Engineers, agents |
| 13 | [Codebase reconciliation](13-Codebase-Reconciliation.md) (what already exists, confirmed defects, next batches; §7 updated at `393a7ff`) | Everyone. **Read after 00.** |
| 14 | [Acceptance criteria](14-Acceptance-Criteria.md) (Given/When/Then for redesign items, the fixture family, the core-journey spine) | QA, Engineering |
| 15 | [Matching and transliteration](15-Matching-and-Transliteration.md) (Find my family, duplicates, search) | Backend, QA |
| 16 | [R0 backlog](16-R0-Backlog.md) (37 stories, DoR and DoD, critical path) | Everyone planning R0 |
| 17 | [Governance, RACI and risks](17-Governance-RACI-and-Risks.md) | Product Owner, leads |
| 18 | [Pilot plan and analytics](18-Pilot-Plan-and-Analytics.md) | Product, QA |
| 19 | [Data retention, legal and import](19-Data-Retention-Legal-and-Import.md) | Privacy, Data Steward |
| — | [Development readiness review](Development-Readiness-Review.md) (gap list G-01…G-30, A-01…A-17, with resolution status in §7) | Everyone |
| — | [Changelog](CHANGELOG.md) (every amendment, with the gap it closes) | Everyone |
| — | Stitch UI export: Stitch project `5108800662704449208`; a local HTML export lives outside the repo in the workspace folder `docs/stitch_frontend_design/` (24 MB, not committed). Mapped in 08 §7. | Design, Mobile |
| ADR | [Architecture decisions 0001–0011](adr/) | Engineering |
| CSV | [traceability/requirements-map.csv](traceability/requirements-map.csv): all 224 FRs, 77 other criteria and 260 edge cases, each with module, phase and test layer | QA, Product |

## Mapping from the original handbook

| Original | Replaced or absorbed by |
|---|---|
| 01 PRD (.docx) | 01, plus the status content moved to the repo ledger |
| 02 Product design | 08 |
| 03 Architecture | 03, ADRs |
| 04 Database | 04 |
| 05 API contracts | 05 |
| 06 AGENTS.md | 12 §6 |
| 07 README | this file |
| 08 Implementation roadmap (.docx) | 10 |
| 09 Developer setup | 12 |
| 10 Feature walkthroughs (CH-01…11) | 01 §5 (core journey), with CH IDs cited in the PRD source columns |
| 11 Authentication and security | 07 |
| 12 MCP scope | Unchanged (out of scope, 01 §8) |
| 13 Integrations | 03 §3, 11 §1 |
| 14 Testing and release | 09, plus the traceability CSV |
| 15 Troubleshooting | 11 §5–6 |

## The redesign in short

- **Phased scope (R0 pilot → R1 GA → R2)** replaces the "everything in Release 1.0" baseline that has already slipped. Every frozen ID has a phase.
- **Explicit trust model for linking:** invitation, mutual consent with post-hoc review, or verifier review. This reconciles FAM 01 with BAC-003.
- **One BS calendar dataset** generates code for both Dart and TS and is tested with the same signed fixtures. This removes the client/server date drift behind the reported calendar bug.
- **Postgres-only durability** for the outbox, jobs and notification intents, which makes reminders exactly-once by construction and fits the USD 20 staging budget.
- **Audience snapshot plus a recheck at send time**, with defined presets, so private event data reaches exactly the intended relatives.
- **Server-driven capabilities** replace compile-time flags. This is the likely root cause of the "Reels absent" reports.
- **Rules as approved, versioned data** for Nata/Saino, Jutho, Shraddha and observances. They ship built and flag-gated until the cultural sign-off (RG-02).
