# ADR-0002 · Account, Profile and Person are separate entities

Status: **Proposed**. Date: 2026-12-08

## Context

Many Persons never have an account (ancestors, children, the deceased). Accounts must work before any family link exists (instant profile). This is required by PROF-FR-001.

## Decision

`account` covers login. `profile` holds self-reported data. `person` is the canonical genealogy node. `claim` is the only link between Account and Person, with at most one active claim on each side.

## Consequences

Instant onboarding works without verifier approval. Deleting an account does not destroy genealogy. Self-reported data never overwrites trusted facts on its own, because promoting it goes through a change request.
