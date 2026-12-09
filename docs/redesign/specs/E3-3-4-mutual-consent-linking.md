# E3-3 + E3-4: Mutual-consent linking (supervisor spec)

Status: **Ready** (D-02 decided 9 Dec 2026: accepted as proposed). Requirement GEN-06, invariant I-13, AC-GEN-06-1…7. E3-5 (sample deadline, escalation, admin queue API) and the revert (AC-REV-1) follow in a separate story. Backend only.

The authority is [02 §4.3](../02-Domain-Model.md) (state machine, who may be on each side, newcomer commit steps 1–6, G-13 clear-match rules, sampling table) and [14](../14-Acceptance-Criteria.md) AC-GEN-06-1…7. This spec adds only what those leave open, plus invariants from stories already merged.

## 1. Scope

- **E3-3:** a `link_requests` table and API covering propose, accept, decline, withdraw and list-mine, plus a worker-only expiry poller at 14 days that sends an inbox item to both sides.
- **E3-4:** `LinkService.commit()`, which runs on the second acceptance:
  - the newcomer path (create Person, claim and edge);
  - the linked↔linked path (edge only);
  - the duplicate stop and `needs_review`;
  - a sample-queue row, enqueued at 100% for the pilot.

  E3-5 builds the queue's deadline and escalation. This story creates the table and the insert.

## 2. Invariants (all must have a test)

1. **Adults only, whatever the age-gate switch says.** Both accounts must be verified and must not be minors.
   - Use `MinorPolicyService.isKnownMinor` from `'../profile'`, **not** `isMinorAccount` or `assertNotMinor`. Those two are no-ops while `MIN_AGE_ENFORCEMENT_ENABLED=false`, and D-07 keeps that switch off for the pilot.
   - An account with no DOB recorded can't be a side of a link. That is a 422 with a neutral code.
2. **The parent side must be linked** (AC-GEN-06-4: 422 `PARENT_NOT_LINKED`). Unclaimed Persons are out of scope; they use GEN-05 invitations.
3. **No edge exists until the second acceptance commits.** With one acceptance, audience resolution, RELATIVES visibility (E3-7 `KinshipReadPort`) and Find my family all ignore the pair (AC-GEN-06-6).
4. **The commit is a single transaction.**
   - It locks the request, the parent Person and the child account row in a fixed order (request → Person → account) so it can't deadlock with claims.
   - It re-runs every check from 02 §4.3, including G-13 rules 2–4, the parent count under 2, no cycle, and branch scope.
   - On any failure nothing is written, and the request becomes `needs_review` with a machine reason code. Test this with fault injection after the Person insert (AC-GEN-06-2).
5. **Duplicate stop** (AC-GEN-06-3). Reuse the E3-1 matcher (`common/matching`) and the review threshold from doc 15. The verifier sees the candidate; the proposer never sees candidate details or scores (the same rule as E3-2).
6. **No enumeration.**
   - A proposal can only target a Person the proposer can already see: from the E3-2 Find-my-family result, or through the existing privacy engine.
   - Targets that are unknown or invisible get the same 404.
   - Proposals are rate-limited per account, for example 10 open proposals and 20 per day. Store counts only, like migration 087.
7. **Notifications carry no private data.** The other side gets an inbox item and a push with a neutral template, such as "A relative asked to link with you". No names are included unless the recipient can already see that Person.
8. **Graph effects.**
   - Committing an edge needs no stale-marking, because new audience members are picked up by the existing late-claimer and audience paths. Check that `calendar_events` audiences built from the parent's family include the newcomer on the next resolution, and note anything that doesn't.
   - Do not touch the E3-6 trigger.
   - Bump `graph_state.graph_version` in the commit (02 §4.3 step 6).
9. **Audit and analytics.**
   - Write one audit event per commit, covering every row written.
   - Record `link_path_started` and `link_completed` with `{ path: 'find_my_family' }` through `AnalyticsService` (the contract already exists from E5-5), and only after commit.
10. **Settings.** Add `linking.mutualConsentBranches` (default: all branches) and `matching.autoProposeThreshold` (if not already present) through the audited application-settings catalog. Don't use env vars for these.

## 3. Statuses and API (suggested; follow 05-API conventions)

- **Statuses:** `proposed`, `half_accepted`, `committing`, `committed`, `needs_review`, `declined`, `withdrawn`, `expired`, and `reverted` (reserved for E3-5).
- **Endpoints:**
  - `POST /genealogy/link-requests`: `{ targetPersonId, relation: 'PARENT_OF_ME' | 'CHILD_OF_ME' }`.
  - `POST /genealogy/link-requests/:id/accept|decline|withdraw`.
  - `GET /genealogy/link-requests` (mine: incoming and outgoing).
- **Errors:** 409 for invalid state transitions, 404 for requests the caller isn't a party to.

## 4. Out of scope

Revert and AC-REV-1, the sample deadline, escalation and admin queue API (E3-5), mobile (E3-8), and GA sampling rules beyond storing the pilot 100% rate.
