# ADR-0010 · Server-driven capabilities instead of compile-time feature flags

Status: **Proposed**. Date: 2026-12-08

## Context

The 'Reels absent' reports trace to disagreement between `ENABLE_COMMUNITY_REELS` (a dart-define) and `COMMUNITY_REELS_ENABLED` (a server flag) across offline and connected APK variants.

## Decision

`GET /capabilities` returns per-user features, `minAppVersion` and the dataset version. The client caches it with an ETag and refreshes it on resume. A compile-time define can only remove a feature from a build. Tabs stay visible and show an explanatory state when a feature is off.

## Consequences

One source of truth, so QA can toggle features without rebuilding. Offline builds use a fixture capabilities file that is labelled as such.
