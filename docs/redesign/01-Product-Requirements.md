# 01 · Product requirements (redesigned)

Status: **Proposed**. This document replaces the working PRD once Jyphra approves decisions D-01 to D-10 in [00-Requirements-Review](00-Requirements-Review.md#3-decisions-required-from-jyphra-blocking).
Authority: the frozen v1.1 baseline still governs. Every row below cites its frozen ID, or is marked `X-` if it is a post-freeze addition that needs change control.

## 1. Vision

> Every relative knows how they are related, never misses a family ceremony, and can coordinate it privately, in Nepali or English, on any phone.

### Success measures

| Measure | Target for GA (agree after pilot) |
|---|---|
| OTP verified, then profile saved | ≥ 90% within one session |
| New profile linked to the verified tree within 7 days | ≥ 60% |
| Calendar fixture accuracy (BS↔AD, observances) | 100% on the signed fixture set |
| Publish to push dispatch, p95 | ≤ 60 s |
| Event-day reminders dispatched between 08:00 and 08:15 NPT | ≥ 99% |
| Invitees who RSVP in the app | ≥ 50% |
| Private data delivered to someone outside the audience | 0 (a release blocker) |

## 2. Personas

| Persona | Needs | Design implication |
|---|---|---|
| **Hajurba (elder, 70+)** | Readable Nepali, big targets. Knows relatives by name, not by an app tree. | List view as an alternative to the tree, large-text mode, minimal typing, and a relative can help register them |
| **Working adult abroad (30–45)** | Wants to know about ceremonies early and RSVP fast. Follows Nepal time while living in another timezone. | Reliable push, NPT-anchored dates with local time shown alongside |
| **Young member (16–25)** | Reels, chat, quick sharing | Fast media, familiar messaging patterns |
| **Organizer** | Invite the right relatives, see who is coming | Audience preview, counts and roster, event chat |
| **Branch Verifier** | Approve claims and edges confidently | Evidence, graph-impact preview, scope limits |
| **Cultural reviewer** | Approve kinship terms and ritual rules | Rule-set versioning, test cases, activation gate |

## 3. Roles

Member, Organizer (any member who creates an event), Branch Verifier, Branch Admin, Moderator, Content Manager, Religious Representative, Data Steward and Super Admin. The permissions matrix is in [07 §2](07-Security-and-Privacy.md#2-roles-and-permissions).

## 4. Release phases

| Phase | Audience | Theme |
|---|---|---|
| **R0 Pilot** | 3 generations of fictional members on signed Android and iOS builds, plus staging | The core loop: onboard → link → calendar → publish → 2 alerts → RSVP → chat |
| **R1 GA** | The real Kashyap Adhikari family, after consented import | Governance-complete: claims, duplicates, import, memorials, birthdays, community, moderation, cultural CMS, media chat, Reels |
| **R2** | All users | Voice and video calls, map, Jutho and Shraddha guidance (if not activated during R1), follows-based *feeds* (G-29). Follows themselves (NTF-07) and reactions (COM-03) ship in R1. |

Ritual guidance (Jutho and Shraddha) ships *built* in R1 but *flag-off* until RG-02 is signed. Turning it on is a configuration change, with no app release.

## 5. Core journey (the R0 acceptance spine)

1. **Register.** Email OTP (pilot), then full name, DOB in BS or AD (required), and known parents' names. The profile is saved **immediately** with the state `unlinked`.
2. **Link.** One of three paths:
   - **a)** Redeem an exact-Person invitation, which links automatically.
   - **b)** *Find my family* proposes a parent–child match, and both accounts accept. The edge is committed and sampled for review.
   - **c)** Anything ambiguous goes to a Branch Verifier.
3. **See the tree.** Relatives are derived from verified edges. Labels come from approved Nata/Saino rules, or a neutral label is shown.
4. **Open the calendar.** It opens from the Home header on today's date in NPT, with a BS-first grid, paired AD dates, observances and family events.
5. **Publish a ceremony.** Pick a date, choose a type, preview the audience (default from D-03), narrow it if needed, then publish. All recipients get the **announcement**.
6. **Event day.** Every recipient whose eligibility still holds gets the **reminder** at 08:00 NPT. Recipients who declined are skipped.
7. **RSVP.** Going, Maybe or Not going, and recipients can change their answer. The organizer is notified once per real change and sees counts and the roster.
8. **Coordinate.** Message the organizer, or share an event card into an eligible group.
9. **Negative check.** A relative outside the audience gets nothing, and the event detail returns `404` to them.

