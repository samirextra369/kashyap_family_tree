# 18 · Pilot plan and product analytics

Status: **Proposed.** This closes readiness-review items A-07 and A-14.

## 1. Goal of the R0 pilot

Prove the core loop (01 §5) on signed Android and iOS builds against staging:

> onboard → link → calendar → publish → 2 alerts → RSVP → chat

…with **fictional data only**, and **zero** private-data leaks. The pilot answers one question: *is the core loop reliable and understandable enough to put the real family on it?*

## 2. Cohort

| Group | Size | Who | Data |
|---|---|---|---|
| Core team | 4–6 | Jyphra team members | Fictional accounts from the doc 14 §2 family |
| Friendly testers | 10–20 | Volunteers across three age bands: 16–25, 30–45 and 60+, including at least 3 testers abroad | Each gets a fictional identity in the fixture family. **No real names, DOBs or relationships.** |
| Verifiers | 2 per pilot branch | From doc 17 §1 | Fictional branch |

Recruitment: a personal invitation from the PO. Each tester accepts the pilot terms (fictional data only, no screenshots shared outside, feedback channel) through a versioned consent acknowledgement (PRIV-01).

Devices: each tester uses their own phone. Together the cohort must cover the device matrix in 09 §7. Any matrix row nobody owns is covered by a team device.

## 3. Schedule (after the R0 backlog is done)

| Week | Focus | Scripted scenarios |
|---|---|---|
| 1 | Onboarding and linking | Every tester signs in, saves a profile and links by invitation or mutual consent. Verifiers process 100% of samples. |
| 2 | Calendar and events | Three ceremonies are published: one tomorrow, one next week, and one in quiet hours. Reminders are observed at 08:00 NPT. |
| 3 | RSVP, chat, changes | Reschedule one event and cancel one. Change RSVPs. Event cards and groups. Proxy RSVP for an "elder" tester. |
| 4 | Negative and recovery | One verifier revert (G-02 scenario), one account deletion, offline use, reinstalling the app |

Each scenario has a script in the QA repo folder. Testers log results in a shared form (§5).

## 4. Analytics events

### Principles

- First-party only. Events are written to a Postgres table `analytics_event` on the same database. **No third-party analytics SDK.** This matters for the privacy notice and the store data-safety forms.
- Events carry a **pseudonymous** `subject` (an HMAC of the account ID with a key that rotates every 90 days), never the account ID, name, email, phone or Person ID.
- No content: no event titles, message text, names or dates of birth.
- Retention is 13 months, then rows are aggregated and deleted (doc 19 §2).
- The privacy notice lists this collection. Members can opt out in privacy settings, and an opt-out deletes their rows.

### Event catalogue

| Event | Properties (allowed values only) | Measures |
|---|---|---|
| `otp_requested` | channel | Funnel start |
| `otp_verified` | channel, attempt_no | OTP success |
| `profile_saved` | dob_calendar (BS/AD), has_parent_hint (bool) | ≥ 90% OTP → profile in one session |
| `link_path_started` | path (invitation, find_my_family, review) | Which path members choose |
| `link_completed` | path, days_since_profile (int) | ≥ 60% linked within 7 days |
| `calendar_opened` | entry (home_header, deep_link, tab) | Calendar use |
| `event_published` | type, audience_preset, recipient_bucket (1–10, 11–50, 51+) | Organizer activity |
| `push_received` | kind, lag_bucket (< 1 min, 1–5 min, > 5 min) | Device receipt vs dispatch (06 §6) |
| `push_opened` | kind | Engagement |
| `rsvp_submitted` | response, via (self, proxy), first_or_change | ≥ 50% RSVP in the app |
| `chat_from_event` | action (message_organizer, card_shared, group_created) | Coordination |
| `error_shown` | screen, code (stable error code only) | Reliability |

### Pilot dashboards (Grafana, from the same Postgres)

1. Onboarding funnel: `otp_requested → otp_verified → profile_saved → link_completed`.
2. Reminder punctuality: dispatch time vs 08:00, and `push_received` lag.
3. RSVP rate per event, as a bucket.
4. Errors by screen.

## 5. Feedback and triage

- **Channel:** one in-app "Send feedback" item (opens a form with app version, device and OS pre-filled, never personal data), plus one shared group for the pilot.
- **Triage:** daily during the pilot. Severities:
  - **P0:** a data leak or wrong recipient. Stop the pilot, follow 11 §6.
  - **P1:** the core loop is broken.
  - **P2:** a workaround exists.
  - **P3:** polish.
- Every P0 or P1 gets a regression test before it is closed.

## 6. Exit criteria (pilot → closed beta)

| # | Criterion | Target |
|---|---|---|
| X-1 | Private data delivered outside the audience | **0** |
| X-2 | Core-journey e2e on the release-candidate SHA | Passes on emulator **and** on every device-matrix row (evidence kept separate) |
| X-3 | OTP verified → profile saved in one session | ≥ 90% |
| X-4 | Testers linked within 7 days | ≥ 60% |
| X-5 | Event-day reminders dispatched 08:00–08:15 NPT | ≥ 99% |
| X-6 | Device receipt of reminders (where the OS reports it) | ≥ 95% |
| X-7 | Open P0 or P1 issues | 0 |
| X-8 | D-01…D-12 status | All R0 decisions signed. R1 decisions have a date. |

## 7. After the pilot: a closed beta with real data (before GA)

R0 uses fictional data and R1 is the whole real family, which is too big a jump (readiness review A-07). So add a **closed beta**:

- **Who:** 2–3 real households from one branch, 15–30 people, with written consent.
- **Data:** only those households, entered or imported through the governed flow (doc 19 §5). It is production-grade data and lives in the **production** environment, never in staging.
- **Prerequisites:** RG-03 (import), RG-07 (privacy), a signed privacy notice and terms, backups verified with a restore test (11 §4).
- **Duration:** 4 weeks.
- **Exit:** the same as §6, plus a Data Steward sign-off on data quality.
