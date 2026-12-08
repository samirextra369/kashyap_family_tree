# ADR-0007 · Audience snapshot at publish, eligibility rechecked at send

Status: **Proposed**. Date: 2026-12-08

## Context

INV-FR-010 requires reproducible recipient resolution. EVT 02 requires rechecking current eligibility before sending and opening.

## Decision

At publish, store the resolved audience per revision in `audience_member`. At dispatch and on open, require membership in the current revision snapshot **and** current eligibility (active claim, account status, blocks, preferences).

## Consequences

Sends are reproducible and auditable, and revocation takes effect quickly. A relative who links after publish is not included automatically. The organizer can choose 'refresh audience', which creates a new revision.
