# Spec E3-6 · Edge-archive cascade (I-11)

Owner: Claude Sonnet (builder). Supervisor: Claude Code (Opus); this is a privacy-critical story, so review is line by line.
Refs: 02 §4.8 and I-11, AC-REV-2…5 (14), 07 G-02/G-03, 11 (`event_audience_stale_seconds`). Migration **085** is reserved.

## Facts from the code (9 Dec 2026)
- Edges are **hard-deleted or rewritten**, never archived:
  - `genealogy-link.repository.ts`: unlink parent and spouse, and merge rewiring (`DELETE` / `UPDATE parent_links|spouse_links`).
  - `change-requests.service.ts` (another lane): `DELETE FROM parent_links|spouse_links`.
  - Edges also stop counting when `confidence` leaves `VERIFIED`, or when a Person becomes `is_archived`.
- A graph-derived event audience is the immutable snapshot `calendar_audience_previews.basis` (`nodes`, `edges`, `recipients`, `selection`, `audienceScope`, `branchId`). The event links to it through `calendar_events.audience_preview_id`. Events without `audience_preview_id` do not depend on the graph. This covers AC-REV-4.
- Push send-time authorization is `calendarNoticeEligibility()` (`calendar/calendar-eligibility.ts`), used by `notifications/notification-dispatcher.service.ts`. Quiet hours already defer non-terminally with `CalendarPushDeferred(resumeAt)`.
- There is no `graph_version` and no kinship cache.

## Design
1. **The DB trigger is the single enforcement point.** Every writer, including other lanes and future code, gets the "same transaction" guarantee for free. Migration 085:
   - `graph_state` (single row): `graph_version BIGINT`.
   - `calendar_events.audience_stale_since TIMESTAMPTZ NULL`, with a partial index where it is not null.
   - `calendar_audience_reresolve_jobs(event_id PK, enqueued_at, attempts, last_error_code, lease_until)`. One pending job per event: re-enqueueing is `ON CONFLICT DO NOTHING`.
   - A trigger function fires AFTER these changes:
     - `DELETE` on `parent_links` and `spouse_links`;
     - `UPDATE` of the endpoints or `confidence` on those tables (only when the old row counted as a verified edge);
     - `UPDATE OF is_archived` on `persons` (false → true).

     For each, it:
     - bumps `graph_version`;
     - marks affected events. These are `lifecycle_state='ACTIVE'` and `audience_preview_id IS NOT NULL`, with a start on or after today in NPT, or a recurring series still active. Their preview `basis` must contain **both** endpoints; for an archived Person, it must contain that Person. Read the actual `basis.nodes` shape in `calendar-audience.service.ts` (`resolve`) and match on it.
     - For each marked event, sets `audience_stale_since = COALESCE(audience_stale_since, now())` and enqueues the job.
   - Inserting an edge never marks anything stale. Newly reachable people are not auto-added (02 §4.8).
   - The `.down.sql` drops the trigger, the function, the job table, the column and `graph_state`.
2. **Re-resolve job** (`calendar` module, poller gated by `runsBackgroundJobs()`, like the other pollers):
   - Claim with `FOR UPDATE SKIP LOCKED` and a lease, then lock the event row `FOR UPDATE` **first**. This is the module's lock order; see the comments in `calendar-delivery.service.ts`.
   - Re-run the same audience rule as the organizer (stored `selection`, `audienceScope`, `branchId`) on the current verified graph. Reuse `CalendarAudienceService` resolution logic. Do not copy the SQL; extract a shared function if needed.
   - If the organizer is no longer authorised to resolve that audience, the new graph-derived audience is empty.
   - **Same set as the current non-revoked graph-derived invitations:** clear the flag. Done.
   - **Otherwise:**
     - Revoke removed recipients' invitations (`revoked_at`). Their invitation row is the recipient record.
     - Mark their pending `calendar_event_reminders` and `calendar_event_day_reminders` as `SKIPPED`, and suppress their pending notices (reuse existing status values; add none unless unavoidable).
     - Record a `calendar_event_revisions` row as a **system** revision with reason `graph_changed`. Read that table's schema; if it needs an actor, use a documented system marker, never a real user's id.
     - **Do not bump `calendar_events.version`.** That would invalidate every remaining recipient's notices through `nr.event_version=e.version`, and could trigger "changed" flows.
     - Nobody gets a "changed" alert.
     - If people are newly reachable, the organizer gets one in-app inbox item with a count only ("N relatives are now reachable"), and no push.
     - Clear the flag in the same transaction.
   - On error: the job keeps the flag set (fail closed), increments `attempts`, and retries with backoff.
