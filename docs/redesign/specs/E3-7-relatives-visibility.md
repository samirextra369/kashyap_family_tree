# Spec E3-7 · "Relatives" visibility on the live graph (PRF-04, I-12)

Owner: Claude Sonnet (builder). Supervisor: Claude Code (Opus); this is a privacy-critical story, so review is line by line.
Refs: PRF-04 (01), 07 §3 (levels) and the field table, AC-PRF-04-1…4 (14), I-12 (02). Migration **086** is reserved, if one is needed.

## Facts from the code (9 Dec 2026)
- Code levels are `PRIVATE`, `IMMEDIATE_FAMILY`, `VERIFIED_COMMUNITY` and `PUBLIC` (`PrivacyVisibility` / `VisibilityScope` in `packages/contracts`). The docs' `only_me`, `immediate_family`, `relatives` and `members` map onto them, plus the new **`RELATIVES`**.
- `genealogy/privacy/privacy-engine.service.ts` decides per field: `isImmediateFamily`, admins and redaction. It is used by profile, search, the tree and other read paths. Find every caller.
- There is **no kinship cache**: distance is not computed anywhere today. I-12 ("never trust a stale cache row") is therefore met by computing on the live graph. **Do not add a cache in this story.**
- Minor locks (E1-2, `profile/minor-policy.ts`) rank scopes with `SCOPE_RANK`. `RELATIVES` must slot in between `IMMEDIATE_FAMILY` and `VERIFIED_COMMUNITY` there too, or a minor could widen a field to it.

## Design
1. **Add the level `RELATIVES`** to the contracts enums and to every validation list of allowed values, with the order `PRIVATE < IMMEDIATE_FAMILY < RELATIVES < VERIFIED_COMMUNITY < PUBLIC`.
   - Existing stored values and defaults are **unchanged**. Changing the 07 §3 defaults is a product decision and is not part of this story.
   - If a DB `CHECK` constraint lists the allowed values, extend it in migration 086, with a `.down.sql` that maps `RELATIVES` back to `IMMEDIATE_FAMILY` before restoring the old check.
2. **Kinship distance on the live graph:**
   - Use one recursive CTE over **verified** `parent_links` and spouse links (whatever "verified" means in the existing audience resolution in `calendar-audience.service.ts`; reuse the same edge predicate) in both directions, over non-archived Persons.
   - It starts from the viewer's linked Person, with depth ≤ `relatives_max_distance`, cycle-safe and with a node cap.
   - For a single target, compute viewer→target. For lists (search, tree, audience preview), compute **one** single-source walk per request and reuse it for every row.
   - An unlinked viewer, or a viewer with no verified Person, is at distance ∞.
   - Put it behind a small injectable `KinshipReadPort` with a `distance(viewer, target)` / `distancesFrom(viewer)` shape, so a cache can be added later with the I-12 version check. Today it always reads live.
3. **Rule:** a `RELATIVES` field is visible to self, to admins under the existing admin rules, to immediate family, and to anyone with distance ≤ max. A field that is not visible is **omitted**: the key is absent, not `null` or `"hidden"` (AC-PRF-04-1). Check how existing redaction represents this; if it uses `undefined`, make sure serialisation drops the key.
4. **Config `visibility.relatives_max_distance`:** default 4, range 1–12.
   - Stored in the existing application-settings mechanism, so changes create an audited revision (`application_setting_revisions` exists; find its service).
   - Only Super Admin may change it.
   - It is read per request, so a change takes effect on the next request (AC-PRF-04-2). Do not cache it for longer than one request.
5. **One code path:**
   - Profile, search results, the tree endpoint and the audience preview must all call the same privacy-engine function for every field (AC-PRF-04-4).
   - If any of them filter fields separately today, route them through the engine.
   - **Do not loosen** any existing rule while doing this.

## Tests (each must fail on the old code)
- **AC-PRF-04-1:** Gita's occupation is set to `RELATIVES`.
  - Anil, at distance 4, sees it.
  - Bikash, at distance 7, gets the key absent: assert with `not.toHaveProperty`.
- **AC-PRF-04-2:** change the setting from 4 to 3 as Super Admin. On the next request Anil no longer sees the field, and an audit or revision row exists. A non-admin gets 403.
- **AC-PRF-04-3:** delete the Ram→Anil edge. The next request in the same second omits the field. There is no cache, so this proves live reads.
- **AC-PRF-04-4:** a table-driven test over 4 levels × 5 viewers (self, immediate family, relative at distance ≤ max, member beyond max, unlinked) × 4 endpoints (profile, search, tree, audience preview), with identical expectations.
- **Minor lock:** a minor cannot set a field to `RELATIVES` where the E1-2 cap is `IMMEDIATE_FAMILY` or `PRIVATE`.
- **Performance guard:** one list request runs one walk. Spy on, or count, the queries.
- Re-run `genealogy-m3`, `genealogy-http`, `matching`, `minor-defaults` and `calendar-audience` integration suites, **one at a time**.