## 6. Functional requirements by module

Each module has its own section with these columns: **ID** · **Requirement** · **Phase** · **Source**. The detailed acceptance criteria and edge cases for each ID are in the frozen register. Their mapping is in [traceability/requirements-map.csv](traceability/requirements-map.csv).

### 6.1 Identity and access (IAM)

| ID | Requirement | Phase | Source |
|---|---|---|---|
| IAM-01 | OTP sign-in through a pluggable channel: email for R0, mobile number for GA (D-01). Sign-in requires an **access invite** in the pilot, and also at GA unless D-11 changes it. | R0/R1 | AUTH-FR-001…004, CH-11, X-IAM-001 |
| IAM-09 | **Access invites** (the sign-in allowlist). A linked member can issue up to 10 per month for an email or phone number. Branch Admin and Super Admin have no cap. Each invite records its issuer, expires after 30 days, can be revoked, and is audited. The issuer's Person scopes the recipient's Find-my-family suggestions. Not the same as a Person invitation (GEN-05). | R0 | X-IAM-003, G-05, G-06 |
| IAM-02 | Sessions: short-lived access JWT (15 min) plus a rotating refresh token. Reuse detection revokes the token family. | R0 | AUTH-FR-005/006 |
| IAM-03 | Log out of the current device or all devices, view sessions and revoke one | R0 | AUTH-FR-007/008, PROF-FR-007 |
| IAM-04 | Device registry with push tokens. Stale tokens are pruned when the provider reports them invalid. | R0 | AUTH-FR-009 |
| IAM-05 | Restricted account states (disabled, suspended, deleted) cannot authenticate | R0 | AUTH-FR-010 |
| IAM-06 | Authentication events are audited | R0 | AUTH-FR-011 |
| IAM-07 | Admin portal: separate login, TOTP MFA required for every privileged role, 30 min idle timeout | R0 | AUTH-FR-012, ADM-FR-001 |
| IAM-08 | Minimum self-registration age is 16 (D-07), checked on the day-precision DOB in NPT, with `min_age_attested_at` recorded. Accounts aged 16–17 get locked minor defaults (07 §3). **Not enforced in code at `393a7ff`** (13 §7). | R0 | X-IAM-002, G-07 |
| IAM-10 | **Assisted onboarding for elders.** A linked relative issues an access invite and a Person invitation for the elder's phone or email, and can stay beside them during the OTP step. Practical only once phone OTP is live (D-01), because many elders have no email. Shared-device account switching is R2. | R1 | G-12 |

### 6.2 Profile (PRF)

