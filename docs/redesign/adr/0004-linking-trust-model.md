# ADR-0004 · Three linking paths with explicit trust levels

Status: **Proposed**. Date: 2026-12-08

## Context

The frozen BAC-003 says members cannot modify trusted genealogy. The newer FAM 01 and CH-02 require automatic linking after mutual parent–child acceptance. Verifier capacity is limited.

## Decision

Three paths: (1) exact-Person **invitation**, pre-authorized by an issuer, links automatically. (2) **Mutual consent**, limited to a parent–child edge between two verified adult accounts with no competing claim, conflict, cycle or parent-count violation. It commits with `trust=mutual_consent` and enters a post-hoc review sample (100% during the pilot, 20% at GA), and a verifier can revert it. (3) Everything else goes through **verifier review**. Every edge records its trust value and source request.

## Consequences

Users get a fast, user-driven path for the most common case, and governance keeps auditability and the ability to revert. This needs a change-control record that amends BAC-003 (decision D-02).

## Amendment 1 (2026-12-08, readiness review G-01 and G-02)

- **The parent side must already be linked.** Mutual consent extends the verified tree from an anchored Person. It never joins two unanchored accounts.
- **Newcomer child.** When the child side is a verified account with no Person, the commit creates the child's Person (`created_via='self_claim'`), the claim (`via='mutual_consent'`) and the edge in one transaction. It first runs a duplicate check against the parent's existing unclaimed children, and a strong candidate sends the request to review instead.
- **Revert consequences.** Reverting archives the edge. In the newcomer case it also revokes the claim and archives the created Person. The archive marks affected published events `audience_stale` in the same transaction, so no alert reaches someone the revert removed. See [02 §4.3 and §4.8](../02-Domain-Model.md).
