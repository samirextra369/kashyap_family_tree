# 14 · Acceptance criteria

Status: **Proposed.** This closes readiness-review item A-02.

## 1. Where acceptance criteria live

| Requirement source | Where its acceptance criteria are |
|---|---|
| Frozen v1.1 IDs (`AUTH-FR-001`, `EC-0013`, `BAC-003`…) | The `acceptance_or_notes` column of [traceability/requirements-map.csv](traceability/requirements-map.csv): 224 FRs, 77 other criteria and 260 edge cases. The frozen register in `Nepali_bansawali/14-Testing-and-Release.md` is the full original text. |
| Redesign and `X-` items, and readiness-review fixes (G-xx) | **This document.** None of these had acceptance criteria anywhere. |

A story is **Ready** only when every requirement it touches has criteria in one of these two places (Definition of Ready, doc 16 §2).

## 2. Conventions

- IDs are `AC-<requirement>-<n>`, for example `AC-GEN-06-3`. Tests cite these IDs in their names or descriptions, so the traceability is greppable.
- **Layer** says where the criterion is proved: `unit`, `integration` (API plus Postgres), `widget` (Flutter), `e2e` (Playwright or a device flow), `device` (a physical phone, with evidence kept separate from emulator evidence).
- All people are **fictional**. The standard fixture family, also used in doc 09 §3:

```
            Bhakta (historical, deceased)
                     │
          Hari (grandfather, linked) ═ Kamala (grandmother, unlinked)
            ┌────────┴─────────┐
   Ram (father, linked) ═ Sita (linked)     Shyam (uncle, linked)
            │                                    │
   Anil (son, linked, age 30)              Gita (cousin, linked)
   Maya (daughter, 17, linked minor)
   Newcomer: "Ravi", verified account, no Person (Anil's son, age 19)
   Outsider: "Bikash", linked, distance 7 from Anil (another branch)
```

- "Now" is controlled by the injected clock. Times are NPT unless stated.

## 3. Identity and access

### IAM-08 · Minimum age and minor defaults

| ID | Given / When / Then | Layer |
|---|---|---|
| AC-IAM-08-1 | **Given** a verified OTP session, **when** the user saves a profile with a DOB making them 15 years and 364 days old in NPT today, **then** the API returns 422 `AGE_BELOW_MINIMUM` and no profile row is written. | integration |
| AC-IAM-08-2 | **Given** the same, **when** the DOB makes them exactly 16 today in NPT (including when it is still the day before in UTC), **then** the profile is saved and `min_age_attested_at` is set. | unit + integration |
| AC-IAM-08-3 | **Given** a 17 year old account (Maya), **when** she opens privacy settings, **then** phone, email and address are locked to `only_me`, DOB shows the year only to immediate family, and every widen control is disabled with the explanation "Available from age 18". | widget + integration |
| AC-IAM-08-4 | **Given** Maya, **when** she tries to accept a mutual-consent link or issue any invite, **then** the API returns 403 `MINOR_NOT_ALLOWED`, and the UI never shows those actions to her. | integration |
| AC-IAM-08-5 | **Given** Maya turns 18, **then** no visibility setting changes, and one in-app prompt asks her to review her privacy settings. | integration |

### IAM-09 · Access invites (sign-in allowlist)

| ID | Given / When / Then | Layer |
|---|---|---|
| AC-IAM-09-1 | **Given** an email with no open access invite, **when** OTP is requested, **then** the response is the same generic "If this address is invited, a code was sent" as for an invited address, no email is sent, and an audit row records `NOT_INVITED` without the address in plain text. | integration |
| AC-IAM-09-2 | **Given** Anil (linked) has issued 10 access invites this calendar month, **when** he issues an 11th, **then** 429 `INVITE_QUOTA_EXCEEDED`. A Branch Admin is not limited. | integration |
| AC-IAM-09-3 | **Given** an issued invite, **when** its recipient completes OTP, **then** the invite becomes `used`, records `used_by`, and the account's Find-my-family scope is the issuer's Person. | integration |
| AC-IAM-09-4 | **Given** an invite that is revoked or more than 30 days old, **when** the recipient requests OTP, **then** the behaviour is the same as AC-IAM-09-1. | integration |
| AC-IAM-09-5 | **Given** the pilot env var allowlist still contains an address, **when** migration to `access_invite` runs, **then** each address becomes an `issued` invite with `issuer = system` and the env var is no longer read. | integration |

## 4. Profile and genealogy

### PRF-07 · Link state shown to the member

