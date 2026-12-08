# Development readiness review · Nepali Bansawali spec set

| | |
|---|---|
| Reviewed | 8 December 2026 |
| Scope | All 15 files in the project folder: README, 00–13 |
| Lenses | Senior product owner, project manager, software architect |
| Not reviewed | The ADRs (`adr/0001–0011`), `traceability/requirements-map.csv`, the frozen v1.1 register and the repo itself. The README and docs cite them, but they are **not in this folder**. |
| Source docs | Read only. Nothing was changed. |

---

## 1. Verdict

**Ready to continue development on the next code batches. Not ready to build the R0 pilot end to end, and well short of GA.**

This is a strong document set. It is better than most I would expect at this stage. It has a clear domain model, real invariants, state machines, a schema, an API inventory, threat model, test gates and a codebase reconciliation. An engineer can pick up work today. Three things stop me from saying "fully ready":

1. **Everything is still "Proposed".** Decisions D-02, D-03, D-04 and D-07 block the R0 pilot and nobody has signed them. D-04 (approve the BS calendar dataset) alone blocks BS date of birth and every reminder for a BS-dated event.
2. **The set points to artifacts that are not here.** The per-requirement acceptance criteria and edge cases live in the frozen register and the traceability CSV. Neither is in the folder, so as shared, this set has **no acceptance criteria for any requirement**. The 11 ADRs are also missing.
3. **A few domain rules that the core journey depends on are ambiguous or contradict each other** (section 3). The worst is that mutual-consent linking can't onboard a brand-new user as written, and that reverting a link doesn't stop event alerts.

| Work | Go? | Why |
|---|---|---|
| Next batch from doc 13 §6: capabilities endpoint, BS-approval switch (kept off), event cards and roster | **Go** | Self-contained, well specified, no external decision needed |
| Stage 2: mutual-consent linking, Find my family | **No-go yet** | Needs D-02, the matching algorithm, and the fixes in 3.1 and 3.2 |
| Stage 3: ceremony loop for BS-dated events | **No-go yet** | Needs D-03, D-04 and the timing gaps in 3.4 |
| R0 pilot | **No-go yet** | Needs the four R0 decisions, acceptance criteria and the pilot plan |
| R1 GA | **No-go** | Missing retention policy, legal docs, production budget, import format, real-data beta and the SMS provider |

---

## 2. What is strong (keep it)

- **Account ≠ Profile ≠ Person**, claims, and verified-only edges. This is the right core model and it already exists in code.
- **Invariants with an enforcement column** (02 §3). Rare and very useful.
- **Postgres outbox and intents** with an idempotency key on (occurrence, recipient, kind, channel). Exactly-once reminders by construction.
- **Audience snapshot at publish**, a 404 rather than 403 for things you can't see, and lock-screen-safe push text. The privacy posture is serious.
- **Virtual-clock tests** for NPT midnight and the 08:00 reminder (06 §7), plus the race-condition test list (09 §2).
- **Doc 13 (codebase reconciliation)**: it stops a rewrite and turns the redesign into targeted amendments. This is the most valuable document in the set.
- **Release gates with named owner roles** (09 §6) and evidence discipline (exact SHA, Pass/Fail/Blocked).

---

## 3. Contradictions and design gaps

Severity uses the same scale as doc 00. **S1** blocks a correct design or creates privacy risk. **S2** causes rework or slip. **S3** is clarity.

### 3.1 Domain and privacy logic

