# 02 · Domain model

This is the shared language for product, API, mobile and QA. If code uses a different name for one of these concepts, rename the code.

## 1. Glossary

| Term | Meaning |
|---|---|
| **Account** | A login identity: an email and/or phone number, sessions and roles. It can exist with no family link. |
| **Profile** | Self-reported details held by an Account, such as a display name, DOB, photo and contact. These are not trusted genealogy facts. |
| **Person** | A canonical genealogy node with an immutable UUID. It can be living, deceased, a child or a historical ancestor. It may have no Account. |
| **Claim** | The binding Account ⇄ Person ("this Person is me"). At most one *active* claim exists per Person and per Account. |
| **Edge** | A verified direct relationship: `parent_of` (directed) or `union_with` (undirected, with optional start and end dates). |
| **Trust** | How an edge became verified: `verifier`, `invitation`, `mutual_consent`, `import` or `admin_direct`. |
| **Link request** | A proposed edge or claim awaiting consent or review. It grants no access while pending. |
| **Branch** | A named sub-lineage, rooted at a Person, used to scope verifier authority. |
| **Kinship path** | The sequence of edge steps from viewer to target, such as `F.F.S` (father's father's son). |
| **Rule set** | Versioned data (Nata/Saino terms, Jutho matrix, calendar dataset) with the lifecycle `candidate → approved → active → superseded`. |
| **FlexibleDate** | A date value that keeps its source calendar, original value, precision and conversion provenance. |
| **NPT** | Nepal Time, Asia/Kathmandu (UTC+05:45). This is the authoritative clock for every family date. |
| **Event** | A ceremony or gathering. It has revisions, an audience snapshot, occurrences, RSVPs and notification intents. |
| **Occurrence** | One concrete date of an event. Single events have one; recurring ones (birthday, Shraddha) have one per year. |
| **Audience** | A rule (preset plus parameters plus manual includes and excludes) resolved into an immutable **snapshot** at publish time. |
| **Notification intent** | A durable row meaning "send kind K for occurrence O to recipient R on channel C at time T". The dispatcher executes it. |
| **Capability** | A feature switch (such as `reels`, `calls`, `ritual_guidance`) controlled by the server and computed per user. |
| **Verified account** | An Account that has (a) completed OTP on at least one channel, (b) attested the minimum age (`min_age_attested_at` set, D-07), (c) a saved Profile with a day-precision DOB showing age ≥ 18, and (d) status `active`. It does **not** need to be linked. "Verified adult account" in GEN-06 means exactly this. |
| **Linked account** | A verified account with an active Claim on a Person. Only linked accounts can be the *anchor* (parent side) of a mutual-consent link. |
| **Access invite** | Permission to sign in at all (the allowlist entry checked at OTP time, error `NOT_INVITED`). It is not tied to a Person. Compare **Person invitation** (GEN-05), which binds a recipient to one exact unclaimed Person. |
| **Kinship distance** | The number of verified edges on the shortest path between two Persons. `parent_of` and `union_with` each count 1. Archived edges never count. |
| **Immediate family** | Relative to Person P: P's parents, children, spouses in an active union, and siblings (Persons sharing at least one verified parent with P). |
| **Relatives** | Persons within kinship distance ≤ `visibility.relatives_max_distance` (default **4**, the old F-07 default) of the viewer's Person. A config value with audit, not a constant. |
| **Members** | Every linked account. Unlinked accounts are never "members" for visibility purposes. |

## 2. Bounded contexts

```
┌────────────── Identity ───────────────┐   ┌──────────── Genealogy ─────────────┐
│ Account · Session · Device · Role     │   │ Person · Name · Fact · Edge        │
│ OtpChallenge · Consent                │──▶│ Claim · LinkRequest · Invitation   │
│ Profile (self-reported)               │   │ Branch · DuplicateCandidate · Merge│
└───────────────────────────────────────┘   └───────────────┬────────────────────┘
                                                            │ verified graph (read)
                ┌───────────────────────┬───────────────────┼─────────────────────┐
                ▼                       ▼                   ▼                     ▼
       ┌──── Kinship ────┐     ┌── Calendar ──┐    ┌─── Events ────┐    ┌── Rituals ──┐
       │ RuleSet(NATA)   │     │ BS dataset   │    │ Event·Revision│    │ RuleSet(JUT)│
       │ path → label    │     │ Observance   │    │ Audience·RSVP │    │ Determination│
       └─────────────────┘     └──────────────┘    │ Occurrence    │    └─────────────┘
                                                   └──────┬────────┘
                                                          ▼
   ┌──── Messaging ────┐  ┌── Community ──┐  ┌──── Notifications ────┐  ┌── Media ──┐
   │ Conversation·Msg  │  │ Post·Reel     │  │ Intent·Delivery·Inbox │  │ Object    │
   │ Membership·Call   │  │ Report·Action │  │ Preference            │  │ ScanState │
   └───────────────────┘  └───────────────┘  └───────────────────────┘  └───────────┘
                        ┌────────── Governance (cross-cutting) ──────────┐
                        │ AuditEvent · Evidence · ChangeRequest · Config │
                        └────────────────────────────────────────────────┘
```

