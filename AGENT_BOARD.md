# Agent board

Supervisor: **Claude Code (Opus)**. It assigns stories, reviews every branch, runs the real tests, and merges into `feat/application-completion`. Builders: **agy**, **opencode**, **Claude Sonnet** (spawned by the supervisor).
Rules for everyone: `AGENTS.md`. Story specs: `docs/redesign/16-R0-Backlog.md`. Acceptance criteria: `docs/redesign/14-Acceptance-Criteria.md`.

## Lanes (one agent per module area at a time, so branches never conflict)

| Lane | Owner | Modules it may change |
|---|---|---|
| Platform, chat, notifications, genealogy core | Supervisor | `platform/`, `common/`, `chat/`, `notifications/`, `genealogy/`, `claims/`, CI, lint and TypeScript config |
| Calendar and events | **agy** | `modules/calendar/`, `packages/localization` (dates), calendar migrations |
| Identity and community | **opencode** | `modules/auth/` (except `membership.policy.ts`), `modules/community/`, `media/` for Reels |
| Profile and onboarding | **Claude Sonnet** | `modules/profile/`, onboarding, `packages/contracts` profile DTOs |

Anything outside your lane (`app.module.ts`, `package.json`, `pnpm-lock.yaml`, another lane's module, shared contracts) must be called out in the hand-off.

## Queue

| Story | Lane / owner | Status | Notes |
|---|---|---|---|
| E0-1, E0-2, E0-3 | Supervisor | Merged | |
| P0 seed + HTTP, E1-4, E2-1, E4-4 | opencode | Merged | Reviewed. E4-4 got a 409 fix for proxy answers to app users |
| E0-4 strict TS, `any` ratchet, boundary ratchet | Supervisor | Done (this commit) | Jest-based because ESLint is not set up; `auth/index.ts` is the public surface |
| E0-4b restore ESLint (flat config, typescript-eslint) | Supervisor | Queued | `pnpm lint` currently cannot run anywhere |
| E0-5 chat push, E0-6 push batching | Supervisor | Queued | Chat lane is blocked for others until merged |
| E4-1 RSVP roster | agy | **In progress** | Builds on E4-4 `rsvpProxies` |
| E4-6 unlinked organizer, late claimers | agy | After E4-1 | |
| E2-6 device-local start time | agy | After E4-6 | |
| E2-5 BS-only dates before 2000 | agy | After E2-6 | Never invent an AD date |
| E1-3 access invites | Sonnet (reassigned) | Queued: next free slot | opencode's free model hit its usage cap before writing code. Build from `../E1-3-plan.md` + the 5 approved fixes. Migration 077 |
| E0-3b Reels transcoding in the worker | opencode | Ready (low priority) | Respect `runsBackgroundJobs()`. opencode runs on free models only: no security-sensitive stories |
| E1-1 age floor 16 | Sonnet | Merged (`dfb8d8d`) | Switch default off (D-07 open); migration 076 |
| E1-2 minor defaults 16–17 | Sonnet | Ready (starts when a RAM slot frees) | Behind the same switch |
| E4-2 event card, E4-3 event group | TBD | After E0-5 | Chat lane |
| E3-1, E3-6, E3-7 matching / revert / visibility | Supervisor | Queued | Core trust model |

## Capacity
At most **two builder agents run at once** (5.6 GB laptop). The supervisor queues the rest.

## Hand-off and review flow
1. The builder works in its own worktree and branch (`agent/<story>-<slug>`), then **commits on that branch** once its tests pass. It never merges or pushes.
2. It writes the hand-off summary (format in `AGENTS.md`) at the end of `opencode_output.md`, `agy_output.md` or `sonnet_output.md` in its worktree root. These files are not committed.
3. The supervisor reviews the diff, runs the unit and hosted integration tests, fixes or returns the work, merges, and updates this board.
