# R0 release candidate 1: backend only

Status: **release candidate, not a production release.** Tag `r0-rc1` on `feat/application-completion` (draft PR #5). `main` and `develop` are untouched. Deploying this tag, the gate sign-offs and the pilot itself still need the owner's explicit go-ahead.

- Date: 10 Dec 2026
- Scope: `services/api`, `database/migrations`, `packages/*`. No mobile or admin build is part of this candidate (owner decision, 10 Dec 2026).
- Code commit tested: `7cec5e20` (the tag sits on the docs-only commit that adds this file)

## 1. What is in it

| Area | Stories |
|---|---|
| Platform | E0-1…E0-6 (validation, typed config, api/worker roles, strict TS and ratchets, ESLint, chat push via Redis, batched FCM push) |
| Identity | E1-1/E1-2 age floor and minor rules (built, **off** for the pilot per D-07), E1-3 access invites, E1-4 capabilities metadata, E5-1 Resend email OTP provider |
| Calendar data | E2-1 per-year confidence, E2-2 audited BS conversion gate (**off**), E2-5 BS-only dates, E2-6 device-local time |
| Genealogy | E3-1 matching and transliteration, E3-2 Find my family, E3-3/E3-4 mutual-consent linking (D-02), E3-5 review queue, escalation and revert (AC-REV-1), E3-6 edge-archive cascade, E3-7 RELATIVES visibility |
| Events | E4-1 RSVP roster, E4-2 event card in chat, E4-3 event group, E4-4 RSVP on behalf, E4-5 default audience preview and both-families preset (D-03), E4-6 unlinked organizer and late claimers, E4-7 reminder edge cases (D-12) |
| Pilot | E5-5 first-party analytics (**off**) with member opt-out (F-2) |
| Release blockers fixed | B-1 age check uses an exact AD date of birth (new members were blocked from chat); B-2 organizer RSVP notices coalesced per 2 minutes (AC-EVT-07-2) |

Migrations to apply, in order: **077–096** (083, 089 and 094 were reserved and never created). Each has a `.down.sql`.

## 2. Switches for the pilot

| Setting | Where | Pilot value | Why |
|---|---|---|---|
| `EMAIL_PROVIDER` | env | `resend` | E5-1 |
| `RESEND_API_KEY` | secret store | set | never committed |
| `EMAIL_SENDER` | env | `onboarding@resend.dev` until a domain is verified | **delivers only to the Resend account owner** until then |
| `CALENDAR_REMINDER_EDGES_ENABLED` | env | `true` | D-12 decided |
| `MIN_AGE_ENFORCEMENT_ENABLED` | env | `false` | D-07: off for the pilot |
| `ANALYTICS_ENABLED` | env | `false` unless the owner turns it on (then `ANALYTICS_HASH_KEY` ≥ 32 chars is required) | E5-5 |
| `calendar.bsConversionApproved` | audited setting | `false` | D-04 on hold |
| `linking.mutualConsentBranches` | audited setting | all | D-02 decided |
| `linking.sampleReviewDeadlineDays` | audited setting | 7 | pilot |
| `linking.gaSamplingEnabled` | audited setting | `false` (100% sampling) | pilot |

## 3. Evidence (exact SHA above)

All run on the developer laptop against disposable hosted Postgres databases (one suite at a time). No CI run, emulator or device evidence is claimed.

| Check | Result |
|---|---|
| Typecheck (normal and strict) | clean |
| Unit suite (`--testPathIgnorePatterns=integration`) | 105 suites, 1135/1135 |
| Architecture ratchets | 8/8 |
| R0 core-journey smoke (doc 14 §8) | **19/19** |
| calendar-delivery | 35/35 |
| calendar-reminder-edges | 9/9 |
| calendar-rsvp-proxy | 6/6 |
| calendar-default-audience | 7/7 |
| notification-inbox | 6/6 |
| e3-6-revert-cascade | 14/14 |
| link-sample-review | 5/5 |
| link-commit | 5/5 |
| link-requests | 6/6 |
| relatives-visibility | 32/32 |
| application-settings | 6/6 |
| chat-http | 23/23 |

The unit suite and 11 of the integration suites ran on `d50f3852`. The first run had two failures (smoke step 6b and one calendar-delivery case). Both came from the test script loading the developer's pilot `.env` (D-12 on) at night, not from product code. `7cec5e20` fixes the script and the smoke event time. The smoke, calendar-delivery and calendar-reminder-edges suites were then re-run on `7cec5e20` and passed.

## 4. Known limits (accepted for the candidate)

- **BS conversion is off.** BS dates of birth and reminders for BS-dated events wait for D-04 (work parked on local branch `hold/D-04-bs-verified`).
- **Sign-in emails** reach only the Resend account owner until a sending domain is verified.
- **No device evidence.** The physical-device matrix (09 §7, E5-4) and the emulator e2e (E5-3) are not done; they are pilot-entry gates, not part of this backend candidate.
- **Formal gates open.** RG-01, RG-02 (calendar fixtures), RG-04, RG-07 and RG-08 need sign-off before pilot entry.
- E3-6: a link removed in the milliseconds between the final authorization check and the FCM request can still let that one push through.
- F-2: an analytics event already in flight at the moment of opt-out can still land (pseudonymous).
- AC-EVT-07-1 (no organizer notice when the final RSVP equals the last notified state) is not implemented; notices are count-based.
- E3-5 revert removes the edge row (fires the E3-6 cascade); the history is kept in the audit event, not as an archived edge row.
- ESLint: 0 errors, about 160 warnings (C-1 cleanup deferred).

## 5. Rollback

Redeploy the previous API build, then run the `.down.sql` files from 096 back to the last applied migration, newest first. Down migrations for 093 and 095 drop the link-request tables, so export them first if any real link was committed.