| # | Sev | Issue | Where | Recommendation |
|---|---|---|---|---|
| G-01 | **S1** | **Mutual consent can't onboard a new user as written.** The core journey (01 §5 step 2b) has a newly registered, *unlinked* account say "this is my father". But mutual consent needs "two verified adult accounts" (01 GEN-06, 07 §4), and `link_request` needs a `child_person_id`. An unlinked account has no Person. Nowhere does it say when the newcomer's Person is created (`claim.via='self_new'` hints at it) or whether "verified" means OTP-verified or already linked. | 01 §5, GEN-06; 02 §4.3; 04 `link_request`, `claim`; 07 §4 | Write the rule: on acceptance, create the child Person from the profile (`created_via=self_claim`) and its claim in the same transaction as the edge. Define "verified account" (OTP-verified plus adult age attested). State whether the *parent* side must already be linked. |
| G-02 | **S1** | **Reverting an edge doesn't stop alerts.** The send-time recheck (06 §4) checks snapshot membership, account, claim, block and preference. It never rechecks the graph. If a verifier reverts a sampled mutual-consent edge, the people it wrongly connected keep getting reminders and can still open the event. That is the exact leak the success measures call a release blocker. | 06 §4, ADR-0007, 02 §4.3 | When an edge is archived, re-resolve the audience of every published event whose snapshot used it, and create a new revision (or a suppression list). Add a race test: "edge reverted after publish → no reminder". |
| G-03 | **S1** | **Visibility reads a lazily stale cache.** Field visibility uses kinship-cache distance (07 §3), and stale rows are recomputed lazily (04 §4). After a revert, a stale row can still grant "relatives" access. The audience query avoids the cache for this reason. Visibility doesn't. | 04 §4, 07 §3 | Check `graph_version` on read and treat a stale row as "not related" until recomputed, or invalidate eagerly on archive. |
| G-04 | S1 | **"Relatives" is never defined numerically.** Visibility levels `immediate_family / relatives / members` drive most of the privacy model, but the distance threshold for "relatives" isn't stated. | 01 PRF-04, 07 §3 | Set it (for example ≤ 4 edges, matching the old F-07 default) and put it in config. |
| G-05 | S1 | **Who can register at GA?** The pilot is invite-only (IAM-01). Nothing says what happens at GA. With open sign-up, *Find my family* becomes a way for any stranger to enumerate the family's names, generations and branches. | 01 IAM-01, 05 family-suggestions | Decide: invite-only forever, or open sign-up with suggestions shown only after a relative vouches. Add it as decision D-11. |
| G-06 | S2 | **Two kinds of "invite" are mixed up.** The sign-in allowlist (`NOT_INVITED`) and the exact-Person invitation (GEN-05) are separate things. Nothing specifies who manages the allowlist or how. | 05 Identity, 01 GEN-05 | Name them differently (for example "access invite" and "Person invitation") and add the allowlist requirement. |
| G-07 | S2 | **Minimum age 16 vs. minor < 18.** A 16 or 17 year old can self-register (IAM-08), but 07 §3 treats under 18 as minor with locked fields. PRF-10 (minors) is R1 while IAM-08 is R0. Guardians appear in 00 F-11 but have no table, endpoint or flow. | 01 IAM-08, PRF-10; 07 §3; 04 `person.is_minor` | Decide whether 16–17 year old accounts get minor defaults. Add a guardian relation and flows, or say that R0 has no minors at all. |
| G-08 | S2 | **Person kinds disagree.** The PRD lists living, deceased, child, non-user and historical. The schema enum has only living, deceased and historical. | 01 GEN-01, 02 glossary, 04 `person_kind` | Keep the enum of three. Make "child" mean `is_minor` and "non-user" mean "has no active claim". Fix the PRD wording. |
| G-09 | S2 | **The link states disagree.** PRF-07 lists `unlinked, pending, linked, correction_requested, rejected`. The state machine has `pending_consent, in_review` and no `rejected` state (rejection returns to `unlinked` with a reason). | 01 PRF-07, 02 §4.1, 04 `profile.link_state` | Use the 02 §4.1 machine as the authority and update PRF-07. |
| G-10 | S2 | **The definition of "material change" differs.** 02 §4.4 says date, cancellation and audience. 06 §2 adds time and venue. | 02 §4.4, 06 §2 | Use the 06 list in both places. A venue change should trigger "changed". |
| G-11 | S2 | **Audience edge cases are open.** (a) An *unlinked* organizer has no Person, so the D-03 default resolves to nobody. Can they publish? (b) A wedding needs **both** families, and the default leaves out the spouse's side. (c) A relative who joins *after* publish isn't in the snapshot. Do they get invited? | 06 §4, 01 EVT-02 | Write the three rules. For (b), add a "both families" preset for marriage. For (c), say whether a late claim adds the person to future revisions. |
| G-12 | S2 | **Elders can't take part as the personas describe.** Hajurba "can be helped to register by a relative". But there is no assisted registration, no proxy RSVP for relatives without the app, and no shared-device handling. The pilot is email OTP and many elders have no email (00 F-01). | 01 §2 vs. §5–6 | Add assisted onboarding and "RSVP on behalf of" (organizer or close relative) as R0 or R1 requirements, or remove the promise from the persona. |
| G-13 | S2 | **Post-hoc sampling isn't defined.** The rate, which link requests get sampled, the review deadline and what happens if nobody reviews are all missing. "Clear parent–child match" is never defined either. | 01 GEN-06, ADR-0004 | Set a sample rate (for example 100% in the pilot, then 20%), a review SLA, and the match threshold. |
| G-14 | S2 | **Matching and duplicate scoring are unspecified.** Find my family is step 2 of the core journey, but the features, weights, threshold and Devanagari↔Latin transliteration scheme aren't defined. Search (SRCH-01) depends on the same normalization. | 01 GEN-08, SRCH-01; 04 `person_name.normalized` | Write a short matching spec: inputs, scoring, threshold, the transliteration table, and fixtures with same-name cousins (already in 09 §3). |