Rules between contexts:

- Only **Genealogy** writes edges and claims. Every other context reads the verified graph through `GenealogyReadPort`.
- **Events** never reads Profiles. It resolves audiences from Persons, then maps them to Accounts through active claims.
- **Notifications** owns no business rules. It receives intents and calls back an `EligibilityPort` before it sends.

## 3. Key invariants

| # | Invariant | Enforced by |
|---|---|---|
| I-1 | A Person is never deleted, only `archived` or `merged_into`. | DB: no DELETE grant. API. |
| I-2 | At most one active claim per Person and per Account. | Partial unique indexes |
| I-3 | No self-edge. No duplicate edge. `parent_of` is acyclic. A Person has ≤ 2 `parent_of` edges with `role='biological'`. | CHECK, unique index, and a cycle check inside the commit transaction (`SELECT … FOR UPDATE` on both Persons, then a recursive ancestor check) |
| I-4 | Every edge has a trust value and an audit event in the same transaction. | Service, transaction |
| I-5 | A pending link, claim or request grants no access and does not appear in audience resolution. | Audience query filters `edge.status='verified'` |
| I-6 | One current RSVP per (event, account). | Unique index |
| I-7 | One notification intent per (occurrence, recipient, kind, channel). | Unique index (idempotency key) |
| I-8 | New self-registered profiles have a day-precision DOB. Legacy and proposed Persons may have unknown or partial dates, never an invented value. | DTO validation. FlexibleDate with `precision` |
| I-9 | Rule sets are immutable once approved. Changes create a new version. | DB trigger |
| I-10 | Audit rows are append-only and hash-chained. | No UPDATE or DELETE grant. Hash check job |
| I-11 | Archiving an edge (revert, correction, merge) bumps `graph_version` and marks every affected published event `audience_stale` **in the same transaction**. The dispatcher sends nothing for a stale event until its audience is re-resolved (§4.8). | `GenealogyService.archiveEdge()`, dispatcher fence |
| I-12 | No authorization or visibility decision uses a kinship-cache row whose `graph_version` is older than the current one. A stale row is recomputed before use, never trusted. | `KinshipReadPort.distance()` freshness check |
| I-13 | A mutual-consent link always has a linked parent side. Creating a Person for a newcomer and committing the edge, the claim and the audit happen in one transaction, or none of them happen. | `LinkService.commit()` transaction |

## 4. State machines

### 4.1 Profile link state (shown to the member)

```
unlinked ──(invite redeemed)──────────────────────────────▶ linked
unlinked ──(find-my-family match proposed)──▶ pending_consent
pending_consent ──(both accept, checks pass)──▶ linked
pending_consent ──(decline / withdraw / 14d expiry)──▶ unlinked
unlinked/pending ──(ambiguous or claim submitted)──▶ in_review
in_review ──approve──▶ linked │ ──reject──▶ unlinked(+reason) │ ──request correction──▶ correction_requested
correction_requested ──(resubmit)──▶ in_review
linked ──(verifier reverts the mutual-consent link that created this account's Person)──▶ unlinked(+reason)
```

When a reverted link joined two already-linked accounts, both keep their own claims and stay `linked`. Only the edge between them is archived.

### 4.2 Invitation

`issued → redeemed` (terminal) · `issued → revoked` · `issued → expired` (after 7 days by default).
Redemption runs as **one transaction**:

1. Lock the invitation row.
2. Check status, expiry and that the recipient matches the authenticated account's verified email or phone.
3. Check that the Person is still unclaimed and has no competing pending claim.
4. Insert the claim and mark the invitation redeemed.
5. Write the audit event.

A repeat call with the same idempotency key returns the original result.

### 4.3 Link request (mutual consent)

