# 00 · Requirements review

| | |
|---|---|
| Scope | Every document in `Nepali_bansawali/` (handbook 01–15, `AGENTS.md`, `README.md`), including the frozen v1.1 register reproduced in document 14 |
| Reviewed | 8 December 2026 |
| Method | Read every requirement. Cross-check the frozen baseline against the newer PRD, the roadmap and the chat decisions (CH-01 to CH-11). Classify each finding by severity and propose a resolution. |
| Outcome | The rest of this documentation set is a redesign built on these findings. |
| Code check | After the repo was reviewed (8 Dec 2026), see [13-Codebase-Reconciliation](13-Codebase-Reconciliation.md). Several proposals already exist in code. D-05 is already settled, and D-04 is now the critical path. |

Severity levels: **S1** means the issue blocks a correct design or creates legal or privacy risk. **S2** causes rework or a schedule slip if unresolved. **S3** is a quality or clarity problem.

---

## 1. What the product is (one paragraph)

Nepali Bansawali is a private family network for one extended Nepali family (the Kashyap Adhikari lineage), with room for related branches. It has three layers:

1. **A verified genealogy graph.** Persons are linked by parent–child and union edges. Some Persons are claimed by app accounts. Others are deceased, children or historical ancestors.
2. **A ceremony engine built on that graph.** It includes a native BS/AD calendar, events with audiences derived from the graph, two-step reminders, RSVP, birthdays, memorials and ritual guidance (Jutho and Shraddha).
3. **Social features:** chat, calls, a community feed and Reels.

The graph is the product's moat. Everything else depends on it being correct and private.

---

## 2. Findings

### 2.1 Scope and authority conflicts

