# 08 · UX and design specification

The app keeps its existing visual system and gold launcher icon. This document defines structure, states and behavior, not a new visual style.

## 1. Navigation (fixed)

Bottom bar, in this order: **Home · Tree · Reels · Community · Profile**.
Home header, right side: **Calendar** · **Notifications (bell)**, with Calendar immediately left of the bell.
Tabs whose capability is off stay visible and show an explanatory state ("Reels are coming soon for your family"). This keeps the layout stable across builds (CH-07).

## 2. Screen inventory and states

Every screen defines the following states: `loading`, `content`, `empty`, `offline (cached)`, `error (retry)`, `forbidden/unavailable`. A screen without a design for each state is not ready for development.

| Screen | Key elements | Special states |
|---|---|---|
| Sign-in | Email or phone field, OTP entry (6 boxes with auto-advance and paste support), resend countdown | Not invited (pilot), locked, expired |
| Onboarding · About you | Name in Nepali and English (either one required), DOB picker with a BS/AD toggle, father and mother name hints (optional), photo (optional, skippable) | Invalid date for the month, future date, under 16 |
| Onboarding · Done | "Your profile is saved". Buttons: **Find my family**, **I have an invite link**, **Do this later** | |
| Find my family | Candidates shown as cards (name, generation, branch). Actions: **This is my father**, **This is my mother**, **Not them**, **Ask a verifier** | No candidates, so offer to request review |
| Link requests inbox | Direction sentence ("Ram says you are his father"), Accept, Decline | Waiting for the other person, needs review, expired |
| Tree | Tree canvas with focus on self, generation rows and lazy expansion, plus a **List view** toggle (alphabetical or by relation) | Unlinked: shows an explanation and a CTA instead of an empty canvas |
| Person detail | Relation label and its status (approved term, or neutral plus "awaiting approval"), visible facts, memorial badge | Restricted fields are hidden, never shown blurred |
| Calendar | BS-first month grid, paired AD date, today ring, observance dots, family event markers, swipe or arrow navigation, BS↔AD toggle, agenda below | Out of range, provisional year banner, stale data |
| Event editor | Type, title, date (prefilled from the selected day), all-day or time, venue, notes, **Audience** row showing a count | |
| Audience sheet | Preset chips, count, sample avatars, "N relatives don't use the app yet", narrow or add individuals | Count 0 disables Publish |
| Event detail | Status, date (BS and AD), venue map, RSVP segmented control, **Message organizer**, **Share to group**, organizer-only **Roster** | Canceled banner, changed-date banner, unavailable (404) |
| Roster (organizer) | Counts for Going, Maybe, Not going and Awaiting, with expandable lists | |
| Chat list and thread | Familiar messaging layout, call icons beside the ⋮ menu (R2), event cards with live status | Removed from group, blocked, sending, failed (tap to retry) |
| Reels | Vertical pager, muted autoplay, tap to toggle sound, seek bar with duration, caption, comments sheet | Empty, signed-out, capability off, loading, playback error, removed |
| Community | Category filters, post composer, official notice styling | Pending review (author only), removed |
| Profile | Self-reported fields with visibility chips, link state card, sessions, preferences, deletion | |
| Photo crop | Image with draggable edges and corners, a fixed-ratio toggle, preview circle, Reset, Cancel, Save. Accessible alternative: zoom and pan sliders. | Upload progress, failed with retry. The old avatar stays until success. |

## 3. Content and language

- Nepali is the default UI language. The toggle is in Profile → Language. Don't repeat both languages inside the same label.
- Numerals in Nepali use Devanagari (`२०८३`). Dates appear as `१ वैशाख २०८३` with `14 Apr 2026` secondary.
- Relationship labels: use the approved Nepali term with English in parentheses only if the UI language is English (for example, "Kaka (father's younger brother)").
- Error messages say what happened and what to do, for example "We couldn't save your photo. Your old photo is still in place. Try again".

## 4. Accessibility and comfort across generations

- Tap targets ≥ 48 dp. Text scales to 200% without truncating key actions. Agenda and roster reflow to a single column.
- Every icon button has a localized semantic label. Calendar cells announce "Baisakh 1, 2083, Tuesday, April 14, 2026, 2 family events".
- Reduced-motion setting turns off autoplay animations. Reels still autoplay muted unless the OS "reduce motion" or data-saver setting is on.
- Elder mode (automatic when the system font scale is ≥ 1.3): List view is the default in Tree, and the agenda appears before the grid.
- On a weak network, every write button shows its pending state and is disabled against double taps. Queued writes show a small "will send when online" chip.

## 5. Notification copy (lock screen safe)

| Kind | ne | en |
|---|---|---|
| Announcement | नयाँ पारिवारिक समारोह | New family ceremony |
| Reminder | आज पारिवारिक समारोह छ | Family ceremony today |
| Changed | समारोहमा परिवर्तन भयो | A ceremony changed |
| Canceled | समारोह रद्द भयो | A ceremony was canceled |
| RSVP | नयाँ उपस्थिति जवाफ | New RSVP response |
| Link request | परिवार जोड्ने अनुरोध | Family link request |
| Birthday | आज परिवारमा जन्मदिन छ | A family birthday today |