| ID | Given / When / Then | Layer |
|---|---|---|
| AC-PRF-07-1 | Each of the five states in 02 §4.1 renders a distinct banner with one next action: `unlinked` → "Find my family", `pending_consent` → "Waiting for Ram to accept", `in_review` → "A verifier is checking", `correction_requested` → "Fix and resubmit", `linked` → no banner. | widget |
| AC-PRF-07-2 | A rejection shows `unlinked` plus the reviewer's reason. The string `rejected` never appears as a state. | widget + integration |

### PRF-04 · Visibility levels and freshness (G-03, G-04)

| ID | Given / When / Then | Layer |
|---|---|---|
| AC-PRF-04-1 | **Given** Gita's occupation is `relatives` and Anil is at distance 4 (Anil→Ram→Hari→Shyam→Gita), **then** Anil sees it. **Given** Bikash at distance 7, **then** he gets the field omitted, not null and not "hidden". | integration |
| AC-PRF-04-2 | **Given** `visibility.relatives_max_distance` is changed from 4 to 3, **then** on the next request Anil no longer sees Gita's occupation, and an audit row records the config change. | integration |
| AC-PRF-04-3 | **Given** the edge Ram→Anil is archived, **when** Anil requests Gita's profile within the same second, **then** relatives-level fields are omitted. The stale kinship row is never used (I-12). | integration (race) |
| AC-PRF-04-4 | Search results, the tree endpoint and the audience preview apply the same rules as the profile endpoint for every field. This is a table-driven test over all four levels and five viewers. | integration |

### GEN-06 · Mutual-consent linking (G-01, G-13)

| ID | Given / When / Then | Layer |
|---|---|---|
| AC-GEN-06-1 | **Given** Ravi (verified, unlinked, 19) and Anil (linked, 30), **when** Ravi proposes "Anil is my father" and both accept, **then** in one transaction a Person for Ravi exists (`created_via=self_claim`), with an active claim `via=mutual_consent`, an edge `parent_of` Anil→Ravi with `trust=mutual_consent`, a single audit event, a sample-queue item, and Ravi's state `linked`. | integration |
| AC-GEN-06-2 | **Given** the same, **when** any insert fails (forced fault injection after the Person insert), **then** none of the Person, claim or edge exist, and the request is `needs_review` with a reason. | integration |
| AC-GEN-06-3 | **Given** Anil already has an unclaimed child Person "Ravi Adhikari", born the same year, **when** the second acceptance arrives, **then** no new Person is created, the request is `needs_review`, and the verifier sees the candidate. | integration |
| AC-GEN-06-4 | **Given** the parent side is an unlinked account, **when** a mutual-consent proposal is made, **then** 422 `PARENT_NOT_LINKED`, and the UI offers "Ask a verifier" instead. | integration |
| AC-GEN-06-5 | **Given** a proposed parent only 14 years older than the child, **then** no mutual-consent proposal is offered, and the request goes to review (G-13 rule 2). | unit |
| AC-GEN-06-6 | **Given** only one side has accepted, **then** the edge does not exist, audience resolution ignores the pair, and Ravi sees no relatives-level data (I-5). | integration |
| AC-GEN-06-7 | **Given** a proposal is 14 days old with one acceptance, **then** it becomes `expired`, and both sides get an inbox item. | integration (clock) |
| AC-GEN-06-8 | In the pilot, every committed mutual-consent link appears in the sample queue. With the GA config, exactly the rules in 02 §4.3 select it (table-driven test over the five triggers). | integration |
| AC-GEN-06-9 | **Given** a sample item unreviewed for 7 days in the pilot, **then** it escalates to the Super Admin queue. The edge stays committed and is never auto-reverted. | integration (clock) |

### Revert consequences (G-02)

| ID | Given / When / Then | Layer |
|---|---|---|
| AC-REV-1 | **Given** Ravi was linked by mutual consent and a verifier reverts it, **then** the edge is archived, Ravi's claim is `revoked`, his Person is `archived` with reason `link_reverted`, his profile is kept, his state is `unlinked`, and both parties get an inbox item. | integration |
| AC-REV-2 | **Given** an event published by Hari with the default audience that reached Ravi only through Anil→Ravi, **when** that edge is reverted, **then** in the same transaction `event.audience_stale_since` is set, a system revision follows that removes Ravi, Ravi's intents are `suppressed(no_longer_eligible)`, `GET /calendar/events/{id}` returns 404 for Ravi, and no one gets a "changed" alert. | integration |
| AC-REV-3 | **Given** the revert happens in the same second the dispatcher claims Ravi's reminder, **then** Ravi gets no push. Run 200 times with randomized interleaving and expect zero sends. | integration (race) |
| AC-REV-4 | **Given** an event whose audience is `custom`, **then** an edge revert never marks it stale. | integration |
| AC-REV-5 | **Given** an event is stale for more than 15 minutes, **then** an alert fires (metric `event_audience_stale_seconds`). | integration |

