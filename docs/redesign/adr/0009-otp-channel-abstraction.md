# ADR-0009 · OTP channel abstraction

Status: **Proposed**. Date: 2026-12-08

## Context

The frozen baseline specifies mobile OTP. The pilot uses invite-only email OTP. Many elders have only a phone number.

## Decision

An `OtpChannel` interface has `EmailOtpChannel` (Brevo) and `SmsOtpChannel` (a provider chosen at GA) implementations. An account can have an email, a phone or both. Pilot eligibility is an allowlist checked before sending.

## Consequences

Switching channel is configuration, not code. GA needs decision D-01 and an SMS cost line in the budget.
