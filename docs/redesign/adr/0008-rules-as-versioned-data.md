# ADR-0008 · Kinship terms, Jutho, Shraddha and observances as versioned, approved data

Status: **Proposed**. Date: 2026-12-08

## Context

These are culturally sensitive and vary by tradition, and the frozen spec requires approval and effective dates.

## Decision

The `rule_set`, `rule` and `rule_fixture` tables follow the lifecycle candidate → approved → active → superseded. Activation needs every fixture to pass and a named approver. The engines are pure functions of (verified path, inputs, active rule set). A missing rule or input produces a neutral or pending output.

## Consequences

Cultural changes ship without an app release, and guidance stays gated behind sign-off. Every computed output records the rule-set version that produced it.