3. **Dispatcher fence**. Update 9 Dec, after E0-6: calendar pushes now go through the **batched lane** `notifications/push-batch.service.ts`. The dispatcher injects the calendar eligibility SQL into that lane, and the lane marks ineligible dispatches `SKIPPED`, which is terminal. So **do not** put the stale check inside `calendarNoticeEligibility()`: that would permanently drop reminders for people who are still invited. Instead:
   - In the lane, keep dispatches for events with `audience_stale_since IS NOT NULL` `PENDING`, with `next_retry_at = now() + 60 s`. That is the same non-terminal path quiet hours use, and the retry budget is untouched. Apply this in both the claim-time decision and the per-chunk recheck just before `sendBatch`. Make the per-chunk recheck read the event rows `FOR SHARE` (race, item 4).
   - Keep the per-dispatch path for non-FCM providers consistent too. Original text follows.

   - In the per-recipient calendar check in `notification-dispatcher.service.ts`, if the event's `audience_stale_since` is set, throw `CalendarPushDeferred(now + 60 s)`. This applies on every path, including the provider's per-device `eligibilityOnly` re-check, so no push goes out for a stale event.
   - In `calendar-delivery.service.ts`, the due-reminder `SELECT`s skip stale events, so their rows stay `PENDING` and are emitted after the flag clears.
   - The inbox read path needs no change.
4. **Race (AC-REV-3):** make the last authorization check before the provider call read the event row with `FOR SHARE`, so it serialises with the trigger's `UPDATE`. A revert that commits first is always seen. In the hand-off, state precisely what window, if any, remains between that check and the provider call.
5. **Alert (AC-REV-5):** expose `event_audience_stale_seconds` (age of the oldest stale event) through the existing metrics or health surface; find what exists. Log `EVENT_AUDIENCE_STALE` (event id only, no PII) once when an event passes 15 minutes. The threshold is a constant.
6. **AC-REV-1 is out of scope.** Mutual-consent links (E3-3/E3-4, D-02) don't exist yet. The cascade built here is what that revert will use. Say so in the hand-off.

## Tests (each must fail on the old code)
- **Trigger, one test per write path:**
  - unlink parent;
  - unlink spouse;
  - merge rewiring;
  - change-request delete (call the service);
  - confidence downgrade;
  - Person archive.

  Each must mark the affected event and bump `graph_version` **in the same transaction**: roll back and the flag is gone.
- **AC-REV-2:** Hari publishes with the default tree audience, reaching Ravi only through Anil→Ravi. Delete that edge, then run the job:
  - Ravi's invitation is revoked and his intents are skipped;
  - `GET /calendar/events/:id` returns 404 for Ravi;
  - other recipients keep their notices, and the event version is unchanged;
  - there is no "changed" notice and the system revision exists.
- **AC-REV-3:** 200 iterations with randomised interleaving of the edge delete and the dispatcher's send of Ravi's due reminder, using a fake push provider. Assert zero sends to Ravi whenever the delete committed before the final authorization check, and report the counts.
- **AC-REV-4:** an event without `audience_preview_id` (custom list) is never marked stale.
- **AC-REV-5:** a stale event older than 15 minutes (backdate the column) is reported by the metric and logs once.
- **Fail closed:** if the job errors, the flag stays set and no push goes out.
- Re-run `calendar-audience`, `calendar-delivery`, `calendar-late-claimer`, `calendar-rsvp-proxy`, `genealogy-m3` and `m4-change-requests` integration suites, **one at a time**.