### 3.2 Calendar and time

| # | Sev | Issue | Where | Recommendation |
|---|---|---|---|---|
| G-15 | S1 | **The dataset contradicts the "never extrapolate" rule.** The code covers BS 2000–2090, but official month-length tables are published only a few years ahead. The 06 example cites sources for 2070–2083. Years after about 2083 must be projected. 06 requires a `confidence: official|provisional` flag per year, but doc 13 doesn't confirm the code has one. | 06 §1, 13 §2 and §3.6 | Make D-04 approval cover the provenance of each year. Mark unverified years provisional before the switch is turned on. |
| G-16 | S2 | **Dates before BS 2000 (1943 AD).** Any elder born before 1943 and every historical ancestor falls outside the dataset. FlexibleDate can store them, but nothing says how the UI, validation or birthday logic handles a BS date that can't be converted. | 02 §5, 06 §1 | State it: store the BS value with no `adDate`, show it as "BS only", and skip birthday alerts. |
| G-17 | S2 | **Reminder timing gaps.** (a) A timed event that starts before 08:00 (an early puja) gets its reminder after it starts. (b) Publishing at 22:00 for tomorrow defers the announcement to 07:00, and the reminder follows at 08:00: two pushes an hour apart. The same-day merge rule doesn't cover this. (c) Quiet hours are in NPT, so a relative in London gets the 08:00 NPT reminder at 02:15. That relative is a named persona. | 01 EVT-04, 06 §5, 01 §2 | (a) Send the reminder at the earlier of 08:00 or start minus 2 h. (b) Merge the two when they fall within, say, 3 h. (c) Decide whether quiet hours follow the device's timezone. Ask the owner, because D-05 was signed without these cases. |
| G-18 | S3 | **"Local time alongside" is a persona promise with no requirement.** | 01 §2, CAL/EVT | Add a requirement to show the event time in the device timezone too. |

### 3.3 Architecture, API and data

| # | Sev | Issue | Where | Recommendation |
|---|---|---|---|---|
| G-19 | S2 | **Introducing `/v1` may break shipped builds.** 05 adds a `/v1` prefix to existing controller paths. Doc 13 doesn't say whether the repo already uses it. | 05 §1 | Check the repo. If it's new, serve both paths for one release. |
| G-20 | S2 | **Redis is both optional and required.** 03 and 11 say staging needs no Redis. Doc 13 says the code uses Redis for OTP throttling (repo ADR-005). | 03 §1, 11 §1, 13 §2 | Either budget a small Redis in staging or add a Postgres throttle fallback. |
| G-21 | S2 | **The 4 GB staging VM is tight.** ClamAV needs about 1.2 GB and briefly about twice that while reloading signatures. API, worker and Caddy share the rest. | 03 §7, 11 §1 | Load-test the VM. Have a fallback ready (an 8 GB VM, or scanning on a schedule). |
| G-22 | S2 | **The frozen NFRs are oversized for the product.** 1M Persons, 100k users, 10k WebSockets and 99.9% availability, for one extended family on a USD 20 staging budget with no production budget. These numbers will drive cost and test effort. | 01 §7, 09 RG-06 | Re-baseline the NFRs for realistic numbers (for example 20k Persons, 2k users, 500 concurrent sockets) through change control. Keep the big numbers as a stretch. |
| G-23 | S2 | **No metrics or alerting backend.** 03 and 11 rely on Prometheus metrics, OpenTelemetry and alerts, but the staging footprint has only Sentry. Nothing hosts Prometheus or Grafana, and nobody is named to receive the alerts. | 03 §6, 11 §1 and §3 | Pick a stack (for example Grafana Cloud free tier) and an alert route. |
| G-24 | S2 | **The logical schema has gaps against the PRD.** There are no tables for follow, guardian, household, reaction, capability cohort, push receipt or birthday calendar choice. The authority is the migrations, but the doc is incomplete. | 04 vs. 01 | Add them, or point to the migration for each. |
| G-25 | S2 | **The API inventory has gaps against the PRD and doc 06.** Missing: `POST /notifications/{intentId}/received` (06 §6), the runtime calendar dataset download (06 §1), follows (NTF-07), reactions (D-09), birthdays and memorials, the kinship path explanation (KIN-04), device registration, data export or subject access, guardians, and the access-invite allowlist. | 05 | Add them to the inventory, with their phase. |
| G-26 | S3 | **A Prisma leftover.** The 03 §4 module layout says `platform/ … prisma`. The repo uses raw `pg` (03 §3, 13 §4). | 03 §4 | Delete the reference. |
| G-27 | S3 | **Undefined limits.** Chat attachment and evidence file size and type limits (CHAT-FR-004) and which push categories quiet hours cover (chat?) aren't stated. | 01 MSG-03, 04 `media_object` | Give the values. |

