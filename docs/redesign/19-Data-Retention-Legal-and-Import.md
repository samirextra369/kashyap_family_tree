# 19 · Data retention, legal documents and import

Status: **Proposed. Not legal advice.** The Privacy Owner must have a qualified Nepali lawyer review §2–§4 before GA. This doc closes readiness-review items A-09 and A-10 as drafts, and A-11.

## 1. Principles

1. Keep personal data only as long as its purpose needs it (the purpose-limitation principle of the Individual Privacy Act 2075).
2. **Genealogy is the exception by design.** Persons and verified edges are the family's historical record and are kept indefinitely (invariant I-1). A member who leaves takes their *account* data with them, while the Person stays as an unclaimed record, unless a removal request is granted (§3).
3. Deletion must be real: removed from the database, object storage and derived copies. Backups expire on their own schedule (§2, last row).
4. Every retention job is idempotent and audited. It logs counts, never contents.

## 2. Retention schedule

| Data | Class (07 §1) | Kept for | Then | Basis |
|---|---|---|---|---|
| OTP challenges | C3 | 24 h after expiry | Hard delete | Security only |
| OTP evidence and auth audit (no codes) | C3 | 1 year | Delete | Security investigation |
| Sessions and refresh-token families | C3 | 30 days after revoke or expiry | Delete | |
| Device push tokens | C2 | Until invalid, or 90 days unused | Delete | |
| Access invites | C2 | 90 days after used, revoked or expired | Delete the destination hash, keep the count | |
| Profile (self-reported) | C2 | While the account exists | Deleted 30 days after an account deletion request (grace period to cancel) | Consent / contract |
| Person, names, facts, edges | C1–C2 | Indefinitely (I-1) | Archived, never deleted, unless removal is granted (§3) | Family-genealogy legitimate interest |
| Claims, link requests, change requests | C2 | Indefinitely (governance record) | Payload fields with personal data are redacted 2 years after closure | Audit |
| Evidence documents | C3 | Until the decision plus 2 years | Delete the file, keep checksum and metadata | Audit |
| Event, revisions, audience snapshot | C2 | Event archive + 2 years | Delete revisions and snapshot, keep an aggregate | Reproducibility (INV-FR-010) |
| RSVPs and history | C2 | Same as the event | | |
| Notification intents and delivery journal | C2 | 90 days | Delete | Ops evidence |
| In-app inbox items | C2 | 1 year, or until the member deletes them | Delete | |
| Chat messages and attachments | C3 | While the conversation exists. The member can delete their own messages. Deleted for everyone after **both** sides delete (direct) or the group is closed and 90 days pass. | Hard delete, including media | MSG-08 |
| Community posts, comments, Reels | C2 | While published. Removed content: 180 days (for appeal), then delete. | | COM-04 |
| Moderation reports and actions | C2 | 2 years | Delete the reporter identity, keep the action | |
| Analytics events (doc 18) | C2 pseudonymous | 13 months | Aggregate, then delete | Legitimate interest + opt-out |
| Audit events (hash chain) | C2 | 7 years | Archive the cold chain export | Tamper evidence |
| Application logs | C2 (redacted) | 30 days (staging 14) | Rotate | Ops |
| Backups | all | Postgres PITR 7 days, daily snapshots 35 days | Expire | RPO 15 min |
| Import batches (raw payload) | C3 | Until promotion + 90 days | Delete the payload, keep the report and hash | Consent ref kept |

**Account deletion flow** (PRF-09, store requirement):

1. Request (in-app or web URL), confirmed by OTP.
2. 30-day grace period. Signing in again cancels.
3. The account is deleted: auth, profile, push tokens, preferences, and the member's messages per the chat rule.
4. The Person stays as an unclaimed record with `kind` unchanged. The claim is `revoked` with reason `account_deleted`.
5. Confirmation by email or SMS.
6. An audit row records the action without personal data.

## 3. Rights requests

| Request | Who | Handling | Target time |
|---|---|---|---|
| Access / export ("what do you hold about me") | Member | A self-service export (JSON plus media zip) of the profile, their Person's facts, claims, RSVPs, own messages and posts | 30 days (legal), aim 7 |
| Correction | Member | Profile: self-edit. Person facts: a change request (GEN-07). | Normal review SLA |
| Deletion of account | Member | §2 flow | 30 days |
| **Removal of a living non-user's Person** | The person themselves, or a guardian | A form on the web. The Privacy Owner and Super Admin decide. If granted, the Person's names and facts are redacted to "Private relative", while edges stay so the graph isn't broken. Audited. | 30 days |
| Objection to analytics | Member | Toggle in privacy settings. Their rows are deleted. | Immediate |
| Deceased relatives | Close family (distance ≤ 1) | Memorial content changes go through a change request. | Normal |