## 5. Calendar

| ID | Given / When / Then | Layer |
|---|---|---|
| AC-CAL-01-1 | **Given** now is 2026-04-14 00:10 NPT (2026-04-13 18:25 UTC), **when** the calendar opens, **then** it shows वैशाख २०८३ with today on BS day 1, paired with AD 14 Apr. This guards against the old bug of showing an AD-looking value. | widget |
| AC-CAL-01-2 | Every cell's primary number is the BS day. The AD day is secondary. The grid starts on Sunday (आइतबार). | widget |
| AC-CAL-02-1 | **Given** a request for BS 2091, **then** 422 `CAL_OUT_OF_RANGE`, and the UI shows "Calendar data not available for this year", never an empty month. | integration + widget |
| AC-CAL-02-2 | **Given** a year marked `provisional`, **then** the month header shows "Provisional", and a BS-dated event in that year is created with the organizer notice "Reminder will be scheduled when this year's calendar is confirmed". | widget + integration |
| AC-CAL-07-1 | **Given** a device in Europe/London and a timed event at 10:00 NPT, **then** the detail shows "10:00 NPT · 05:15 London" (during BST). An all-day event shows only the NPT date. | widget |
| AC-CAL-08-1 | **Given** a deceased Person with birth BS 1985-05-10, **then** it is stored with no `adDate`, displayed as "1985-05-10 BS (BS only)", and no birthday or memorial occurrence is ever materialized from it. | unit + integration |
| AC-BS-SWITCH-1 | **Given** `calendar.bsConversionApproved=false`, **then** BS DOB onboarding returns 503 with the existing message, and a BS-dated event cannot schedule a reminder. **Given** it is `true` and the year is official, **then** both work. The config change is audited. | integration |

## 6. Events, audience and alerts

### EVT-02 / EVT-03 / EVT-13 · Audience

| ID | Given / When / Then | Layer |
|---|---|---|
| AC-EVT-02-1 | **Given** Anil publishes with the default audience (D-03), **then** the preview lists descendants of Anil's paternal and maternal grandparents plus spouses, and shows "N relatives without the app" for unclaimed Persons. | integration |
| AC-EVT-02-2 | **Given** an unlinked organizer, **then** the publish button is disabled with "Link to the family tree to invite relatives", and the API returns 422 `ORGANIZER_NOT_LINKED` for family scope. | widget + integration |
| AC-EVT-03-1 | **Given** a publish request with an `Idempotency-Key` sent twice, **then** one event, one snapshot and one set of intents exist. | integration |
| AC-EVT-03-2 | **Given** a draft, **then** no notification intent exists for it. | integration |
| AC-EVT-13-1 | **Given** a marriage between Anil's Person and a custom-included partner, **when** the preset "both families" is chosen, **then** the audience is Anil's default audience plus the custom include, and the preview labels the two groups separately. | integration |
| AC-G11-LATE-1 | **Given** Kamala (unclaimed) is in a published snapshot, **when** she claims her Person later, **then** she receives the remaining reminder and sees the announcement in her inbox as a catch-up item, with no push for it. | integration |

### EVT-04 / EVT-05 · Two alerts, quiet hours, changes

| ID | Given / When / Then | Layer |
|---|---|---|
| AC-EVT-04-1 | **Given** an event on D+1 published at 14:00, **then** each recipient gets one announcement push now, and one reminder at D+1 08:00 (not at 07:59, and not a second one when the worker replays). | integration (clock) |
| AC-EVT-04-2 | **Given** publication at 22:30 for an event on D+3, **then** the announcement inbox item exists immediately, and the push is deferred to 07:00 D+1. | integration (clock) |
| AC-EVT-04-3 | **Given** publication at 07:30 for an event today, **then** one push represents both alerts, and both inbox records exist. | integration (clock) |
| AC-EVT-04-4 | **Given** a recipient answered Not going, **then** they get no event-day reminder. | integration |
| AC-EVT-04-5 | Push text on the lock screen is exactly the template in 06 §5 and contains no names, places or dates. | unit (template snapshot) |
| AC-EVT-05-1 | **Given** a reschedule from D+5 to D+6, **then** old reminder intents are `suppressed(revision_fenced)`, new ones are due D+6 08:00, and a "changed" alert is sent now. | integration |
| AC-EVT-05-2 | **Given** a title-only edit, **then** no intent is fenced and no alert is sent. | integration |
| AC-EVT-05-3 | **Given** a cancellation, **then** every pending intent is suppressed, and current-snapshot recipients get one "canceled" alert. | integration |
| AC-D12-* | Written when D-12 is decided. Until then, the current D-05 behaviour is asserted as-is, and no test encodes the proposals. | — |