| ID | Requirement | Phase | Source |
|---|---|---|---|
| PRF-01 | Instant profile after OTP. Full name (Nepali and/or English), required DOB in BS or AD with original preserved, optional parent names and photo. The profile saves without any family approval. | R0 | CH-01, ID 01, LIFE 01 |
| PRF-02 | Account ≠ Person. A profile is the account's self-reported data until a claim links it to a canonical Person. | R0 | PROF-FR-001 |
| PRF-03 | Editable fields: contact, address, occupation, education, achievements, bio. Every field carries visibility metadata. | R0 | PROF-FR-002/004 |
| PRF-04 | Visibility per field or group (`only_me`, `immediate_family`, `relatives`, `members`), enforced on the server. "Relatives" means kinship distance ≤ 4 by default (configurable, 07 §3). Access is decided on the current graph, never on a stale cache. | R0 | PROF-FR-005, PRIV-FR-001/002, G-03, G-04 |
| PRF-05 | Profile photo: crop by dragging edges and corners on the image, preview and reset, upload with progress and retry. The old avatar stays until the new one commits. | R0 | PROF-FR-003, CH-06 |
| PRF-06 | Language, notification and privacy preferences are synced across devices | R0 | PROF-FR-006 |
| PRF-07 | Claim and verification state is visible, using the states of [02 §4.1](02-Domain-Model.md#41-profile-link-state-shown-to-the-member): `unlinked`, `pending_consent`, `in_review`, `correction_requested`, `linked`. There is no `rejected` state. A rejection returns to `unlinked` and shows the reason. | R0 | PROF-FR-008, G-09 |
| PRF-08 | Governed fields (name on the Person, DOB, parents) change only through a change request, with history kept | R0 | PROF-FR-009 |
| PRF-09 | Deactivate or delete an account. Authentication is removed and the Person stays as an unclaimed historical record, as policy allows. | R1 | PROF-FR-010/011, PRIV-FR-005 |
| PRF-10 | Minors: restrictive defaults (R0, for 16–17 year old accounts) and guardian-managed records for under-16 Persons (R1, `guardian` table). See 07 §3. | R0/R1 | PROF-FR-012, PRIV-FR-003, G-07 |

### 6.3 Genealogy and linking (GEN)

| ID | Requirement | Phase | Source |
|---|---|---|---|
| GEN-01 | A Person has an immutable UUID. Kind is one of `living`, `deceased` or `historical`. "Child" is not a kind: it means `is_minor = true`. "Non-user" is not a kind either: it means the Person has no active claim. | R0 | GEN-FR-001/002, G-08 |
| GEN-02 | Names: Nepali and English variants, aliases, former spellings | R0 | GEN-FR-003 |
| GEN-03 | Facts (birth, death, birthplace, residence, branch, generation) use FlexibleDate and carry provenance | R0 | GEN-FR-004/013 |
| GEN-04 | Direct edges are `parent_of` and `union_with` only. Reject self-links, cycles and duplicate edges. A Person has at most 2 biological parents. | R0 | GEN-FR-005…008 |
| GEN-05 | **Invitation linking.** An issuer creates a recipient-bound, expiring, single-use, revocable invitation for one unclaimed Person. Redemption claims the Person atomically. | R0 | CH-02, ID 02 |
| GEN-06 | **Mutual-consent linking.** Two verified adult accounts (02 §1) on a clear parent–child match each accept. The **parent side must already be linked.** The child side may be linked, or be a newcomer with no Person. In that case the commit creates the child's Person, claim and edge in one transaction (02 §4.3). After the second acceptance the edge is committed with `trust=mutual_consent` and sampled for review. One acceptance leaves it pending. An unlinked parent side goes to verifier review. | R0 | CH-02, FAM 01, ADR-0004, G-01 |
| GEN-07 | **Governed claims and change requests** (add parent, spouse or child, correct, record a death) go through a scoped verifier with evidence and a graph-impact preview. Verifiers can approve, reject or request a correction. Escalation goes to Super Admin. | R0 | CLAIM-FR-*, CHG-FR-* |
| GEN-08 | Search before creating. Duplicate candidates are scored and queued for review. | R0 | CLAIM-FR-001, DUP-FR-001…003, SRCH-FR-004 |
| GEN-09 | Duplicate merge keeps edges, provenance and old IDs. Conflicts are resolved explicitly. | R1 | DUP-FR-004…009 |
| GEN-10 | Tree view with progressive loading, plus an accessible list view | R0 | GEN-FR-009/010, design |
| GEN-11 | Branches and generations, with cross-branch connections that Super Admin governs | R1 | GEN-FR-011/012, ADM-FR-007 |
| GEN-12 | Records are archived, never hard-deleted. Direct admin edits require a justification and are audited. | R0 | GEN-FR-016/017 |
| GEN-13 | Privacy-filtered genealogy export for governance roles | R1 | GEN-FR-018, PRIV-FR-007 |
| GEN-14 | Import: dry run, reconciliation, commit, rollback per batch | R1 | ADM-FR-013, E2E-015 |

### 6.4 Kinship (KIN)

| ID | Requirement | Phase | Source |
|---|---|---|---|
| KIN-01 | Derive relationships from verified edges only: parent, child, sibling, grand- and great-relatives, cousins with degree and removal, in-laws | R0 | REL-FR-001…004 |
| KIN-02 | Labels are relative to the viewer, in English and in Nepali Nata/Saino, from a versioned approved rule set (workbook v0.2, 71 entries, loaded as a *candidate*) | R0 engine, R1 approved | REL-FR-005…007, FAM 02 |
| KIN-03 | Show a neutral label ("relative via father's line, 3 steps") when no approved term exists. Never invent a term. | R0 | REL-FR-012 |
| KIN-04 | Path explanation where permitted, a deterministic canonical path, and alternate paths available to admins | R1 | REL-FR-008/009 |
| KIN-05 | Traversal depth limit of 12 edges and a cache that is invalidated when an edge changes | R0 | REL-FR-010/011 |

### 6.5 Calendar (CAL)

| ID | Requirement | Phase | Source |
|---|---|---|---|
| CAL-01 | Native BS calendar opened from the Home header. Defaults to today in Asia/Kathmandu. BS-first grid aligned to weekdays, real month lengths, paired AD dates, month navigation, day agenda below the grid. | R0 | CH-05, CAL 01, CAL-FR-010 |
| CAL-02 | A versioned dataset defines supported years, observances and holidays, each with provenance. The UI separates "no events" from "data unavailable or out of range". | R0 | CAL-FR-001/006/007, ADR-0006 |
| CAL-03 | FlexibleDate storage: source calendar, source value, precision, normalized AD date and dataset version | R0 | CAL-FR-002 |
| CAL-04 | Toggle between BS-primary and AD-primary display without changing the stored data | R0 | CAL-FR-009 |
| CAL-05 | Show a Tithi only when the dataset provides it. Otherwise show "unavailable". | R0 | CAL-FR-008 |
| CAL-06 | Signed fixtures for conversion, recurrence and NPT midnight run in CI for both Dart and TypeScript | R0 | CAL-FR-013 |
| CAL-07 | When the device timezone is not Asia/Kathmandu, timed events also show the start time in device local time ("10:00 NPT · 05:15 London"). All-day events show only the NPT date. | R0 | G-18 |
| CAL-08 | A BS date outside the dataset (before BS 2000 or after the horizon) is stored with no `adDate`, shown as "BS only", accepted for historical and deceased Persons, and never used for birthday or reminder scheduling | R0 | G-16 |

### 6.6 Events, invitations and RSVP (EVT)

| ID | Requirement | Phase | Source |
|---|---|---|---|
| EVT-01 | Create a ceremony: type (marriage, Bratabandha, 84 Puja, puja, Dewali or Goth Puja, gathering, other), title, date (all-day or timed), optional venue with a map pin, notes | R0 | EVT 01, INV-FR-001/002 |
| EVT-02 | Audience presets resolved from the graph (D-03), narrowing, individual selection, preview with a recipient count | R0 | INV-FR-003…005, EVT 01 |
| EVT-03 | Publishing stores an audience snapshot (reproducible) and commits notification intents in the same transaction. Drafts send nothing. | R0 | INV-FR-010, EVT 01 |
| EVT-04 | Two alerts: the announcement at publish, and the event-day reminder at 08:00 NPT. Calendar push quiet hours 21:00–07:00. When the two coincide, the publication push represents both (owner-approved, migration 072). BS-dated events need D-04 before they can be scheduled. | R0 | EVT 02, CH-05 |
| EVT-05 | Edit (versioned), reschedule and cancel. Obsolete jobs are fenced and affected invitees are notified. | R0 | INV-FR-009, CAL-FR-012 |
| EVT-06 | RSVP: Going, Maybe or Not going, changeable, one current response per invitee | R0 | INV-FR-007, FAM 04 |
| EVT-07 | The organizer is notified once per committed change (debounced 2 min) and sees the roster with counts, including awaiting replies | R0 | INV-FR-008, FAM 04 |
| EVT-08 | Event visibility never grants access to other Person data | R0 | INV-FR-011 |
| EVT-09 | Rate limits and audit on send, resend, cancel and audience changes | R0 | INV-FR-012 |
| EVT-10 | Event card in chat (permission-checked, does not extend access), "Message organizer", "Create event group" | R0 | EVT 03, CH-09 |
| EVT-11 | Community and branch events created by authorized admins | R1 | CAL-FR-004, ADM-FR-010 |
| EVT-12 | **RSVP on behalf of** an invitee without the app (most often an elder). Allowed for the organizer, or for a linked relative within distance ≤ 1 of the invitee. Recorded with `proxy_by`, shown as "answered by …" in the roster, and the invitee can override it later. | R0 | G-12 |
| EVT-13 | **Marriage audience preset "both families"**: the union of the default audience for each partner's Person. A partner not yet in the tree is added as a custom include. | R0 | G-11 |

### 6.7 Life events: birthdays and memorials (LIFE)

| ID | Requirement | Phase | Source |
|---|---|---|---|
| LIFE-01 | Birthday notifications to relatives and followers according to the person's birthday visibility, recipients' preferences and blocks. Requires day-precision DOB. Stop after a verified death. | R1 | LIFE 02, CH-04 |
| LIFE-02 | Policy for 29 Feb in AD: celebrate on 28 Feb in non-leap years. For BS: if the month is shorter that year, use the last day of the month. | R1 | LIFE 02 |
| LIFE-03 | Memorial profile: propose a deceased ancestor from the tree. Search first, capture birth, death and death Tithi with provenance. The workflow is governed. | R1 | FAM 03, LIFE 03, GEN-FR-014/015 |
| LIFE-04 | Reject a death date before birth or in the future. Missing historical dates stay visibly incomplete. | R1 | LIFE 03 |
| LIFE-05 | Annual memorial (Shraddha) reminders generated from approved rules and verified kinship | R1 (flag) | FAM 03, CAL-FR-005 |

### 6.8 Ritual guidance (RIT)

| ID | Requirement | Phase | Source |
|---|---|---|---|
| RIT-01 | Jutho determination from a verified deceased Person to a viewer, using the approved versioned rule set (13, 5, 3, 1 days or not applicable) | R1 (flag) | JUT-FR-001…004, LIFE 04 |
| RIT-02 | UI shows the duration, indication colour, relationship basis and a disclaimer | R1 (flag) | JUT-FR-005 |
| RIT-03 | Exceptions with priority. Overlapping deaths use the precedence table. | R1 (flag) | JUT-FR-006, EC-0094 |
| RIT-04 | Incomplete, disputed or unverified relationships produce "cannot determine yet" | R1 | JUT-FR-007 |
| RIT-05 | Cached results are invalidated on graph or rule changes. Material calculations are audited. | R1 | JUT-FR-008/009 |
| RIT-06 | Tradition scope: a rule set applies only to the branches or traditions it is bound to | R1 | CH-03 |

### 6.9 Notifications (NTF)

| ID | Requirement | Phase | Source |
|---|---|---|---|
| NTF-01 | In-app inbox with read and unread state, plus push | R0 | NOT-FR-009 |
| NTF-02 | Category preferences (ceremonies, birthdays, memorials, chat, community, governance), each per channel | R0 | NOT-FR-004/005 |
| NTF-03 | Lock-screen-safe payloads, for example "New family ceremony" with no names | R0 | NOT-FR-006, CHAT-FR-011 |
| NTF-04 | A deep link opens an authorized destination, and authorization is checked again when it opens | R0 | NOT-FR-007, EC-0010 |
| NTF-05 | Idempotency key = (occurrence, recipient, kind, channel) | R0 | NOT-FR-008 |
| NTF-06 | Failures are retried with backoff and never roll back business data | R0 | NOT-FR-011, NFR-REL-002 |
| NTF-07 | Follow and unfollow People, branches and generations | R1 | NOT-FR-001/002 |
| NTF-08 | Admin broadcasts to a scoped audience | R1 | NOT-FR-010 |

### 6.10 Messaging and calls (MSG, CALL)

| ID | Requirement | Phase | Source |
|---|---|---|---|
| MSG-01 | Direct and group conversations between eligible members, with owner, admin and member roles | R0 | CHAT-FR-001/002/010 |
| MSG-02 | Real-time text using a client message ID for idempotent retry, so offline sends are never duplicated | R0 | CHAT-FR-003/007 |
| MSG-03 | Images and files: scanned, private. Limits: **5 MiB** per attachment, types PNG, JPEG, WebP and PDF, checked by magic bytes (as in the code today). Target: move uploads to the pre-signed quarantine pipeline (ADR-0011) instead of inline base64. | R1 | CHAT-FR-004, G-27 |
| MSG-04 | Sent, delivered and read states (each member can turn off read receipts) | R0 | CHAT-FR-005 |
| MSG-05 | History syncs across devices. Reconnecting pulls from the last acknowledged sequence number. | R0 | CHAT-FR-006 |
| MSG-06 | Block and remove are enforced on send, fetch, subscribe and rejoin | R0 | CHAT-FR-008 |
| MSG-07 | Report a message or user, and rate limits apply | R1 | CHAT-FR-009/013 |
| MSG-08 | Deletion and retention follow the policy. Admins can read message content only through a dual-approved, audited break-glass process. | R1 | CHAT-FR-012/014 |
| CALL-01 | 1:1 and group (≤ 8) voice and video calls through LiveKit, with ring, accept, decline, missed, end, mute, speaker, camera on or off and camera switch | R2 | MSG 02, CH-09 |
| CALL-02 | Background ringing (CallKit and PushKit on iOS, full-screen intent on Android). Removing a member revokes the call token immediately. | R2 | MSG 02 |

### 6.11 Community, Reels, media (COM, REEL, MED)

| ID | Requirement | Phase | Source |
|---|---|---|---|
| COM-01 | Posts in configurable categories, with text, images, location and contact (privacy-controlled), to the family or a branch | R1 | COM-FR-001/002, COM 01 |
| COM-02 | Chronological feed with stable cursor paging, filters and search | R1 | COM-FR-012 |
| COM-03 | Comments and reactions. Reactions ship in **R1** (the `community_reactions` table already exists). D-09 decides only the reaction type (proposed: one "namaste") and whether counts are shown. | R1 | COM 01, D-09, G-28 |
| COM-04 | Moderation by category and risk: report → queue → keep, restrict, remove, restore or escalate, with author notice and appeal | R1 | COM-FR-003…011 |
| COM-05 | Official notices require the publisher role. The inbox opens straight to the authorized detail page. | R1 | COM-FR-004, CH-10 |
| COM-06 | A post never creates a ceremony reminder | R1 | COM 01 |
| REEL-01 | Private family Reels: chronological, muted autoplay, tap for sound, seek bar, duration, caption, optional comments | R1 | MED 01, CH-08 |
| REEL-02 | Limits of 300 s and 20 MiB. The client compresses, the server validates, and interrupted uploads resume. | R1 | CH-08 |
| REEL-03 | Explicit empty, signed-out, unavailable, loading and error states | R0 | CH-07, CH-08 |
| REEL-04 | Moderator removal revokes playback within 60 s, because signed URLs have a short TTL | R1 | MED 01 |
| MED-01 | Pre-signed upload to quarantine, then scan, then promote to private storage. Reads are served through short-lived signed URLs after an authorization check. | R0 | MEDIA-FR-001…005 |
| MED-02 | Derivatives (thumbnail, display) never overwrite the original | R0 | MEDIA-FR-004 |
| MED-03 | Retention follows the owning entity | R1 | MEDIA-FR-006 |

### 6.12 Cultural content (CMS)

| ID | Requirement | Phase | Source |
|---|---|---|---|
| CMS-01 | Sections on Kashyap Rishi, Bindabasini Devi, Adhikari history, Goth Puja, Dewali, Shraddha and other approved topics, managed in admin and published without an app release | R1 | CUL-FR-001/002 |
| CMS-02 | Lifecycle of draft, review, approved, published, archived and superseded. A Religious Representative must approve. | R1 | CUL-FR-003/004/008 |
| CMS-03 | Rich content and bilingual variants, with a revision history | R1 | CUL-FR-005…007 |
| CMS-04 | Search indexes published content only | R1 | CUL-FR-009/010 |

### 6.13 Map (MAP)

| ID | Requirement | Phase | Source |
|---|---|---|---|
| MAP-01 | Household is its own governed entity. Coordinates are generalized to district or locality for broad viewers. | R2 | MAP-FR-001…005 |
| MAP-02 | An event venue map pin is independent of household privacy | R0 | MAP-FR-006 |

### 6.14 Search (SRCH)

| ID | Requirement | Phase | Source |
|---|---|---|---|
| SRCH-01 | Person search by Nepali or English name, alias or transliteration, with filters for branch, generation, location and life status. Results contain only permitted fields. Paging is deterministic. | R0 | SRCH-FR-001…003/006/007 |
| SRCH-02 | Content, event and community search within each module | R1 | SRCH-FR-005 |
| SRCH-03 | Admin lookup by exact ID | R0 | SRCH-FR-008 |

### 6.15 Administration and audit (ADM, AUD)

| ID | Requirement | Phase | Source |
|---|---|---|---|
| ADM-01 | Role-based dashboard queues: claims, changes, duplicates, reports, link samples | R0 | ADM-FR-002/003 |
| ADM-02 | Person and edge inspector, plus governed direct edits | R0 | ADM-FR-004/005 |
| ADM-03 | Manage users, roles and verifier scopes | R0 | ADM-FR-008 |
| ADM-04 | Rule-set manager for Nata/Saino, Jutho and the calendar dataset: upload, validate against fixtures, approve, activate | R1 | ADM-FR-012 |
| ADM-05 | Import tooling | R1 | ADM-FR-013 |
| ADM-06 | Audit search by actor, action, entity, date and correlation ID | R0 | ADM-FR-014 |
| ADM-07 | Typed, permissioned configuration (including capabilities and flags) with change history | R0 | ADM-FR-015 |
| ADM-08 | Integration and queue health, with no secrets exposed | R0 | ADM-FR-016 |
| AUD-01 | Append-only audit events (actor, action, target, ts, correlation, reason, safe diff), tamper-evident through a hash chain | R0 | AUD-FR-001…003 |
| AUD-02 | Evidence files carry checksum, provenance and access logs | R0 | AUD-FR-004/005 |
| PRIV-01 | Versioned consent acknowledgements | R0 | PRIV-FR-006 |

## 7. Non-functional requirements

The frozen NFRs stay as they are (latency p95 ≤ 500 ms reads and ≤ 800 ms writes, 1M Persons, 100k users, 10k WebSocket connections, 99.9%, RPO 15 min, RTO 4 h, TLS 1.2+, Keystore and Keychain storage, OWASP controls, rate limits, structured logs with correlation IDs, budget alerts). Clarifications added in this redesign:

- **Pilot-scale targets.** R0 must meet the latency targets with 50 users on the staging footprint. Scale targets are validated by load test before GA, not before the pilot.
- **Proposed re-baseline (G-22, through change control).** The frozen capacity numbers are sized for a public social network, not for one extended family. They drive cost and test effort without matching real use. Proposed GA *commitment* vs. frozen *stretch*:

  | NFR | Proposed GA commitment | Frozen value (kept as stretch) |
  |---|---|---|
  | Persons in the graph | 50,000 | 1,000,000 |
  | Registered accounts | **10,000** (owner target, 8 Dec 2026) | 100,000 |
  | Concurrent WebSocket connections | 1,000 | 10,000 |
  | Morning reminder burst | 10,000 pushes dispatched 08:00–08:15 NPT | — |
  | Availability (monthly) | 99.5% | 99.9% |
  | Read / write latency p95 | ≤ 500 / 800 ms (unchanged) | same |
  | RPO / RTO | 15 min / 4 h (unchanged) | same |

  The load test before GA proves the commitment with 2× headroom. The capacity review at `393a7ff` (13 §8.2) found two blockers for 10k: chat polling and sequential push dispatch. Both are in the R0 backlog (E0). A Jyphra change-control record is needed before the frozen value is replaced.
- **Offline.** The calendar dataset is bundled in the app, so the public calendar works fully offline. The last-fetched agenda, tree context and chat history are readable offline, and writes queue locally with idempotency keys.
- **Supported devices.** Android 8 (API 26) and later, and iOS 15 and later. Reference low-end device: a 2 GB RAM Android.
- **Localization.** Nepali and English are complete for every member surface. Numerals and dates follow the locale (Devanagari numerals in Nepali).
- **Accessibility.** WCAG 2.2 AA equivalent: 48 dp tap targets, text scaling to 200%, screen-reader labels on every control, reduced motion respected.

## 8. Out of scope

Payments, in-app AI, LLMs or MCP integrations (see the original doc 12, which is unchanged), public profiles, cross-family social networking, and SMS during the pilot.

## 9. Requirement register conventions

- Module IDs (`IAM-01`) are the working IDs used in code, PRs and tests.
- Every module ID cites frozen IDs or `X-<module>-<nnn>` additions. A frozen ID is never renumbered.
- The full mapping of all 224 FRs, 77 other criteria and 260 edge cases, with phase and test layer, is in [traceability/requirements-map.csv](traceability/requirements-map.csv).
- Release status (Pass, Fail or Blocked plus evidence) lives in the repo's `RELEASE_ACCEPTANCE_LEDGER.csv`, never in this document.
