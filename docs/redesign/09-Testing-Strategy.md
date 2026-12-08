# 09 · Testing strategy and release acceptance

## 1. Test pyramid

| Layer | Tooling | Scope | Gate |
|---|---|---|---|
| Unit | Jest (API), `flutter test` | Pure logic: FlexibleDate, BS conversion, kinship path and labels, audience rule evaluation, policy functions, debouncing | Every PR |
| Shared fixtures | One JSON fixture set run by **both** TS and Dart | Calendar conversion, month lengths, NPT boundaries, kinship labels, Jutho matrix | Every PR |
| Integration | Jest with Testcontainers (Postgres 16, MinIO, ClamAV, Mailpit) | Transactions, constraints, concurrency (parallel accept, redeem, RSVP), outbox and dispatcher with a virtual clock | Every PR |
| Contract | OpenAPI diff, generated SDK compile, Schemathesis-style negative fuzzing | Breaking-change detection, error codes | Every PR |
| Authz matrix | Table-driven tests from [07 §2](07-Security-and-Privacy.md#2-roles-and-permissions) | Every role × action × scope | Every PR |
| Widget and golden | Flutter widget tests and golden images in `ne` and `en` at 1.0× and 2.0× text scale | Calendar grid, onboarding, event detail, Reels states | Every PR |
| E2E API | Scripted journeys against a booted stack | The R0 core journey (01 §5), E2E-001…016 | main and nightly |
| Mobile E2E | Patrol (Flutter) on an Android emulator and iOS simulator | Onboarding, calendar, publish, RSVP, chat | nightly and release candidate |
| Device acceptance | Manual scripts on physical Android and iPhone, signed builds | Push delivery, background behavior, camera and media, calls | Release candidate |
| Non-functional | k6 (load), ZAP (DAST), Lighthouse (admin), accessibility scanner, restore drill | NFR-* | Before GA |

## 2. Required concurrency and race tests

| Case | Expected result |
|---|---|
| Two accounts redeem the same invitation in parallel | One succeeds and the other gets `INVITE_USED`. One claim. |
| Both sides accept a link request at the same moment | One edge, one audit event, status `committed` |
| Accept while a competing claim for the same Person is pending | `needs_review`, no edge |
| An RSVP double-tap with the same Idempotency-Key | One row, version 1, one organizer notification |
| Dispatcher run by two workers | Each intent is sent at most once |
| Reschedule while the reminder is dispatching | The fence suppresses it, or exactly one is sent with the correct date |
| Removed from a group while connected to the WebSocket | The next frame is `membership.revoked`. A subscribe retry is rejected. |
| An edge is reverted while that relative's reminder is being dispatched (G-02) | Zero sends to the removed relative across 200 randomized interleavings (AC-REV-3) |
| An edge is archived, then the removed relative reads profile fields in the same second (G-03) | Relatives-level fields are omitted. A stale kinship row is never used (AC-PRF-04-3). |
| The second acceptance of a newcomer link races with a verifier creating the same child Person | Exactly one Person. The link is `needs_review` or committed against the existing Person, never two Persons (AC-GEN-06-3). |
| The dispatcher and the audience re-resolve job run concurrently | Intents for the stale event are deferred, never sent until the flag clears (I-11) |

## 3. Fixture data

- `fixtures/families/three-generations.json`: grandparents (one deceased, no account), parents, children, an in-law, same-name cousins and an unrelated control family. All of it is fictional.
- `fixtures/calendar/*.signed.json`: conversion pairs, month edges, the NPT midnight cases and known observances. Signed by the cultural reviewer, with the signature recorded in `rule_fixture.signed_by`.
- `fixtures/kinship/nata-v0.2.json`: the 71 workbook rows with their validation cases, as candidates.

- `fixtures/families/acceptance-family.json`: the doc 14 §2 family (Bhakta … Ravi, Bikash), used by every `AC-` test.
- `packages/test-fixtures/matching/*.json`: fixtures M-01…M-12 from doc 15 §8.

Acceptance criteria for redesign items are in [14-Acceptance-Criteria](14-Acceptance-Criteria.md). A test cites its `AC-` ID in its name, exactly as EC tests cite `EC-` IDs (§4). `scripts/coverage-ec.ts` covers both prefixes.

## 4. Mapping edge cases to tests

All 260 frozen edge cases are listed in [traceability/requirements-map.csv](traceability/requirements-map.csv), each with a **test layer** assigned by module. An EC counts as covered when a test whose name contains its ID (for example `it('EC-0013 rejects older OTP …')`) passes on the candidate SHA. The `scripts/coverage-ec.ts` script greps the test reports and fails the RC pipeline when a mandatory EC for the target phase has no passing test.

## 5. Evidence rules

These rules carry over from the original pack because they are sound:

- Record each result against the **exact SHA, artifact SHA-256, build variant and capabilities, API revision, device and OS, and fixture ID**.
- Each result is exactly one of **Pass, Fail or Blocked**. A green neighbouring job never counts as evidence.
- Keep these levels separate: **fixture**, **emulator or simulator**, **offline preview**, **provider-accepted** and **device-received**.
- Results live in `RELEASE_ACCEPTANCE_LEDGER.csv` in the repo, never in prose documents.

## 6. Release gates

| Gate | Owner | Exit criteria | Phase |
|---|---|---|---|
| RG-01 Scope | Product Owner | Phase dispositions signed (D-06) | R0 |
| RG-02 Domain | Religious Representative | Calendar fixtures signed (R0). Nata/Saino and Jutho rule sets approved (enables guidance flags). | R0 partial, R1 |
| RG-03 Data | Data Steward | Import dry run, reconciliation and rollback rehearsed | R1 |
| RG-04 Functional | QA | All requirements for the phase pass, and every mandatory EC is covered | each |
| RG-05 Security | Tech Lead | Threat model closed, no open critical or high findings, pentest done | R1 |
| RG-06 Performance | Engineering | k6 at target load meets NFR-PERF, with the 10k WS test | R1 |
| RG-07 Privacy | Privacy and Legal | Visibility, minors, location, export, deletion and the Privacy Act review | R0 (pilot data), R1 |
| RG-08 A11y and i18n | UX and QA | Golden and accessibility suite, usability study (08 §6) | R0 partial, R1 |
| RG-09 Operations | Ops | Alerts, runbooks, restore drill within RPO and RTO, on-call | R1 |
| RG-10 Distribution | Release | Signing, store declarations, deletion URL | R1 |
| RG-11 UAT | Business Owner | Family representatives accept the critical journeys | R1 |
| RG-12 Go-live | Release Mgr and Super Admin | Go/no-go, rollback plan, incident command named | R1 |

**R0 pilot entry** requires these gates: RG-01, RG-02 (calendar fixtures only), RG-04 (R0 scope), RG-07 (fictional-data scope) and RG-08 (golden suite).

## 7. Device matrix (A-16)

Push delivery, background behaviour and camera or media flows are proved on **physical devices**. The matrix leans on brands common in Nepal, because their battery managers kill background apps aggressively, and that directly threatens the ≥ 99% reminder target.

| # | Device class (example) | OS | Why it's in the matrix | Required for |
|---|---|---|---|---|
| D-1 | Xiaomi / Redmi (MIUI or HyperOS), 4 GB | Android 13–14 | Aggressive autostart and battery restrictions. Largest Android share in Nepal. | R0 pilot entry |
| D-2 | Samsung Galaxy A-series (One UI) | Android 14–15 | "Sleeping apps" list, widely used | R0 pilot entry |
| D-3 | Realme or Oppo (ColorOS) | Android 12–14 | Background freezing | R0 pilot entry |
| D-4 | Vivo (Funtouch or OriginOS) | Android 12–14 | Background high-power limits | R1 |
| D-5 | Low-end 2 GB device (Android Go or similar) | Android 8–10 (API 26–29) | Supported minimum (01 §7). Memory pressure. | R0 pilot entry |
| D-6 | Google Pixel or Android One | Android 15–16 | Reference stock behaviour | R0 pilot entry |
| D-7 | iPhone SE (2nd gen) or similar | iOS 15–16 | Supported minimum. Small screen. | R0 pilot entry |
| D-8 | Recent iPhone | iOS 18+ | Current behaviour, Focus modes | R0 pilot entry |
| D-9 | Android tablet (any) | Android 13+ | Layout at large width | R1 |

**Per device, record:**

1. Install of the signed build (APK or IPA SHA-256).
2. Sign-in and profile.
3. Announcement push received while the app is in the background and while it has been killed.
4. 08:00 reminder received after the phone has been idle overnight (Doze or idle).
5. Deep link opens the authorized event.
6. Photo crop and upload.
7. Reels playback.
8. Text at 200%.

Also record whether the in-app "allow background activity" guidance was followed, because on D-1, D-3 and D-4 it changes results. Report results per device row, as Pass, Fail or Blocked, with timestamps. **Emulator results never fill a device row.**

**OEM mitigation that must ship before the pilot:** an in-app checklist screen (shown once, then in Settings → Notifications) that deep-links to the OEM's battery and autostart settings where the OS exposes them, and explains in plain Nepali and English why reminders need it.