### EVT-06 / EVT-07 / EVT-12 · RSVP

| ID | Given / When / Then | Layer |
|---|---|---|
| AC-EVT-06-1 | One current RSVP per (event, account). Changing Going → Maybe updates the row, increments `version` and adds a history row. | integration |
| AC-EVT-07-1 | **Given** Ram changes Going → Maybe → Going within 2 minutes, **then** the organizer gets **no** notification, because the final state equals the last notified state. | integration (clock) |
| AC-EVT-07-2 | **Given** Ram changes Going → Not going, **then** the organizer gets exactly one notification after 2 minutes. | integration (clock) |
| AC-EVT-07-3 | The organizer's roster shows counts and individual names in four groups: Going, Maybe, Not going, Awaiting. Invitees without the app appear under Awaiting, marked "no app". | widget + integration |
| AC-EVT-12-1 | **Given** Kamala has no app, **when** Anil (her grandson, distance 2) tries to answer for her, **then** 403. **When** Hari (her spouse, distance 1) or the organizer answers, **then** it is saved with `proxy_by`, and the roster shows "answered by Hari". | integration |
| AC-EVT-12-2 | **Given** a proxied answer, **when** Kamala later claims her account and answers herself, **then** her answer replaces the proxy one, and history keeps both. | integration |

### EVT-10 · Event card in chat

| ID | Given / When / Then | Layer |
|---|---|---|
| AC-EVT-10-1 | **Given** Anil shares an event card into a group where Bikash is a member and not in the audience, **then** Bikash sees "Event not available to you", the share itself is allowed, and no event fields reach Bikash's client. | integration + widget |
| AC-EVT-10-2 | "Message organizer" opens (or creates) a direct conversation with the organizer only if the two can chat (MSG-01). Otherwise the button is hidden. | integration |
| AC-EVT-10-3 | "Create event group" creates a group whose members are the current *Going* and *Maybe* invitees with accounts. Later RSVP changes do not change membership automatically. | integration |

## 7. Capabilities and Reels

| ID | Given / When / Then | Layer |
|---|---|---|
| AC-CAP-1 | **Given** `COMMUNITY_REELS_ENABLED=true` on the server and a build with the default permit, **then** the Reels tab shows content. **Given** the server flag is false, **then** it shows "Not enabled for your family yet". Both use the **same APK**. | widget + device |
| AC-CAP-2 | **Given** a build compiled with the permit forced off, **then** Reels is hidden even when the server says on. | widget |
| AC-CAP-3 | **Given** `/capabilities` fails, **then** the client uses its last cached value, or "off" if there is none, and never crashes. | widget |
| AC-REEL-03-1 | Each of the states empty, signed-out, unavailable, loading and error has a distinct message and one action. | widget |

## 8. Core journey (the R0 acceptance spine, 01 §5)

One end-to-end test on staging with fictional accounts. It runs on an emulator, and then again on physical devices, with the evidence kept separate:

1. Ravi signs in by email OTP using an access invite, and saves his profile (AC-IAM-09-3, AC-IAM-08-2).
2. Ravi links to Anil by mutual consent (AC-GEN-06-1).
3. Ravi opens the tree and sees Anil labelled with an approved term or the neutral label (KIN-03).
4. Ravi opens the calendar on today's date in NPT (AC-CAL-01-1).
5. Hari publishes a Goth Puja with the default audience, and Ravi is in it (AC-EVT-02-1).
6. Ravi gets the announcement, then the 08:00 reminder (AC-EVT-04-1).
7. Ravi RSVPs Going, then Maybe, and Hari gets one notification (AC-EVT-07-2).
8. Ravi messages Hari from the event (AC-EVT-10-2).
9. Bikash gets nothing, and the event returns 404 for him (AC-REV-2 pattern, 01 §5 step 9).

**Pass** = all nine steps pass on one SHA. Evidence: SHA, device model and OS, timestamps, and screenshots or recording. Emulator and device runs are reported separately, and neither stands in for the other.
