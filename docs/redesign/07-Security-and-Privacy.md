# 07 · Security and privacy

## 1. Data classification

| Class | Examples | Handling |
|---|---|---|
| **C3 Restricted** | OTP codes, tokens, MFA secrets, evidence documents, exact household coordinates, minors' DOB, message content | Encrypted at rest (DB volume and object store). Field-level encryption for MFA secrets. Never logged. Access audited. |
| **C2 Private** | DOB, phone, email, address, death details, Jutho and Shraddha guidance, event details, RSVP, photos | Visibility-controlled. Minimized in APIs. Never shown in push previews. |
| **C1 Family** | Names, relationships, branch, generation, avatar (by default) | Visible to linked relatives according to visibility rules |
| **C0 Public** | Calendar dataset, observances, published cultural content | Bundled or public |

## 2. Roles and permissions

Scopes: **self**, **branch** (a branch subtree assigned to the role) and **global**.

| Capability | Member | Organizer | Branch Verifier | Branch Admin | Moderator | Content Mgr | Religious Rep | Data Steward | Super Admin |
|---|---|---|---|---|---|---|---|---|---|
| Edit own profile, preferences | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Propose links, claims, changes | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Issue Person invitation | close relative* | | branch | branch | | | | | global |
| Decide claims and change requests | | | branch, not own† | branch, not own† | | | | | global, not own† |
| Revert a sampled mutual-consent edge | | | branch | branch | | | | | global |
| Direct Person or edge edit (justified) | | | | branch | | | | | global |
| Merge duplicates, cross-branch edges | | | | | | | | | global |
| Publish family event | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Publish branch or community event, broadcast | | | | branch | | | | | global |
| Official notice | | | | branch | | | | | global |
| Moderate posts, Reels, chat reports | | | | | global | | | | global |
| CMS draft and edit | | | | | | ✓ | | | |
| Approve CMS and rule sets | | | | | | | ✓ | | |
| Import and export genealogy | | | | | | | | ✓ (dual approval) | ✓ |
| Manage roles, users, config | | | | | | | | | ✓ |
| View audit | | | own decisions | branch | own actions | | | ✓ | ✓ |

\* A linked member may issue an invitation for an unclaimed Person who is within distance ≤ 2 of them. Issuing is rate-limited and the invitation is sampled for review.
† Reviewer independence: nobody may decide a request they submitted, one that concerns their own Person, or one that concerns a Person within distance ≤ 1 of their own. This is enforced by a policy check plus the DB check on `change_request`.

Every privileged role requires a TOTP MFA session (`privileged=true`, 8 h absolute and 30 min idle). Role grants and revocations are audited and take effect on the next request, because roles are loaded per request and never cached in the JWT beyond the role version number.

## 3. Field visibility defaults

| Field | Default | Member can widen to | Minor (< 18) |
|---|---|---|---|
| Full DOB | relatives (day and month), year to members | members | year only, immediate family |
| Phone, email | only_me | relatives | locked only_me |
| Address | only_me | relatives | locked only_me |
| Occupation, education | relatives | members | relatives |
| Photo | relatives | members | immediate family |
| Death details | relatives | — | — |

The serializer applies visibility based on the viewer's relationship, computed from the kinship cache distance plus the immediate-family check. Search results and audience previews use the same serializer, which closes the side channels named in EC-0063 and onward.

**Minors (G-07).** Age is computed from the day-precision DOB in NPT.

- **Under 16** can't self-register (IAM-08). They exist only as Persons managed by a guardian (PRF-10, R1).
- **16–17 self-registered accounts** get the *Minor* column above as locked defaults. They can't take part in mutual-consent linking (adults only), can't issue access invites or Person invitations, and can't hold a governance role. They can RSVP, chat and read the calendar.
- **Turning 18** does not widen any setting automatically. The member is asked once to review their privacy settings.
- **Guardians (R1).** A `guardian` row links a minor Person to the account of a verified parent (an active `parent_of` edge to that Person). A guardian can manage the minor's profile fields and visibility within the minor defaults, but can never widen past them.

R0 has no real minors, because the pilot uses fictional data. The age floor and minor defaults are still enforced in R0, so the behaviour is tested before GA.