```
proposed ─(A accepts)─▶ half_accepted ─(B accepts)─▶ committing ─ok─▶ committed
   │                         │                          └─checks fail─▶ needs_review
   ├─(either declines)──────────────────────────────────────────────▶ declined
   ├─(proposer withdraws)───────────────────────────────────────────▶ withdrawn
   └─(14 days)──────────────────────────────────────────────────────▶ expired
committed ─(verifier sample: revert)─▶ reverted   (edge archived, both notified)
```

The commit re-runs every check: claims are still active, nothing conflicts, no cycle, the parent count is under 2, and the branch scope allows it.

**Who can be on each side (G-01).** Mutual consent always grows the tree *from* a linked Person:

| Parent side | Child side | Allowed path |
|---|---|---|
| Linked account (has a Person) | Linked account | Mutual consent: commit a `parent_of` edge between the two existing Persons |
| Linked account | **Verified but unlinked** account (the newcomer of core-journey step 2b) | Mutual consent: commit creates the child's Person (below) |
| Unlinked account | any | **Not allowed.** Route to verifier review (`change_request type=claim`), because neither end is anchored to the verified tree |
| Unclaimed Person (no account) | any | Not mutual consent. Use a Person invitation (GEN-05) or verifier review |

**Newcomer commit, in one transaction** (`LinkService.commit()`, invariant I-13):

1. Lock the link request, the parent Person, and the child account's profile row.
2. Re-run the duplicate check: search unclaimed Persons who already have a verified `parent_of` edge from this parent and whose name and birth year match the newcomer's profile (scoring in the matching spec, doc 15). If any candidate scores at or above the review threshold, **stop**: set the request to `needs_review` and let a verifier decide whether the newcomer should claim that existing Person instead. This stops the same child appearing twice.
3. Insert the `person` row: `kind='living'`, `created_via='self_claim'`, names from the profile (`person_name.kind='primary'`, source `self_reported`), `birth` = the profile DOB, `branch_id` = the parent's branch, `generation` = parent's generation + 1.
4. Insert the claim: `via='mutual_consent'`, `status='active'`.
5. Insert the edge: `parent_of`, `parent_role='biological'` unless the request says otherwise, `trust='mutual_consent'`.
6. Set the profile `link_state='linked'`, bump `graph_version`, write one audit event covering all four rows, and enqueue the post-hoc sample (ADR-0004).

If any step fails, nothing is written and the request goes to `needs_review` with the failure reason. Self-reported facts copied into the Person keep `source='self_reported'`, so a verifier can see which facts nobody has checked.

**What a "clear parent–child match" is (G-13).** Find my family proposes a mutual-consent link only when **all** of these hold. Otherwise the request goes straight to verifier review:

1. The match score between the newcomer's profile (name, father or mother name hint, DOB) and the proposed parent's family is at or above `matching.autoProposeThreshold` (doc 15).
2. The parent is 15–60 years older than the child, using day-precision DOBs on both sides.
3. The child does not already have a verified parent of the same sex, and has fewer than 2 biological parents.
4. Neither side has an open claim, link request or change request about the same relationship.
5. Both sides are in a branch where mutual consent is enabled (config `linking.mutualConsentBranches`, default all).

**Post-hoc sampling.**

| Setting | Pilot (R0) | GA (R1) |
|---|---|---|
| Sample rate | 100% | 20% random, plus 100% of links where the score is within 0.1 of the threshold, the parent is in another branch, or either account is under 30 days old |
| Review deadline | 7 days | 14 days |
| If nobody reviews by the deadline | The edge stays committed. The item escalates to the Super Admin queue and appears in the weekly governance report. It is never auto-approved or auto-reverted. | Same |
| Who reviews | A Branch Verifier for the *parent's* branch, with the independence rule of 07 §2 | Same |

**Revert (G-02).** `committed → reverted` archives the edge. If the commit created the Person (newcomer case), the claim is set to `revoked` and the Person is `archived` with reason `link_reverted`. The account returns to `unlinked` and keeps its profile. Both parties are notified. The archive triggers audience re-resolution (§4.8).

### 4.4 Event

```
draft ──publish──▶ published ──edit──▶ published (revision n+1)
                       │──cancel──▶ canceled (terminal)
                       └──(after last occurrence + 30d)──▶ archived
```

Each revision has a `revision_no`. A notification intent records the revision it was created for. When the dispatcher sees `intent.revision < event.current_revision` and the change matters for that intent, it suppresses the intent.