### 3.4 Scope and phase inconsistencies

| # | Sev | Issue | Where |
|---|---|---|---|
| G-28 | S2 | **Reactions** are R2 in 01 §4, but R1 in D-09, COM-03 and 10 Stage 5. |
| G-29 | S2 | **Follows**: NTF-07 is R1 and the birthday audience (LIFE-01, R1) depends on it, but 01 §4 and 10 Stage 6 say "follows-based feeds" are R2. Say that follows ship in R1 and feeds in R2. |
| G-30 | S2 | **The phase plan ignores what's already built.** Doc 13 says CMS, map, follows, broadcasts, import and branch admin exist. Doc 10 Stage 1 still lists building the calendar package and media pipeline, which already exist. The phase table and durations need redoing from the gap list. |

---

## 4. Missing artifacts

Rated against what a team needs before writing R0 code.

| # | Artifact | Status | Needed for | Priority |
|---|---|---|---|---|
| A-01 | **Signed decisions D-01 to D-10** (plus D-11 on GA registration) | All proposed, D-05 settled | R0 | P0 |
| A-02 | **Acceptance criteria for each requirement** | Only in the frozen register and traceability CSV, neither of which is in this folder. New `X-` and redesign items (GEN-06, EVT-10, capabilities, link states) have none anywhere. | Every story | P0 |
| A-03 | **ADRs 0001–0011 and the traceability CSV** | Linked but not present | Engineering, QA | P0. Add them or confirm where they are in the repo. |
| A-04 | **R0 backlog**: epics, stories, estimates and a Definition of Ready and Done | Doc 10 has stage durations only, for an assumed team of 5.5 people | Sprint planning | P0 |
| A-05 | **RACI with real names**: product owner, Jyphra sign-off, Religious Representative, Data Steward, Privacy owner, verifiers for the pilot branches, on-call | Roles only | Gates RG-01…12, decisions | P0 |
| A-06 | **Matching and transliteration spec** (G-14) | Missing | Stage 2 | P1 |
| A-07 | **Pilot plan**: cohort, recruitment, how fictional families are run, feedback channel, exit metrics, and a **real-data closed beta** between R0 and GA | R0 uses only fictional data and R1 goes straight to the real family. That's a big jump. | Stage 4 | P1 |
| A-08 | **Risk register** with owners | Spread across docs | PM | P1 |
| A-09 | **Data retention schedule** for messages, media, audit, OTP, deleted accounts and import evidence | MSG-08 says "follow the policy", but no policy exists | RG-07, store review | P1 |
| A-10 | **Legal and policy documents**: privacy notice, terms, community guidelines for moderation, ROPA (07 §6, "to be created"), removal path for living non-users, and a subject access and export flow. Check whether **GDPR or UK GDPR** applies to relatives living abroad. Nepal's main law is still the Privacy Act 2075, and a data protection bill has been discussed, so recheck before GA. | Missing | RG-07, RG-10 | P1 |
| A-11 | **Import source spec**: what the existing bansawali looks like (paper, Excel, GEDCOM?), the field mapping and cleaning rules | Missing | GEN-14, RG-03 | P1 for R1 |
| A-12 | **Production budget and cost model**, including SMS in Nepal, store accounts, LiveKit and backups | "Approved at GA" | GA | P1 |
| A-13 | **SMS provider choice** for D-01, plus Nepal telecom sender-ID rules | Missing | GA | P2 |
| A-14 | **Product analytics spec** | The success measures (≥ 90% onboarding, ≥ 60% linked in 7 days, ≥ 50% RSVP) can't be measured without events, which also need a privacy review | Pilot exit | P1 |
| A-15 | **Admin portal UX** | Doc 08 covers mobile only. Verifier, moderator and rule-set screens have no inventory or states. | Admin work | P2 |
| A-16 | **Device test matrix** | Should include the Android brands common in Nepal that aggressively kill background apps (Xiaomi, Realme, Vivo, Samsung). This affects the 99% reminder target. | RC acceptance | P2 |
| A-17 | **Branching and release strategy** | All work lands on one long-lived draft PR #5 (416 commits). There's no plan to cut it into mergeable pieces. | Engineering flow | P2 |

