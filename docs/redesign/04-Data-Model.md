# 04 · Data model (PostgreSQL 16)

This is the logical (target) schema. Physical table names in the repo differ (for example `user_accounts`, `persons`, `calendar_events`, `audit_outbox`). See [13 §4](13-Codebase-Reconciliation.md#4-logical-model-docs-0206--physical-names-in-the-repo). The migrations in `database/migrations` are the physical authority. When this document and a migration disagree, the migration wins, and this document must be updated in the same PR.

Conventions: every table has `id uuid primary key default gen_random_uuid()`, `created_at timestamptz not null default now()` and `updated_at timestamptz` (left out of the listings below for brevity). Status columns are Postgres enums. Foreign keys are indexed. No table holding genealogy, audit or identity data allows a `DELETE` grant to the application role.

## 1. Entity-relationship overview

```
account 1─* session *─1 device            account 1─1 profile
account 1─* account_role (role, scope_branch_id?)
account 1─0..1 claim(active) 1─1 person
person 1─* person_name   person 1─* person_fact
person *─* person (edge: parent_of | union_with)
invitation *─1 person      link_request *─1 person (×2)     change_request *─1 person
event 1─* event_revision   event 1─* audience_member   event 1─* occurrence 1─* notification_intent
event 1─* rsvp             conversation 1─* conversation_member   conversation 1─* message
post 1─* comment   reel  report  moderation_action   media_object
rule_set 1─* rule          audit_event (hash chain)   evidence   outbox   idempotency_record
```

## 2. Identity

```sql
create type account_status as enum ('active','disabled','suspended','deletion_pending','deleted');
create table account (
  email citext unique, phone_e164 text unique,
  status account_status not null default 'active',
  locale text not null default 'ne', min_age_attested_at timestamptz,
  check (email is not null or phone_e164 is not null)
);
create table otp_challenge (
  channel text not null check (channel in ('email','sms')), destination_hash bytea not null,
  code_hash bytea not null, attempts int not null default 0, expires_at timestamptz not null,
  superseded_at timestamptz, consumed_at timestamptz
);  -- only the newest unconsumed, unsuperseded challenge per destination is valid (EC-0013)
create table session (
  account_id uuid not null references account, device_id uuid references device,
  refresh_family uuid not null, refresh_hash bytea not null, rotated_at timestamptz,
  revoked_at timestamptz, revoke_reason text, privileged boolean not null default false,
  expires_at timestamptz not null
);
create table device (account_id uuid not null references account, platform text, app_version text,
  push_token text, push_token_invalid_at timestamptz, last_seen_at timestamptz);
create table account_role (account_id uuid references account, role text not null,
  scope_branch_id uuid references branch, granted_by uuid, revoked_at timestamptz);
create table mfa_factor (account_id uuid references account, kind text default 'totp',
  secret_enc bytea not null, confirmed_at timestamptz);
create table consent_ack (account_id uuid references account, policy_key text, policy_version text,
  accepted_at timestamptz not null);
create table access_invite (          -- the sign-in allowlist (IAM-09); not a Person invitation
  destination_hash bytea not null,    -- hash of normalized email or E.164 phone
  channel text not null check (channel in ('email','sms')),
  issuer_account_id uuid not null references account,
  issuer_person_id uuid references person,   -- scopes Find-my-family suggestions (07 §4)
  status text not null default 'issued' check (status in ('issued','used','revoked','expired')),
  expires_at timestamptz not null, used_by uuid references account, used_at timestamptz
);
create unique index access_invite_open on access_invite(destination_hash) where status='issued';
-- Code (9 Dec 2026): built as `access_invites` in migration 077 (+ .down.sql), behind
-- AUTH_ACCESS_INVITES_ENFORCED (default off; the env allowlist AUTH_EMAIL_PILOT_ALLOWLIST still
-- applies while it is off). Differences from the sketch above: plural table name; destination_hash
-- is HMAC-SHA256 with its own ACCESS_INVITE_HASH_KEY; extra issuer_kind ('member'|'system'),
-- revoked_by and import_source columns; paired CHECKs (used_by/used_at, revoked_at/revoked_by).
-- Existing members sign in without an invite. The invite is consumed inside account creation.
-- Minors cannot issue invites (MinorPolicyService, E1-2).
```

## 3. Profile (self-reported)

```sql
create table profile (
  account_id uuid primary key references account,
  display_name_ne text, display_name_en text,
  dob jsonb not null,               -- FlexibleDate, precision='day' required for new profiles
  father_name_hint text, mother_name_hint text, grandparent_hint text, village_hint text,
  photo_media_id uuid references media_object,
  fields jsonb not null default '{}',   -- contact, address, occupation, education, bio…
  visibility jsonb not null default '{}', -- field/group → only_me|immediate_family|relatives|members
  link_state text not null default 'unlinked'
);
create table preference (account_id uuid references account, category text, channel text,
  enabled boolean not null, primary key(account_id, category, channel));
```

## 4. Genealogy

```sql
create type person_kind as enum ('living','deceased','historical');
create table person (
  kind person_kind not null, sex text check (sex in ('M','F','X','U')),
  birth jsonb, death jsonb, death_tithi jsonb,      -- FlexibleDate / tithi record
  branch_id uuid references branch, generation int,
  is_minor boolean not null default false,
  status text not null default 'active' check (status in ('active','archived','merged')),
  merged_into uuid references person,
  created_via text not null   -- self_claim|proposal|import|admin_direct
);
create table person_name (person_id uuid references person, script text check (script in ('deva','latn')),
  given text, family text, full_text text not null, kind text default 'primary', -- primary|alias|former
  normalized text not null);   -- transliteration + lowercase + diacritic fold, GIN trigram index
create table person_fact (person_id uuid references person, key text, value jsonb,
  source text, evidence_id uuid references evidence, recorded_by uuid);

create type edge_kind as enum ('parent_of','union_with');
create type edge_trust as enum ('verifier','invitation','mutual_consent','import','admin_direct');
create table edge (
  kind edge_kind not null, from_person uuid not null references person, to_person uuid not null references person,
  parent_role text check (parent_role in ('biological','adoptive','step')),  -- parent_of only
  union_start jsonb, union_end jsonb,                                         -- union_with only
  status text not null default 'verified' check (status in ('verified','archived')),
  trust edge_trust not null, source_request_id uuid,
  check (from_person <> to_person)
);
create unique index edge_unique_active on edge(kind, from_person, to_person) where status='verified';
create unique index union_unique_pair on edge(least(from_person,to_person), greatest(from_person,to_person))
  where kind='union_with' and status='verified';
-- ≤2 biological parents and acyclicity are checked in GenealogyService.commitEdge() inside the tx
-- (SELECT … FOR UPDATE on both persons, recursive ancestor CTE limited to depth 64).

create table branch (name_ne text, name_en text, root_person_id uuid references person, parent_branch_id uuid);

create table claim (account_id uuid references account, person_id uuid references person,
  status text not null check (status in ('pending','active','rejected','revoked')),
  via text not null check (via in ('invitation','mutual_consent','verifier','self_new')));
create unique index claim_one_active_person  on claim(person_id)  where status='active';
create unique index claim_one_active_account on claim(account_id) where status='active';

create table invitation (
  person_id uuid not null references person, issuer_account_id uuid not null references account,
  recipient_hash bytea not null,         -- hash of normalized email/phone
  token_hash bytea not null unique, expires_at timestamptz not null,
  status text not null default 'issued' check (status in ('issued','redeemed','revoked','expired')),
  redeemed_by uuid references account, redeemed_at timestamptz
);

create table link_request (
  kind text not null check (kind in ('parent_child')),
  parent_person_id uuid not null references person,          -- must have an active claim (I-13)
  child_person_id uuid references person,                     -- null when the child is a newcomer (G-01)
  child_account_id uuid references account,                   -- set when child_person_id is null
  proposer_account_id uuid not null references account,
  parent_accepted_at timestamptz, child_accepted_at timestamptz,
  status text not null default 'proposed',  -- proposed|half_accepted|committed|needs_review|declined|withdrawn|expired|reverted
  expires_at timestamptz not null, committed_edge_id uuid references edge,
  created_person_id uuid references person,                   -- Person created at commit (newcomer case)
  match_score numeric, review_reason text,
  check ((child_person_id is null) <> (child_account_id is null))
);
create unique index link_request_open on link_request(parent_person_id, coalesce(child_person_id, child_account_id))
  where status in ('proposed','half_accepted');

create table change_request (
  type text not null,  -- claim|add_parent|add_child|add_spouse|correct|record_death|new_person|memorial
  subject_person_id uuid references person, payload jsonb not null, graph_impact jsonb,
  submitter_account_id uuid references account, branch_id uuid references branch,
  status text not null default 'submitted', -- submitted|in_review|correction_requested|approved|rejected|escalated|withdrawn
  reviewer_account_id uuid, decision_reason text, decided_at timestamptz,
  check (reviewer_account_id is null or reviewer_account_id <> submitter_account_id)
);
create table guardian (               -- PRF-10, R1: manages an under-16 Person (07 §3)
  minor_person_id uuid not null references person,
  guardian_account_id uuid not null references account,
  basis_edge_id uuid not null references edge,      -- the guardian's own verified parent_of edge
  status text not null default 'active' check (status in ('active','ended')),
  ended_reason text);
create unique index guardian_one_active on guardian(minor_person_id, guardian_account_id) where status='active';
create table duplicate_candidate (person_a uuid, person_b uuid, score numeric, features jsonb,
  status text default 'open' check (status in ('open','not_duplicate','merged')));
create table person_merge (source_person_id uuid, target_person_id uuid, field_resolutions jsonb, decided_by uuid);
create table import_batch (source text, consent_ref text, status text, dry_run_report jsonb, committed_at timestamptz);
```

### Kinship cache

```sql
create table kinship_cache (viewer_person_id uuid, target_person_id uuid, path text, distance int,
  rule_set_version text, label_en text, label_ne text, label_status text, -- approved|neutral
  graph_version bigint, primary key (viewer_person_id, target_person_id));
```

`graph_version` is a global counter (a single-row table `graph_state(version bigint)`, updated inside the edge transaction) bumped on every edge commit **and every edge archive**. Audience resolution never reads this cache; it runs a recursive query on `edge` directly.

**Freshness rule (I-12, G-03).** Recomputing stale rows lazily is fine for display labels, but not for authorization. `KinshipReadPort.distance(viewer, target)` returns a distance only from a row whose `graph_version` equals the current value. Otherwise it recomputes first (one BFS for a single pair, or one single-source BFS for a list), and treats the pair as unrelated while it can't. Archiving an edge also deletes the cache rows where either endpoint of that edge is the viewer or the target.

## 5. Calendar and rules

```sql
create table rule_set (kind text check (kind in ('nata','jutho','shraddha','calendar','observance')),
  version text not null, tradition_scope text not null default 'default',
  status text not null check (status in ('candidate','approved','active','superseded')),
  effective_from date, approved_by uuid, approved_at timestamptz, checksum text not null,
  unique (kind, version, tradition_scope));
create unique index rule_set_one_active on rule_set(kind, tradition_scope) where status='active';
create table rule (rule_set_id uuid references rule_set, code text, path_pattern text,
  qualifiers jsonb, output jsonb, priority int, notes text);
create table rule_fixture (rule_set_id uuid references rule_set, input jsonb, expected jsonb, signed_by text);
```

The BS month-length table itself ships as a generated package (see [ADR-0006](adr/0006-native-bs-calendar-dataset.md)). The `rule_set(kind='calendar')` row records which version the server has active, and clients report their bundled version.

## 6. Events

```sql
create type event_status as enum ('draft','published','canceled','archived');
create table event (
  organizer_account_id uuid not null references account, type text not null,
  status event_status not null default 'draft', current_revision int not null default 0,
  scope text not null default 'family' check (scope in ('family','branch','community')),
  recurrence text check (recurrence in ('none','annual_bs','annual_ad','annual_tithi')),
  subject_person_id uuid references person,   -- birthday / memorial
  audience_stale_since timestamptz            -- set when an edge archive may have changed the audience (I-11)
);
create index event_audience_stale on event(audience_stale_since) where audience_stale_since is not null;
create table event_revision (event_id uuid references event, revision int,
  title text, notes text, date jsonb not null, start_time time, end_time time, all_day boolean,
  venue jsonb, audience_rule jsonb not null,
  edited_by uuid,                    -- null for system revisions
  change_reason text,                -- e.g. 'organizer_edit' | 'graph_changed' (system re-resolution)
  material_change boolean not null,
  primary key (event_id, revision));
create table audience_member (event_id uuid references event, revision int, person_id uuid, account_id uuid,
  reason text, primary key (event_id, revision, person_id));   -- immutable snapshot
create table occurrence (event_id uuid references event, revision int, local_date date not null,  -- NPT date
  starts_at timestamptz, status text default 'scheduled');
create table rsvp (event_id uuid references event, account_id uuid references account,
  response text not null check (response in ('going','maybe','not_going')),
  version int not null default 1, responded_at timestamptz not null,
  primary key (event_id, account_id));
alter table rsvp add column proxy_by uuid references account;   -- EVT-12: set when answered on someone's behalf
create table rsvp_history (event_id uuid, account_id uuid, response text, at timestamptz, proxy_by uuid);
```

## 7. Notifications

```sql
create table notification_intent (
  kind text not null,   -- event_announcement|event_reminder|event_changed|event_canceled|rsvp_changed|birthday|memorial|link_request|claim_decision|chat|community|notice
  occurrence_key text not null,   -- e.g. event:{id}:occ:{date}  / birthday:{person}:{year}
  recipient_account_id uuid not null references account,
  channel text not null check (channel in ('inapp','push','email')),
  source_revision int, due_at timestamptz not null,
  status text not null default 'scheduled', -- scheduled|dispatching|sent|suppressed|failed|dead
  suppress_reason text, attempts int not null default 0, last_error text,
  provider_message_id text, coalesced_into uuid,
  unique (occurrence_key, recipient_account_id, kind, channel)
);
create index notification_due on notification_intent(due_at) where status in ('scheduled','failed');
create table inbox_item (account_id uuid, intent_id uuid, title_key text, params jsonb,
  deep_link text, read_at timestamptz);
```

## 8. Messaging

```sql
create table conversation (kind text check (kind in ('direct','group')), title text,
  linked_event_id uuid references event, created_by uuid, last_seq bigint not null default 0);
create table conversation_member (conversation_id uuid, account_id uuid,
  role text check (role in ('owner','admin','member')), joined_at timestamptz, removed_at timestamptz,
  last_read_seq bigint default 0, primary key (conversation_id, account_id));
create table message (conversation_id uuid references conversation, seq bigint not null,
  sender_account_id uuid, client_msg_id uuid not null, kind text, -- text|media|event_card|system
  body text, media_id uuid, event_id uuid, deleted_at timestamptz,
  unique (conversation_id, seq), unique (conversation_id, sender_account_id, client_msg_id));
create table block (blocker_account_id uuid, blocked_account_id uuid, primary key (blocker_account_id, blocked_account_id));
create table call_session (conversation_id uuid, livekit_room text, started_by uuid, ended_at timestamptz);
```

## 9. Community, media, CMS

```sql
create table post (author_account_id uuid, category text, body text, audience jsonb,
  status text default 'published', -- pending_review|published|restricted|removed
  edited_at timestamptz, is_official boolean default false);
create table post_revision (post_id uuid, body text, at timestamptz);
create table comment (post_id uuid, reel_id uuid, author_account_id uuid, body text, status text);
create table reel (author_account_id uuid, media_id uuid not null, caption text, duration_ms int
  check (duration_ms <= 300000), audience jsonb, comments_enabled boolean default true, status text);
create table report (reporter_account_id uuid, target_type text, target_id uuid, reason text, detail text, status text);
create table moderation_action (target_type text, target_id uuid, action text, reason text,
  moderator_account_id uuid, appeal_of uuid);
create table media_object (owner_account_id uuid, purpose text, mime text, size_bytes bigint
  check (size_bytes <= 20971520), sha256 bytea, bucket text, key text,
  state text not null default 'pending_upload', -- pending_upload|uploaded|scanning|available|rejected|removed|deleted
  scan_result text, derivatives jsonb);
create table cms_article (slug text unique, topic text);
create table cms_revision (article_id uuid, lang text, title text, body jsonb, state text,
  author uuid, reviewer uuid, published_at timestamptz, supersedes uuid);
```

## 10. Governance and platform

```sql
create table audit_event (
  seq bigserial unique, actor_account_id uuid, actor_role text, action text not null,
  target_type text, target_id uuid, correlation_id text, reason text, diff jsonb,  -- redacted
  prev_hash bytea, hash bytea not null);   -- hash = sha256(prev_hash || canonical_json(row))
create table evidence (media_id uuid, sha256 bytea, provenance text, request_id uuid);
create table evidence_access_log (evidence_id uuid, accessor uuid, at timestamptz, purpose text);
create table outbox (topic text, payload jsonb, published_at timestamptz);
create table job (queue text, payload jsonb, run_at timestamptz, attempts int, locked_until timestamptz, status text);
create table idempotency_record (key text, account_id uuid, route text, response jsonb, expires_at timestamptz,
  primary key (key, account_id, route));
create table config_entry (key text primary key, value jsonb, updated_by uuid, history jsonb);
```

## 11. Migration and backfill rules

1. Every migration must apply forward from both a blank database and a populated copy of the previous schema (a CI job uses a seeded snapshot).
2. Expand, then contract. Add nullable columns or new tables, backfill in a worker job, and enforce `NOT NULL` or constraints in a later release.
3. Legacy rows with unknown DOB get `dob = {"precision":"unknown"}`. They never receive a placeholder date (I-8).
4. Any constraint added to `edge` or `claim` comes with a pre-check query that fails the migration if existing data violates it, plus a report.
5. Rollback strategy: prefer a forward fix. Destructive migrations require a restore rehearsal in staging first ([11-Operations](11-Operations.md#4-backup-and-restore)).

## 12. Logical tables → physical migrations (G-24)

The repo is the authority (see the header). This table shows where each logical concept lives today, so nobody builds a second copy. Checked at HEAD `393a7ff`.

| Logical (this doc) | Physical / migration | Status |
|---|---|---|
| `account`, `session`, `device` | `user_accounts`; sessions 053 (`session_family`); push tokens 056 (`push_token_registrations`) | Built |
| `otp_challenge` | Phone OTP tables (001–008), email identities 068, OTP evidence 050 | Built |
| `access_invite` | `access_invites` (077) | **Built** behind `AUTH_ACCESS_INVITES_ENFORCED`, default off (IAM-09, E1-3) |
| `profile` | Unlinked account profile 010, privacy defaults 074 | Built (no age floor, 13 §7) |
| `person`, `person_name`, `edge` | `persons` and related (001, 004, 005, 042, 052, 054) | Built |
| `claim` | Claims 062, 064, 065 | Built |
| `invitation` (Person invitation) | `person_link_invitations` 073, invitation snapshots 043 | Built |
| `link_request` (mutual consent) | none | **Gap** (needs D-02) |
| `change_request` | M4 governance 006–008 | Built |
| `guardian` | none | **Gap** (R1) |
| `branch` | Branch administration 045 | Built |
| `import_batch` | Import staging 046, immutability 047 | Built |
| `kinship_cache` / `graph_state` | Check the genealogy module before building | Verify |
| `rule_set`, `rule` | Cultural rule proposal governance 063 | Built (cultural). Calendar dataset approval not yet modelled |
| `event`, `event_revision`, `audience_member`, `occurrence` | `calendar_events` (019, 035, 048), `event_invitations`, `calendar_notification_recipients`, create receipts 059/060 | Built. `audience_stale_since` is a gap (I-11) |
| `rsvp` | `event_invitations` responses | Built. `proxy_by` is a gap (EVT-12) |
| `notification_intent` | `calendar_event_day_reminders` 072, `audit_outbox` (002, 009, 055), push journal 057, ops lookup 058 | Built |
| `inbox`, `preference` | Notification inbox 015 | Built |
| follow | `notification_follows` 016 | Built |
| broadcast | 017, 018 | Built |
| `conversation`, `message` | Chat 012, 020 (groups), 021 (receipts), 022 (reports), 023 (attachments) | Built |
| call | `chat_calls`, `chat_call_participants` 070 | Built, behind a capability |
| `post`, `comment`, reaction | Community 011 (`community_reactions`), 029–038 | Built |
| `reel` | 069 | Built, behind a capability |
| `media_object` | 024–028 | Built (chat attachments still inline, 13 §7) |
| household | `household_locations` 013 | Built (R2 surface) |
| CMS | Cultural revision CMS 041 | Built |
| `consent_ack` | Policy acknowledgements 061 | Built |
| config | Typed application settings 044 | Built |
| `audit_event` | Serialized audit chain 014, delivery 049/051 | Built |
| capability cohort | none: env flags only (13 §7) | Gap (R1) |
| birthday calendar choice | none | Gap (R1, LIFE-01/02) |
