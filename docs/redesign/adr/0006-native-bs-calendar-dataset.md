# ADR-0006 · Native BS calendar from one versioned dataset

Status: **Proposed**. Date: 2026-12-08

## Context

No closed-form BS formula exists. The decision is to use no paid calendar feed. The reported bug shows client and server disagreeing on dates.

## Decision

`packages/calendar-data` holds versioned JSON for month lengths, observances and optional Tithi, plus signed fixtures. Code generators emit Dart and TS. The server records the active version as a `rule_set`. Clients bundle it and can download newer signed approved versions. Out-of-range dates return an error and are never extrapolated.

## Consequences

The calendar works offline, gives identical results on both platforms and is auditable. Someone must maintain the dataset every year (decision D-04).
