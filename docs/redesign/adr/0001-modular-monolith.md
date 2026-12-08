# ADR-0001 · Modular monolith with separate api and worker processes

Status: **Proposed**. Date: 2026-12-08

## Context

The team is small. The domain contexts share one graph and need transactional consistency. The original stack is already NestJS.

## Decision

Use one NestJS codebase with modules that match the bounded contexts. Modules communicate through port interfaces, and ESLint enforces the boundaries. The same image runs as `api` (HTTP and WebSocket) or as `worker` (jobs).

## Consequences

Deployment and transactions stay simple, and the cost is low. A module can be extracted later along its port if load requires it. The risk is that module boundaries erode, which the lint rule and code review must prevent.
