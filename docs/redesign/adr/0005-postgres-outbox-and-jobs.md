# ADR-0005 · Transactional outbox and job queue in Postgres

Status: **Proposed**. Date: 2026-12-08

## Context

Reminders must never be lost or duplicated, and must not depend on a second datastore. The staging budget is USD 20/month.

## Decision

Notification intents, outbox events and generic jobs are Postgres tables. Workers claim rows with `FOR UPDATE SKIP LOCKED`. Uniqueness on (occurrence_key, recipient, kind, channel) provides idempotency. Redis is optional and used only for ephemeral data.

## Consequences

Exactly-once intent creation comes from the transaction, and at-most-once send comes from the status transition plus the unique key. Throughput is fine for this domain, which needs thousands of sends per minute, not millions. Queue tables are vacuumed, and sent rows are partitioned or archived after 90 days.
