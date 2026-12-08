# 06 · Calendar, events and notifications

This is the core of the product, and the place where most of the current defects are reported. This document covers each part in depth.

> **Code status (8 Dec 2026):** the shared dataset (BS 2000–2090, `packages/localization/src/calendar.ts` plus a generated Dart table), the 08:00 reminder and quiet hours already exist. The remaining gap is that BS conversion is disabled until approved (D-04), so BS DOB and reminders for BS-dated events are blocked. See [13 §3.1–3.2](13-Codebase-Reconciliation.md#3-confirmed-defects-and-gaps-priority-order).

## 1. The BS calendar dataset

**Problem.** Bikram Sambat month lengths (29–32 days) are set each year by the Nepal Panchanga Nirnayak Samiti. No closed-form formula produces them, so the app needs authoritative data.

**Design** ([ADR-0006](adr/0006-native-bs-calendar-dataset.md)):

```
packages/calendar-data/
  data/bs-months.v2026.1.json    { "version":"2026.1", "anchor":{"bs":"2070-01-01","ad":"2013-04-14"},
                                   "years": { "2070":[ …12 month lengths from the official table… ], … },
                                   "sources":[{ "name":"…", "ref":"…", "years":"2070-2083"}] }
  data/observances.v2026.1.json  [{ "id":"dashain-ghatasthapana", "bsDate":"<from source>", "kind":"festival",
                                    "names":{"ne":"घटस्थापना","en":"Ghatasthapana"}, "holiday":true,
                                    "tithi":"…", "source":"…" }]
  fixtures/conversion.signed.json   [{ "bs":"2081-01-01", "ad":"2024-04-13" }, …]   (signed by the cultural reviewer)
  gen/ → dart/lib/bs_dataset.g.dart , ts/src/bs-dataset.g.ts
```

- **Coverage:** BS 2000–2090 in the current code (ends 13 Apr 2034 AD). Extend it annually as official tables are published. Each year carries `confidence: official|provisional`, and the UI marks provisional years.
- **Conversion:** count days from the anchor using cumulative month lengths. This is O(1) after a precomputed prefix-sum table. The Dart and TS implementations are generated, and the **same fixture file** runs in both CI suites.
- **Tithi:** data-only. An observance or day carries a Tithi only when the source provides it. R1 has no astronomical Tithi computation, and any later computation needs a new ADR and cultural sign-off.
- **Updates:** a dataset PR, then fixtures pass, then reviewer approval in admin (`rule_set kind=calendar`), then the server activates it. The app bundles the latest dataset at build time and can download a newer approved dataset (signed JSON) at runtime, so a calendar fix does not need a store release.
- **Out of range:** the API returns `CAL_OUT_OF_RANGE` and the UI shows "Calendar data not available for this year". It never extrapolates.
- **Per-year provenance (G-15).** Official month-length tables are published only a few years ahead, so the later years of BS 2000–2090 are projections. Every year in the dataset carries `confidence: official | provisional` plus a source reference. D-04 approval covers the **list of official years**, not just "the dataset". Provisional years are shown with a "provisional" marker, can be browsed, and can hold events, but a reminder for a date in a provisional year is scheduled only after the year turns official (the organizer is told). The code at `393a7ff` has no `confidence` field yet (13 §7).
- **Dates before BS 2000 / 1943 AD (G-16).** Store the BS value as entered, with `adDate` absent and `datasetVersion` absent. Validation checks only that the month is 1–12 and the day is 1–32. Display "BS only". Accept these for deceased and historical Persons. Never schedule birthdays or memorial reminders from them (CAL-08).

### Grid rendering rules (mobile)

1. `today = nowIn('Asia/Kathmandu').toBS()`.
2. Get the month's first weekday from the AD date of BS day 1. The week starts on Sunday (आइतबार), as in Nepali calendars.
3. Number of cells = BS month length from the dataset. Each cell shows the BS day (large, Devanagari numerals in `ne`) and the AD day (small). When the AD month changes partway through the BS month, the cell shows the month abbreviation.
4. Saturdays and holidays use the holiday colour. Observances get a dot, and family events get a distinct marker with an accessible label.
5. The header shows `वैशाख २०८३ · Apr/May 2026`.
6. The day agenda sits below the grid on narrow screens. Agenda states: `loading | empty | items | stale(lastUpdated) | unavailable | out_of_range | error(retry)`.

**Regression guard for the reported bug** ("BS view showing an AD-looking value"): a widget test renders BS 2083-01 and asserts that cell 1 is BS day 1 paired with AD 14 Apr 2026, and that no cell shows an AD day in the primary position.

## 2. Event lifecycle

```
Draft ──publish──▶ Published(rev 1) ──material edit──▶ Published(rev 2) ──cancel──▶ Canceled
```

A **material change** is a change to the date, time, audience, venue or cancellation status. A non-material change, such as notes or title wording, updates the event without fencing the scheduled intents.

## 3. Occurrences and scheduling

| Event type | Occurrence rule |
|---|---|
| One-off ceremony | One occurrence on `revision.date` (NPT local date) |
| Birthday | Annually on the BS or AD date the person chose (default: the calendar their DOB was entered in), using the leap-day and short-month policy in LIFE-02 |
| Memorial (Shraddha) | Annually by approved rule, such as the death Tithi in the lunar month. Requires an active `shraddha` rule set and a Tithi from the dataset for that year. Otherwise the result is "pending" and nothing is sent. |

A nightly worker materializes the next 400 days of occurrences for recurring events, so reminders are always concrete rows.

## 4. Audience resolution

**Presets**, all evaluated on the verified graph only:

| Preset | Definition |
|---|---|
| `immediate_family` | Parents, children, siblings and spouse of the organizer's Person |
| `descendants_of(ancestor, maxGen?)` | Every descendant of the ancestor, plus spouses of descendants if `includeSpouses` |
| `within_distance(k)` | Persons reachable in ≤ k edges, where union counts as 1 and parent_of counts as 1 |
| `branch(branchId)` | Persons in the branch |
| `custom` | An explicit list of Person IDs |

The rule object is `{preset, params, include[], exclude[]}`. The **family ceremony default** (D-03) is `descendants_of(organizer's paternal and maternal grandparents, includeSpouses=true)`.

**Mapping Persons to recipients:** a Person with an active claim maps to its Account. A Person with no Account becomes a non-recipient and is counted in the preview as "N relatives without the app". Persons that are deceased or have a restricted account are excluded.

```sql
-- descendants_of(:root) on verified edges, depth-limited
with recursive d(person_id, depth) as (
  select :root::uuid, 0
  union
  select e.to_person, d.depth + 1 from edge e join d on e.from_person = d.person_id
  where e.kind = 'parent_of' and e.status = 'verified' and d.depth < 12
)
select distinct d.person_id from d
union
select case when e.from_person = d.person_id then e.to_person else e.from_person end
from d join edge e on e.kind = 'union_with' and e.status = 'verified'
  and (e.from_person = d.person_id or e.to_person = d.person_id)
where :include_spouses;
```

**Snapshot plus recheck** ([ADR-0007](adr/0007-audience-snapshot-plus-recheck.md)): at publish, the resolved set is written to `audience_member` for that revision, which makes the send reproducible (INV-FR-010). Before each dispatch, the `EligibilityPort` confirms that the recipient is still in the current revision's snapshot, the account is active, the claim is still active, the recipient has not blocked the organizer, and the preference is on. **Delivery = snapshot ∩ current eligibility.** An audience change creates a new revision and snapshot. Removed recipients get no further alerts, and the event returns 404 for them.

**Edge cases (G-11).**

| Case | Rule |
|---|---|
| The organizer is **unlinked** (no Person) | They can create drafts but can't publish a family-scope event, because every preset except `custom` needs an anchor Person, and an unlinked account can't see the tree to build a custom list. The UI says "Link to the family tree to invite relatives". |
| **Marriage** | The preset `both_families(partnerA, partnerB)` is the union of the default audience for each partner's Person (EVT-13). If a partner isn't in the tree yet, they are a custom include, and their family is added manually. |
| A relative **claims their Person after publish** | If the Person was already in the snapshot as a non-recipient ("relatives without the app"), the new account receives the remaining alerts. Eligibility maps Person → current active claim at send time. The announcement appears in their inbox as a catch-up item, with no push. If the Person was **not** in the snapshot, nothing changes automatically, and the organizer is offered "N new relatives can now be invited". |
| A recipient's account is **deleted or restricted** after publish | The send-time recheck suppresses their intents (`no_longer_eligible`). The Person stays in the snapshot for reproducibility. |

**When the graph itself changes after publish (G-02).** The recheck above does not re-walk the graph, because that would be too expensive per send. Instead, archiving an edge marks every affected published event `audience_stale` in the same transaction, and a job re-resolves the audience and writes a system revision. The full rule is in [02 §4.8](02-Domain-Model.md#48-graph-change--audience-and-visibility-consequences-g-02-g-03). Its consequences for this document:

- The dispatcher's **fence** step also checks `event.audience_stale_since`. While it is set, the intent is deferred by 60 s, not sent.
- A system revision fences intents exactly like an organizer revision, so old intents for removed recipients are suppressed with `no_longer_eligible`.
- A system revision sends **no** "changed" alert. Recipients who are still invited notice nothing.
- Newly reachable relatives are offered to the organizer, never added automatically. A family audience never grows without the organizer seeing it.

## 5. The two-alert lifecycle

| Alert | Created at | Due | Channels | Template (lock screen) |
|---|---|---|---|---|
| Announcement | publish | now | in-app, push | "New family ceremony" |
| Event-day reminder | publish (and on reschedule) | occurrence date 08:00 NPT | in-app, push | "Family ceremony today" |
| Changed | material edit | now | in-app, push | "A ceremony you were invited to changed" |
| Canceled | cancel | now | in-app, push | "A ceremony was canceled" |
| RSVP changed (organizer only) | committed change | now + 2 min debounce | in-app, push | "New RSVP response" |

**Policies (D-05, owner-approved and implemented in migration 072):**

- **Quiet hours** for calendar push run from 21:00 to 07:00 NPT. Push sends are deferred, and in-app items are created right away. The event-day reminder at 08:00 is outside quiet hours.
- **Same day:** if publication and the event-day reminder are generated together, the publication push represents both. Both inbox records remain available.
- **Declined:** recipients whose RSVP is Not going are skipped for the event-day reminder.
- **Event tomorrow:** both alerts are sent as normal.
- **Reschedule:** suppress old reminder intents with `revision_fenced`, create new ones, and send a "changed" alert.
- **Cancel:** suppress all pending intents for the event and send a "canceled" alert to recipients of the current snapshot.
- **Cases D-05 does not cover (G-17, open as D-12, needs owner confirmation):**
  - (a) *Early event.* A timed event starting before 09:00 NPT would get its 08:00 reminder after it starts. **Proposal:** for timed events that start before 09:00, send the reminder at 20:00 NPT the evening before ("Tomorrow morning: family ceremony").
  - (b) *Late publish.* An event published during quiet hours for the next day has its announcement deferred to 07:00 and its reminder due at 08:00, so two pushes arrive an hour apart. **Proposal:** extend the existing same-day rule. When the deferred announcement push and the reminder fall on the same NPT day, the announcement push represents both, and both inbox records remain.
  - (c) *Relatives abroad.* Quiet hours are NPT, so a relative in London gets a 07:00 NPT push at 01:15 local time. **Proposal:** keep NPT as the default, and add an opt-in preference "Use my device timezone for quiet hours". The reminder itself stays anchored to the NPT date.
- **RSVP debounce:** several changes by the same invitee within 2 minutes collapse into one organizer notification that reflects the final state. No notification is sent when the final response equals the response at the last notification.

## 6. Dispatcher

```
loop every 5 s:
  BEGIN;
  SELECT * FROM notification_intent
   WHERE status IN ('scheduled','failed') AND due_at <= now()
   ORDER BY due_at LIMIT 200 FOR UPDATE SKIP LOCKED;
  UPDATE … SET status='dispatching';
  COMMIT;
  for each intent (bounded concurrency 20):
     fence (revision, cancel, audience_stale) → eligibility → preference/quiet-hours → render → send
     audience_stale: due_at = now()+60s, status=scheduled (not terminal; alert if stale > 15 min)
     success: status=sent, provider_message_id
     transient error: attempts++, due_at = now()+backoff[attempts], status=failed  (max 5 → dead)
     permanent error (invalid token): mark device token invalid; status=suppressed('no_device')
```

- **Observability:** metrics `intent_due_lag_seconds` (p95 alert at > 120 s) and `dispatch_total{kind,channel,result}`, plus an admin dashboard for queued, sent, failed, suppressed and dead intents (Stage 2 of the original roadmap).
- **Provider acceptance ≠ device receipt.** The app posts `POST /notifications/{intentId}/received` when a push arrives (where the OS allows) and when it is opened. QA uses this to separate dispatch evidence from delivery evidence.

## 7. Clock testing

Every scheduling component takes an injected `Clock`. The integration suite runs a **virtual-time scenario**:

1. Publish an event for D+1.
2. Advance to D+1 07:59 NPT and assert that the reminder has not been sent.
3. Advance to 08:00 and assert it is sent once.
4. Replay the worker and assert there is no duplicate.

**Graph-revert scenario (G-02):**

1. Publish an event with the default audience.
2. Revert a sampled mutual-consent edge that brought relative R into the audience.
3. Advance the clock to 08:00 on the event day.
4. Assert that R gets no reminder, that `GET /events/{id}` returns 404 for R, and that every other recipient gets exactly one reminder.

Run it once with the revert *before* 07:59, and once in the same second the dispatcher picks the intent, to prove the stale fence wins the race.

The same scenario runs for midnight boundaries (23:59 to 00:00 NPT, and UTC 18:14 to 18:15 when NPT rolls over) and for month boundaries using the signed fixtures.