## 6. Usability acceptance

QA records task completion and time for four tasks with at least two elders and two young members: **first signup**, **find and link a parent**, **RSVP from a notification**, and **watch a Reel**. Targets: completion ≥ 90%, and signup in under 3 minutes for a young member or under 6 minutes for an elder.

## 7. Visual design source: Stitch

The visual mockups are in the Google Stitch project **"Kashyap Adhikari Genealogy Network"** (id `5108800662704449208`), exported to the workspace folder `docs/stitch_frontend_design/` (outside the repo, 24 MB, not committed; re-export from Stitch when needed). Each screen folder has a `code.html` (Tailwind HTML with inline images). Image assets (logo, tree illustration, lock icon, sample portrait) have a `screen.jpeg`. The `premium_*` screens are the latest direction.

**Status: reference only.** The design decisions are deferred (DS-01…DS-08 below). Until they're settled, this document (§1–§6) governs structure and behaviour. The mockups govern only look and feel.

### 7.1 Screen inventory → app → requirements

| Stitch screen (folder) | Flutter screen today (`apps/mobile/lib/screens`) | Requirements |
|---|---|---|
| `welcome_sign_in`, `mobile_entry_otp`, `otp_verification` | `sign_in_screen.dart` | IAM-01, IAM-09 |
| `onboarding_slide_1` (1 of 3, only slide 1 designed) | none | — (DS-07) |
| `home_dashboard`, `premium_home_dashboard` | `home_dashboard.dart` | CAL-01 entry, EVT, COM-05 |
| `family_tree`, `refined_family_tree`, `interactive_family_tree_premium` | `read_only_tree_screen.dart` | GEN-10, KIN-02/03 |
| `member_profile` | `person_detail_screen.dart` | PRF-04, KIN |
| `my_profile` | `member_account_screen.dart`, `profile_privacy_screen.dart` | PRF-03/04/07 |
| `deceased_member_profile`, `premium_deceased_member_profile_memorial` | `person_detail_screen.dart` (memorial variant) | LIFE-03/05 |
| `claim_your_profile` | `claim_profile_screen.dart`, `person_search_screen.dart` | GEN-07, GEN-08, SRCH-01 |
| `add_family_member` | `change_request_screen.dart` | GEN-07 |
| `family_calendar_1`, `family_calendar_2`, `premium_bs_calendar` | `nepali_calendar_screen.dart`, `calendar_events_screen.dart` | CAL-01…08 |
| `create_invitation` | `calendar_events_screen.dart` (editor), `calendar_audience_picker.dart` | EVT-01/02 |
| `wedding_invitation_card`, `premium_wedding_invitation` | `calendar_event_detail_screen.dart` | EVT-06, EVT-10, EVT-13 |
| `messages`, `chat_with_suresh_adhikari_1/2` (identical) | `chat_screen.dart` | MSG-* |
| `community` | `community_screen.dart`, `official_notices_screen.dart` | COM-*, F-04 |
| `notifications` | `notification_inbox_screen.dart` | NTF-01 |
| `cultural_hub` | `cultural_content_screen.dart` | CMS-* |
| `settings` | `member_account_screen.dart`, `device_sessions_screen.dart`, `follow_manager_screen.dart` | PRF-06, IAM-03, NTF-07 |
| not designed | `account_deletion_screen.dart`, `my_claims_screen.dart`, `my_change_requests_screen.dart`, `household_map_screen.dart`, `person_invitation_screen.dart`, `policy_acknowledgements_screen.dart`, `authenticator_screen.dart`, Reels | — (DS-08) |

### 7.2 Tokens used by the mockups