| # | Sev | Finding | Evidence | Resolution in this redesign |
|---|---|---|---|---|
| F-01 | S1 | **The sign-in method contradicts the frozen baseline.** The frozen AUTH-FR-001 to 004, BAC-001 and EC-0011 to 0018 specify **mobile-number OTP**. The current pack specifies **invite-only email OTP**, with SMS disabled. | Docs 11 and 14, CH-11 | Make the OTP channel a pluggable `OtpChannel` (email or SMS). The pilot uses email. GA requires a recorded change-control decision. Mobile-number identity matters in Nepal, where many elders have no email address. See [ADR-0009](adr/0009-otp-channel-abstraction.md). |
| F-02 | S1 | **Mutual-consent linking contradicts "members cannot modify trusted genealogy".** FAM 01 creates a parent–child edge after two accounts accept. Frozen BAC-003 and CLAIM-FR-004/005 require a verifier. | PRD FAM 01 vs. BAC-003 | Mutual consent is allowed only for a narrow, low-risk case. The edge is committed with `trust = mutual_consent` and enters a **post-hoc verifier sample queue**. A verifier can revert it, with audit. Everything else goes to review. Record the decision through change control. See [ADR-0004](adr/0004-linking-trust-model.md). |
| F-03 | S1 | **BAC-020 ("nothing deferred beyond R1.0") contradicts reality.** Calls and Reels are already called "later additions". Map (MAP-FR-*), cultural CMS (CUL-FR-*), follows (NOT-FR-001/002), duplicate merge and import are absent from the new PRD and roadmap. | PRD, doc 08 | Phased release plan with explicit scope dispositions ([10-Delivery-Plan](10-Delivery-Plan.md)). Every frozen ID gets a release target in [traceability/requirements-map.csv](traceability/requirements-map.csv). Jyphra must sign the BAC-020 change. |
| F-04 | S2 | **The community categories disagree.** The frozen COM-FR-001 lists announcements, missing-person notices, property and room listings, assistance and programs. The PRD COM 01 lists family updates, rituals, stories and achievements. | | Use the union as a configurable category table. Moderation risk is set per category (COM-FR-003). |
| F-05 | S2 | **"Approved friends" (LIFE 02) is undefined.** The product has no friend or follow model, apart from the frozen NOT-FR-001 follows. | | Reuse **Follow** as the "friend" concept for birthday audiences. Do not add a separate friend graph. |
| F-06 | S2 | **Several ID schemes collide.** The PRD uses ID/CAL/EVT/MSG/COM/MED/GOV/LIFE/FAM. The roadmap cites `CAL 01–04` (the PRD defines only CAL 01), `SOC 01–04` (never defined), PRO/NAV/PILOT. Chat decisions use CH-xx. The frozen register uses AUTH-FR-xxx. Handbook "doc 06" is `AGENTS.md` and "doc 07" is `README.md`. | | One register keyed by frozen ID. New requirements get `X-<module>-<nnn>` IDs ([01-PRD §9](01-Product-Requirements.md#9-requirement-register-conventions)). |

### 2.2 Under-specified domain rules (the open decisions)

These rules decide behavior, and the documents leave them open.

| # | Sev | Missing rule | Why it matters | Proposed default (needs owner sign-off) |
|---|---|---|---|---|
| F-07 | S1 | **The default family audience** ("eligible relatives reachable under verified tree audience policy") | It decides who receives private event information. A wrong rule is a privacy breach. | Graph-defined presets: *immediate family*, *descendants of ancestor X*, *within kinship distance ≤ k (default 4)*, *branch*, *custom list*. A family ceremony defaults to **descendants of the organizer's grandparents, plus their spouses**. See [06 §4](06-Calendar-Events-Notifications.md#4-audience-resolution). |
| F-08 | S1 | **BS calendar data source.** The documents say "native, no paid feed", but BS month lengths cannot be computed with a formula. | Every date depends on it. | A versioned JSON dataset of BS month lengths and observances in a shared package, generated for both Dart and TypeScript. A named maintainer owns it, and an annual release is approved. Tithi values are data-only in R1, with no astronomical computation. See [ADR-0006](adr/0006-native-bs-calendar-dataset.md). |
| F-09 | S2 | Reminder time, quiet hours and same-day coalescing | These decide the two-alert lifecycle. | **Settled by the owner (found in code, migration 072):** event-day reminder at **08:00 NPT**, calendar push quiet hours **21:00–07:00 NPT**, and when publication and the reminder coincide, the publication push represents both while both inbox records remain. |
| F-10 | S1 | **Mandatory DOB versus elders who don't know their exact DOB** | This is common in Nepal. A hard requirement blocks the people the product is for. | Self-registration requires a full DOB (as decided). Persons proposed by relatives (elders and memorials) accept `precision = year or month` with the flag `approximate`. Birthday alerts send only when the date is at day precision. Never invent a day. |
| F-11 | S2 | **Minimum age and minors** (PROF-FR-012, PRIV-FR-003) | Legal exposure, and children could self-register. | Minimum self-registration age is **16**. Younger relatives exist only as Persons managed by a guardian. They have restrictive defaults: no DOB shown beyond the year, no photo outside immediate family. |
| F-12 | S2 | Reels sizing: "300 s and 20 MiB, same as Instagram" | 20 MiB over 300 s is about 530 kbps, so the client must compress. Saying "same as Instagram" is not a specification. | Client transcodes to 720p H.264 at about 450 kbps video and 64 kbps AAC audio, with a hard cap of 20 MiB and 300 s enforced on the server. No server transcoding in R1, to fit the cost ceiling. |
| F-13 | S2 | Calls "same as WhatsApp" | Background ringing needs CallKit and PushKit on iOS and ConnectionService with FCM high priority on Android. That is significant native work. | Calls go to release **R2**, behind a flag. Group calls are capped at 8 participants. See [10](10-Delivery-Plan.md). |
| F-14 | S2 | Nata/Saino catalogue: 71 entries, desk-validated only | Without expert sign-off, the tree shows neutral labels everywhere. | Ship the rule engine with the workbook loaded as `status = candidate`. The UI shows the neutral label plus "term awaiting approval". A cultural reviewer activates each rule set version. |
| F-15 | S2 | Jutho and Shraddha rule matrix, including overlapping deaths, Adhik Maas and unknown death time (EC-0089 to 0098) | These are high-stakes cultural outputs. | The data model and engine are built in R1. Member-facing guidance stays **flag-gated** until RG-02 is signed. |

### 2.3 Structural problems in the document set

| # | Sev | Finding | Fix |
|---|---|---|---|
| F-16 | S2 | Architecture, database and API documents are about 2 KB each. They contain checklists, with no entities, columns, endpoints, DTOs or state machines. An engineer cannot build from them. | Rewritten as real design documents: [02](02-Domain-Model.md), [03](03-Architecture.md), [04](04-Data-Model.md) and [05](05-API-Specification.md). |
| F-17 | S2 | Requirements, delivery status, CI SHAs and evidence process are mixed into one PRD. Requirements go stale every time CI runs. | Keep requirements stable. Move status to the release ledger and evidence process to [09-Testing-Strategy](09-Testing-Strategy.md). |
| F-18 | S3 | Document 14 is 95 KB, mostly a pasted register in a Markdown table. | Use the machine-readable CSV in `traceability/`, with a short strategy document. |
| F-19 | S2 | **The "Reels absent" bug has a likely design root cause.** Features are toggled with compile-time `--dart-define` flags (`ENABLE_COMMUNITY_REELS`) *and* server flags (`COMMUNITY_REELS_ENABLED`). Offline and connected APK variants then disagree. | Use one server-driven `GET /capabilities`, cached on the client. Compile-time flags only *permit* a feature and never enable it. See [ADR-0010](adr/0010-server-driven-capabilities.md). |
| F-20 | S2 | **Cost ceiling versus components.** The USD 20/month staging budget covers Postgres, Redis, API, workers, ClamAV (needs about 1.2 GB RAM), S3 and LiveKit. | Collapse into one VM or container host: API, worker and ClamAV on one 4 GB box, managed Postgres free or low tier, S3-compatible storage (R2 or B2), and LiveKit Cloud's free tier only when calls are enabled. Use Postgres as the job queue to drop the Redis requirement for jobs. See [ADR-0005](adr/0005-postgres-outbox-and-jobs.md) and [11](11-Operations.md). |
| F-21 | S3 | Sentences such as "same as Instagram" and "same as WhatsApp" stand in for specifications. | Replaced by explicit behaviors in [08-UX-Design](08-UX-Design.md). |
| F-22 | S2 | No RBAC matrix exists. Branch Verifier, Branch Admin, Moderator, Super Admin, Content Manager and Religious Representative are named but never defined. | See [07 §2](07-Security-and-Privacy.md#2-roles-and-permissions). |
| F-23 | S2 | Nepal's **Individual Privacy Act 2075 (2018)** and app-store data-deletion rules are not mentioned. | Added to [07](07-Security-and-Privacy.md) as compliance inputs for RG-07. |
| F-24 | S3 | The frozen spec has 260 edge cases but no mapping to automated tests. | Every EC ID is assigned a test layer in the traceability CSV. |

### 2.4 Things the current documents get right (keep them)

- Account and Person are separate (PROF-FR-001). This is the single most important modelling decision.
- Derived relationships come only from verified direct edges (REL-FR-001), and the app never invents a cultural term (REL-FR-012).
- Dates keep their original calendar, value and precision (CAL-FR-002).
- Rules are versioned data that a human approves (JUT-FR-002, REL-FR-013).
- Notifications are idempotent per occurrence, recipient, kind and channel, and eligibility is rechecked at send time.
- Fictional data in staging, plus evidence discipline (exact SHA, device, Pass/Fail/Blocked).

---

## 3. Decisions required from Jyphra (blocking)

| ID | Decision | Default proposed here | Blocks |
|---|---|---|---|
| D-01 | OTP channel for GA: email, SMS or both | **Deferred (9 Dec 2026):** email stays primary for the pilot; decide GA primary from pilot data. | R1 GA |
| D-02 | Accept the mutual-consent trust model (F-02) | ✅ **Decided (9 Dec 2026):** accepted as proposed. Parent–child only, both verified adult accounts must accept, post-hoc sample review with deadline and escalation. | R0 pilot |
| D-03 | Default ceremony audience (F-07) | ✅ **Decided (9 Dec 2026):** descendants of the organizer's grandparents plus spouses, shown and editable before publish; adds the "both families" marriage preset. | R0 pilot |
| D-04 | Calendar dataset owner and coverage (F-08) | **Pending Jyphra check (9 Dec 2026):** a Jyphra reviewer compares the in-code BS 2000–2090 table against an official patro and names a maintainer. Until then every year stays `unverified` and `calendar.bsConversionApproved` stays off. | R0 pilot |
| D-05 | Reminder time, quiet hours, same-day policy (F-09) | ✅ **Settled:** 08:00 NPT, quiet hours 21:00–07:00, publication push represents both | — |
| D-06 | Phased scope replacing BAC-020 (F-03) | [10-Delivery-Plan](10-Delivery-Plan.md) | Planning |
| D-07 | Minimum age (F-11) | **Decided (9 Dec 2026): enforcement stays off for the pilot.** The age floor of 16 and the 16–17 rules are built behind `MIN_AGE_ENFORCEMENT_ENABLED=false`. Analytics excludes known minors regardless. | R0 pilot |
| D-08 | Cultural reviewers and Nata/Saino and Jutho sign-off (RG-02) | Named people, required before guidance flags turn on | R1 guidance |
| D-09 | Reactions on posts | Yes, a single "namaste" reaction with no counts shown publicly | R1 |
| D-10 | Calls in R1 or R2 | R2 | Scope |
| D-11 | Who can register at GA (added from readiness review G-05) | **Invite-only at GA too.** Every sign-in needs an access invite issued by a linked member or an admin. Find-my-family suggestions are limited to the neighbourhood of the issuer's Person (07 §4). Open sign-up would need a new decision, plus a vouching step before any suggestion is shown. | R1 GA |
| D-12 | Reminder cases D-05 does not cover (G-17): early events, late publish, relatives abroad. This *extends* D-05 and doesn't reopen it. | ✅ **Decided (9 Dec 2026):** (a), (b) and (c) accepted. Built in E4-7 behind `CALENDAR_REMINDER_EDGES_ENABLED`; set it to `true` in pilot config. Device-timezone quiet hours stay opt-in per member. | R0 pilot |