## 4. Legal and policy documents (to be drafted with counsel)

| Document | Purpose | Owner | Needed by |
|---|---|---|---|
| Privacy notice (ne + en) | What is collected, why, retention (§2), rights (§3), contact, non-user and deceased data, analytics | Privacy Owner | Closed beta |
| Terms of use (ne + en) | Eligibility (16+, invite-only), conduct, family-record nature, no public profiles, suspension | PO | Closed beta |
| Community guidelines | Categories (F-04), prohibited content, moderation and appeal | Moderator + PO | R1 community |
| Pilot tester terms | Fictional data only, confidentiality, feedback | PO | R0 pilot |
| ROPA (`docs/privacy/ROPA.md`) | Record of processing: each purpose, data, basis, retention, processors | Privacy Owner | Closed beta |
| Processor list | Hosting, Postgres, R2 or B2, email provider, FCM/APNs, Sentry, Grafana Cloud, SMS provider (GA) | Platform | Closed beta |
| Store data-safety forms (Play) and privacy labels (App Store) | Derived from the ROPA | Mobile Lead | Store submission |
| Breach response | Who decides, who is told, timeline (11 §6) | Privacy Owner + Platform | Closed beta |

**Jurisdiction check (for counsel):**

- Nepal's Individual Privacy Act 2075 (2018) applies.
- A separate data protection bill has been discussed. Recheck its status before GA.
- **Relatives living in the EU or the UK:** check whether GDPR or UK GDPR applies. The app targets them as members, so it may. If it does, add a lawful-basis statement and a representative assessment.
- **Minors:** confirm that 16 is a lawful self-registration age in each jurisdiction (D-07).

## 5. Import specification (real family data, R1 and closed beta)

### What exists in code

`GenealogyImportPayload` (`packages/contracts/src/genealogy-import.ts`, `schemaVersion: 1`) carries:

- persons, with Nepali and English names, gender, living status, generation, birth and death (`value`, `calendar`, `precision`), `sourceRef`, `consent`, `verification` and `visibility`
- parent links (with `parentRole`, `certainty`)
- unions, evidence sources, branches, residences, private contacts and disputed claims

The API stages the payload, validates it (including target-field reconciliation and peer batches), and reports. **Promotion to the live graph is not built** (`promotionAllowed: false`). That is the remaining R1 work (GEN-14, RG-03).

### Source → payload

The owner must first answer: **in what form does the family's existing bansawali exist?** (paper book, scanned pages, Excel, or another app's export). Until that's known, the recommended intake path is a spreadsheet template that maps 1:1 to the payload:

| Sheet | One row per | Required columns | Maps to |
|---|---|---|---|
| `persons` | Person | `source_id`, `name_ne`, `gender` (M/F/U), `living` (living/deceased/historical), `generation`, `source_ref` | `persons[]` |
| | | Optional: `name_en`, `birth_value`, `birth_calendar` (BS/AD), `birth_precision` (day/month/year/unknown), the same for death, `branch_source_id`, `birth_place`, `occupation`, `notes` | |
| `parents` | parent→child link | `source_id`, `parent_source_id`, `child_source_id`, `type` (biological/adoptive/step), `certainty` (certain/probable/uncertain), `source_ref` | `parentLinks[]` |
| `unions` | marriage | `source_id`, `partner1_source_id`, `partner2_source_id`, `status` (current/ended/widowed), optional start and end | `unions[]` |
| `sources` | document or informant | `source_id`, `type` (book/interview/certificate), `description`, `reliability` | `evidenceSources[]` |
| `branches` | branch | `source_id`, `name_ne`, optional parent | `branches[]` |

### Cleaning rules (applied by the converter, each reported in the dry run)

1. Never invent a date: an empty birth stays `unknown`. "around 2010" becomes `year` + `approximate`.
2. A BS date outside the dataset is BS-only (CAL-08).
3. Names keep their source spelling exactly. Normalized forms are only for duplicate detection (doc 15).
4. Contacts (phone, email) are imported only with a `consentStatus` of `given`. Everything else is dropped and counted.
5. A Person with more than 2 biological parents, a cycle, or a parent younger than 12 years older than the child is rejected **for that row**, with an issue code. The batch still dry-runs.
6. Duplicates above the strong threshold against the live graph are listed for the Data Steward and never merged automatically.

### Promotion (to build in R1)

Dry run → Data Steward review → Super Admin approval (dual approval, separate people, doc 17 §2) → promotion in one transaction per batch, with `edge.trust='import'` and `person.created_via='import'` → per-batch rollback available for 30 days → audit.