`design_system.md` in the export is a generic auto-migration ("Modern Heritage") and **does not match** the screens. The tokens the screens actually use (in each screen's `tailwind.config`):

| Token | Value | Notes |
|---|---|---|
| primary | `#8d4b00` (deep brown-saffron); premium calendar uses `#d97706` | Buttons, active nav |
| accent / highlight | `#f59e0b`, `#fef3c7` / `#92400e` chips | "You" node, tree connectors |
| secondary | `#895033` | |
| background | `#f8f9ff` (basic) → `#FDFBF7` / `#FFFBEB` warm cream (premium) | Premium is the direction |
| surface containers | `#eff4ff`, `#e6eeff`, `#dee9fc` | Blue-tinted, which clashes with the warm palette (DS-02) |
| fonts | Playfair Display (headings), Inter (body), Material Symbols Outlined | The Flutter theme already uses Inter and PlayfairDisplay |
| radius | 0.125–0.75 rem, with cards at about 16 px | |
| deceased styling | Greyscale avatar, grey card, 🪔 marker, label स्वर्गीय | |

### 7.3 Where the mockups conflict with the rules (design questions, deferred)

Mock content is illustrative. **It is never copied into code or fixtures.** Code follows the rules in docs 01, 02 and 07.

| # | Conflict in the mockups | Rule that wins | To decide in design |
|---|---|---|---|
| DS-01 | Three different bottom bars (Home/Tree/Calendar/Community/Profile; Tree/Profile/History/Menu; Lineage/Archive/Requests/Profile). §1 says Home · Tree · Reels · Community · Profile with Calendar in the header. | §1 until changed | Pick one bar, or confirm §1 |
| DS-02 | App name varies: Adhikari Vaidya, Adhikari Genealogy, Kashyap Vamshavali, Kashyap Gotra Adhikari, "Ancestry App". The logo says "Kashyap Adhikari Genealogy". | — | One product name (ne + en) |
| DS-03 | Kinship labels are hard-coded and inconsistent (Suresh = "Your Nephew", "Your Cousin" and तपाईंको काका) | KIN-02/03: labels come from approved rules or the neutral label. Never invent a term. | Neutral-label styling and the "awaiting approval" chip |
| DS-04 | Invented dates, BS↔AD pairs, Shraddha dates, "Generation 14", "ADK-7-42" IDs | CAL-05/08, I-8: never invent dates or Tithi. Show "unavailable". | Unavailable and provisional states for every date field |
| DS-05 | "Requires Elder Approval" and "Verified by Gotra Elders" | GEN-06/07: a verifier, mutual consent, or an invitation | Copy for the three link paths and the link-state banners |
| DS-06 | Phone-only sign-in | IAM-01: email in the pilot, phone at GA. Access invite needed. | Email variant, plus the "not invited" state |
| DS-07 | Onboarding shows 1 of 3 slides | — | Design slides 2–3, or drop the carousel |
| DS-08 | No designs for Reels, account deletion, claims and requests lists, invitations, MFA, policies, link-request inbox, Find my family, roster, event card, audience sheet | §2 states | Design these before their stories are Ready (doc 16 DoR) |

## 8. Admin portal UX (A-15)

The admin portal is `apps/admin` (Next.js). It needs a privileged session with TOTP (IAM-07). Every screen has the §2 states, plus **forbidden (out of scope)**, which shows "Not in your branch" without revealing the record.

| Screen | Roles | Key elements | Decision actions and guards |
|---|---|---|---|
| Dashboard | All privileged | Queue counts per role and scope, SLA breaches, integration health (ADM-08) | — |
| Claims queue / detail | Verifier, Branch Admin, Super Admin | Submitter's evidence (checksummed, access-logged), the candidate Person, a **graph-impact preview** (which edges and relatives change), competing claims, duplicate candidates | Approve, Reject (reason required), Request correction, Escalate. Disabled with an explanation when recusal applies (07 §2). |
| Change requests | Same | Diff view (before and after), FlexibleDate rendering with precision, evidence | Same |
| **Link samples** (new) | Verifier for the parent's branch | Both accounts' profiles, match signals (doc 15, verifier-only), the edge, the days remaining on the deadline | Keep, or Revert (reason required). The revert dialog lists the consequences: claim revoked, Person archived, N events re-resolved (02 §4.8). |
| Duplicates | Super Admin | Side-by-side compare, score and signals, field-by-field resolution | Not a duplicate, or Merge (with conflict resolution, GEN-09) |
| Person and edge inspector | Branch Admin, Super Admin | Full record, trust value of each edge, provenance, audit trail | Direct edit with a required justification (GEN-12) |
| Imports | Data Steward, Super Admin | Batches, dry-run reports, issue list by code, duplicate list | Dry run, Erase payload. Promote and Rollback need dual approval (R1). |
| Rule sets | Religious Rep (approve), Content Mgr (draft) | Versions, fixture results (pass or fail per fixture), diff between versions | Approve is disabled while any fixture fails. Activate takes an effective date. |
| CMS | Content Mgr, Religious Rep | Rich editor (ne and en), revision history, approval workflow | Submit, Approve, Publish, Archive (CMS-02) |
| Moderation | Moderator | Reports by category and risk, content with context, author history | Keep, Restrict, Remove, Restore, Escalate. The author is notified. |
| Users and roles | Super Admin | Accounts, role grants with scope, MFA status, access invites | Grant and revoke (audited, effective next request) |
| Settings | Super Admin | Typed config with history (`relatives_max_distance`, matching thresholds, `calendar.bsConversionApproved`, capabilities) | Change with a reason. A diff is shown before saving. |
| Audit | Data Steward, Super Admin, own actions for others | Search by actor, action, entity, date and correlation ID. Chain integrity status. | Read only. Export needs a reason. |
| Notification ops | Super Admin, Platform | Intents by state (queued, sent, failed, suppressed, dead), stale-audience events, push journal | Retry dead intents (audited) |
