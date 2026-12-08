# ADR-0011 · Quarantine → scan → promote media pipeline with signed reads

Status: **Proposed**. Date: 2026-12-08

## Context

Photos fail to save today. Uploads must be scanned, and private media must not leak.

## Decision

The client gets a presigned PUT to `quarantine/`. On complete, the worker verifies size and checksum, scans with ClamAV, sniffs magic bytes, builds image derivatives and copies to `private/`. The state is then `available`. Reads go through API authorization and a 302 to a signed URL with a 5 min TTL. The owning entity commits a reference only after `available`, and the old object is kept for 30 days.

## Consequences

Each stage has its own visible state, which makes failures diagnosable. Reel uploads are capped at 20 MiB with client-side compression, and server transcoding is deferred until it is affordable.