**Levels, defined exactly** (terms in [02 §1](02-Domain-Model.md#1-glossary)):

| Level | Who can see it |
|---|---|
| `only_me` | The account that owns the field, plus a governance role acting on a request about this Person (audited) |
| `immediate_family` | Parents, children, spouses in an active union, and siblings of the owner's Person |
| `relatives` | Kinship distance ≤ `visibility.relatives_max_distance` (default **4**) over verified edges (G-04) |
| `members` | Any linked account |

An unlinked account counts as none of these. It sees its own profile, public (C0) content, and the minimum Find-my-family fields in §4. Changing `relatives_max_distance` is a Super Admin configuration change, audited, and it takes effect on the next request, because the distance is compared at read time.

**Freshness (G-03).** The distance used here must come from a kinship-cache row at the current `graph_version` ([04 §4](04-Data-Model.md#kinship-cache)). A stale row is recomputed first and treated as "not related" until then. So when a verifier reverts a wrong link, the people it wrongly connected lose access on their very next request.

## 4. Threat model (STRIDE summary)

| Threat | Scenario | Control |
|---|---|---|
| Spoofing | OTP brute force or SIM swap | Hashed codes, 5 attempts, only the newest challenge is valid, throttles per destination, IP and device. Recycled numbers trigger claim re-review (EC-0018). |
| Spoofing | A malicious relative links themselves to a wealthy branch | Mutual consent only between *verified accounts* on both ends of a parent–child link, plus post-hoc sampling and a reviewer revert. Every other case goes to review. |
| Tampering | A member edits trusted genealogy | Members have no write path to `edge` or `person`, only through `change_request` |
| Tampering | Audit log altered | Append-only grant plus a hash chain verified nightly. The chain head is exported daily to the object store, which is write-once. |
| Repudiation | A reviewer denies a decision | Audit row with actor, MFA session and correlation ID |
| Info disclosure | An event leaks to a non-audience relative | 404 on detail, audience-filtered period endpoint, eligibility recheck at send, and generic push text |
| Info disclosure | Media URL shared outside | Signed URLs with 5 min TTL. Removal deletes the CDN cache key. |
| Info disclosure | Matching inputs exposed through Find my family | Suggestions return only display name, generation and branch, never DOB or parent names |
| Info disclosure | A stranger with an account enumerates the family through Find my family (G-05) | Only accounts that hold an access invite can sign in (D-11). Suggestions are limited to Persons within distance ≤ 6 of the access-invite issuer's Person, capped at 5 per query and 30 per day per account, and logged. |
| Info disclosure | A wrongly linked relative keeps getting alerts or seeing private fields after a verifier reverts the link (G-02, G-03) | The archive marks affected events stale in the same transaction. The dispatcher won't send for stale events. Visibility never uses a stale kinship row (I-11, I-12). |
| DoS and abuse | Invitation or message spam | Rate limits per route class, a cap on invitation issuance, report and block |
| Elevation | Out-of-scope verifier action | Every decision runs `can(actor, 'decide', request)` with a branch-scope check against `request.branch_id` and the edge endpoints' branches |
| Upload abuse | Malware or polyglot files | Quarantine bucket, ClamAV, magic-byte sniffing, re-encoded image derivatives, a fixed MIME allowlist |

## 5. Session and token handling

- Access JWT lives 15 min and is signed with EdDSA. The key rotates every 90 days and is published through JWKS.
- The refresh token is opaque (256-bit), stored as a hash, and rotates on every use. Presenting an already-used token revokes the whole family (AUTH-FR-006).
- On mobile, tokens are stored with `flutter_secure_storage` (Keystore and Keychain), and are cleared on logout and on a `SESSION_REVOKED` response (EC-0019).
- The admin web uses httpOnly, Secure, SameSite=strict cookies, a CSRF double-submit token and a strict CSP.

## 6. Privacy compliance inputs (for RG-07)

- **Nepal Individual Privacy Act 2075 (2018)** and its regulations: consent before collecting personal data, purpose limitation, subject access and correction. The data processing record is maintained in `docs/privacy/ROPA.md` (to be created by Privacy).
- **Google Play and App Store:** a data-safety or privacy-nutrition declaration, an in-app account deletion path, and a web deletion URL.
- **Data of non-users and deceased people:** collected under family-genealogy legitimate interest. The policy and notice must say so, with a removal-request path for living non-users.
- **Production import:** a consent record per data source (`import_batch.consent_ref`), and nothing is promoted without Data Steward and Super Admin dual approval.

## 7. Security verification for each release

SAST (Semgrep), dependency audit (`pnpm audit`, `dart pub outdated --mode=security` or OSV), secret scan (gitleaks), container scan (Trivy), DAST on staging (OWASP ZAP baseline), and the authz matrix test (section 2 rendered as a table-driven test across a member, the target, an unrelated account, an in-scope verifier and an out-of-scope verifier). A third-party penetration test is required before GA (RG-05).