---

## 5. What to do before coding beyond the next batch, in priority order

**P0. This week, before Stage 2 starts**

1. **Get Jyphra's sign-off on D-04, D-02, D-03 and D-07**, in that order. D-04 is the critical path. Include the per-year provenance from G-15.
2. **Fix the S1 domain gaps** with short amendments to docs 02, 06 and 07: G-01 (the newcomer's Person on mutual consent), G-02 (alerts after an edge revert), G-03 (stale cache), G-04 (define "relatives") and G-05 (GA registration, as new decision D-11).
3. **Bring the acceptance criteria into the set.** Add the traceability CSV, ADRs and frozen register to the project, or link their repo paths. Write Given/When/Then criteria for every redesign item that isn't in the frozen register (GEN-06, EVT-10, the capabilities endpoint, the link states).
4. **Build the R0 backlog** from the doc 13 gap list, with estimates, and confirm the team you actually have. Doc 10 assumes 2 mobile, 2 backend, 1 QA and 0.5 platform engineers.
5. **Name people for each role** (A-05).

Meanwhile, engineering can safely start doc 13 §6 batches 1–3.

**P1. Before the R0 pilot**

6. Fix the S2 consistency items in one cleanup PR: G-07 to G-11, G-17, G-19, G-20, G-26, and G-28 to G-30.
7. Write the matching and transliteration spec (G-14) and the sampling policy (G-13).
8. Write the pilot plan (A-07), the analytics spec (A-14) and the risk register (A-08).
9. Settle the staging infrastructure: Redis or a Postgres throttle (G-20), VM sizing (G-21) and a metrics and alerting stack (G-23).

**P2. Before GA**

10. Re-baseline the NFRs (G-22), and write the production budget (A-12) and SMS provider choice (A-13).
11. Retention schedule, legal documents and privacy review (A-09, A-10), import spec (A-11), elder support (G-12) and the admin UX (A-15).
12. Device matrix (A-16) and a plan to split PR #5 (A-17).

---

## 6. Sources checked outside the docs

- Nepal's main privacy law is still the Privacy Act 2075 (2018), and a separate data protection bill has been discussed: [DLA Piper: Data protection in Nepal](https://www.dlapiperdataprotection.com/?c=NP&t=law), [Niti Partners Q&A](https://nitipartners.com/case/nepal-data-protection-law/), [Privacy Act 2075 (English text, ADB)](https://lpr.adb.org/sites/default/files/resource/%5Bnid%5D/nepal-the-privacy-act-2075-2018-english.pdf).

---

## 7. Resolution status (updated 8 Dec 2026, after documentation batches 1–4)

Details of each change are in [CHANGELOG.md](CHANGELOG.md). "Documented" means the spec is now complete and consistent. The code work is in [16 · R0 backlog](16-R0-Backlog.md).

| Items | Status |
|---|---|
| G-01 … G-30 (all gaps) | **Documented.** G-17 is raised as decision **D-12** with proposals, because D-05 itself is settled and isn't reopened. G-05 is raised as decision **D-11**. |
| A-02 acceptance criteria | Documented: doc 14 (frozen IDs stay in the CSV) |
| A-03 ADRs and CSV | **Already present.** `adr/` and `traceability/` are in this folder. This review missed them. |
| A-04 backlog | Documented: doc 16 |
| A-06 matching spec | Documented: doc 15 |
| A-07 pilot plan, A-14 analytics | Documented: doc 18 |
| A-08 risk register | Documented: doc 17 §5 |
| A-09 retention, A-10 legal, A-11 import | Drafted: doc 19. **A-10 needs a Nepali lawyer's review before GA.** A-11 needs the owner to say what form the existing bansawali is in. |
| A-12 production budget, A-13 SMS | Drafted: doc 11 §7–§8. Needs owner approval and provider quotes. |
| A-15 admin UX | Documented: doc 08 §8 |
| A-16 device matrix | Documented: doc 09 §7 |
| A-17 branching | Documented: doc 12 §7. Executing it needs owner approval. |
| **A-01 signed decisions D-01…D-12** | **Open: owner action.** Nothing in the docs can close this. |
| **A-05 real names in the RACI** | **Open: owner action.** Doc 17 §1 has the slots. |

**Updated verdict.** The documentation is now complete enough to build every ungated R0 story (doc 10 Stage B). The R0 pilot is still blocked by owner actions only: sign D-02, D-03, D-04, D-07, D-11 and D-12, name the roles, and confirm the team.