A **material change** (the one list, also used in [06 §2](06-Calendar-Events-Notifications.md#2-event-lifecycle), G-10) is a change to the **date, start or end time, venue, audience, or cancellation status**. Title, notes and type wording are non-material. A material change fences intents and sends the "changed" alert. A system audience revision after a graph change is material for fencing but sends no alert (§4.8).

### 4.5 Notification intent

`scheduled → dispatching → sent | suppressed(reason) | failed(retryable) → dead`
Suppression reasons: `revision_fenced`, `canceled`, `no_longer_eligible`, `preference_off`, `blocked`, `deduplicated`, `quiet_hours_deferred` (moves to a later time and is not terminal).

### 4.6 Rule set

`candidate → (fixtures pass) → approved (by the named reviewer) → active (effective date) → superseded`.
Only one active version exists per (kind, tradition scope). Activation fails if any signed fixture fails (EC-0098).

### 4.7 Media object

`pending_upload → uploaded(quarantine) → scanning → clean → available` · `→ infected → rejected` · `available → removed(moderation) | deleted(retention)`.

### 4.8 Graph change → audience and visibility consequences (G-02, G-03)

Any edge archive (sampled revert, verifier correction, duplicate merge, admin edit) runs these steps **in the archiving transaction**:

1. Bump `graph_version`.
2. Find affected events: `published` events with an occurrence on or after today (NPT), a non-`custom` audience preset, and a current-revision snapshot that contains **both** endpoints of the archived edge. (If the edge helped reach anyone, its far endpoint was itself reached through it, so both endpoints are in the snapshot. A custom list never depends on the graph.)
3. Set `event.audience_stale_since = now()` on each one and enqueue an `audience.reresolve` outbox job.

The job, usually done within seconds:

1. Re-evaluate the event's audience rule on the current verified graph.
2. If the result equals the snapshot, clear the flag and stop.
3. Otherwise write a **system revision** (`edited_by = system`, `reason = 'graph_changed'`) with the new snapshot. Removed recipients' intents are suppressed (`no_longer_eligible`), and the event detail returns 404 to them. Newly reachable Persons are **not** added automatically: the organizer sees an in-app item ("N relatives are now reachable. Add them?"). Nobody receives a "changed" alert, because neither the date nor the venue changed.
4. Clear `audience_stale_since`.

While `audience_stale_since` is set, the dispatcher does not send that event's intents. It moves their `due_at` forward by 60 s (not terminal) and raises an alert if the flag stays set for more than 15 minutes. A reminder may therefore be a few seconds late after a correction, but it is never sent to someone who should no longer get it.

**Visibility after a graph change (I-12).** The serializer gets kinship distance from `KinshipReadPort`, which compares the cache row's `graph_version` with the current value. If the row is stale, it recomputes before deciding:

- For one target, it recomputes one viewer→target BFS (depth ≤ 12).
- For a list (search results, tree page, audience preview), it runs one single-source BFS from the viewer and refreshes every row it touches.

Until recomputation finishes, a stale row counts as "not related". Archiving also deletes cache rows where either endpoint of the archived edge is the viewer or the target, so the most likely-wrong rows never survive the transaction.

## 5. FlexibleDate

```ts
type FlexibleDate = {
  calendar: 'BS' | 'AD';
  year: number;
  month?: number;          // 1–12
  day?: number;            // 1–32 (BS) / 1–31 (AD)
  precision: 'day' | 'month' | 'year' | 'unknown';
  approximate: boolean;    // "around"
  sourceText?: string;     // what the user or document literally said
  adDate?: string;         // ISO date, only when precision = day and conversion succeeded
  datasetVersion?: string; // BS dataset used for conversion
};
```

- Validation: the date must exist in its own calendar (BS month length from the dataset), must not be in the future, and death must not come before birth.
- Comparisons and scheduling use `adDate`. Display uses the original value plus the paired value.
- Converting a date never overwrites its source value. When a dataset correction changes a conversion, `adDate` is recomputed and an audit event is written (EC-0088).

## 6. Kinship path encoding

Steps: `F` father, `M` mother, `S` son, `D` daughter, `H` husband, `W` wife. Generic forms used when sex is unknown: `P` parent, `C` child, `Sp` spouse.
Siblings are derived from shared parents rather than stored. For example, father's brother is the path `F.F.S` where the target is not `F` itself. Its term is Thulobuwa if he is older than the father and Kaka if he is younger. The workbook path codes map to this grammar. Age qualifiers ("elder", "younger") are evaluated against FlexibleDate birth dates. If either date is too imprecise, the result is the neutral label.

Resolution: shortest verified path through BFS (depth ≤ 12), with deterministic tie-breaks (blood before affinal, paternal before maternal, then lowest Person UUID). Alternate paths are stored for admin review.
