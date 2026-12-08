# ADR-0003 · Genealogy graph in Postgres, not a graph database

Status: **Proposed**. Date: 2026-12-08

## Context

The target is 1M Persons. Typical queries are ancestors and descendants to depth 12, shortest path between two Persons, and audience sets. The graph needs transactional consistency with claims and audit.

## Decision

Use an adjacency table `edge` with recursive CTEs for traversal, a `kinship_cache` for viewer-relative labels keyed by `graph_version`, and in-transaction cycle and parent-count checks.

## Consequences

There is one datastore, and ACID holds across graph and governance writes. Path queries must stay depth-limited. If p95 targets fail at scale, add a closure table for ancestry before considering a graph DB.
