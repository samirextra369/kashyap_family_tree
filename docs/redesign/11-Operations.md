# 11 · Operations, observability and incident response

## 1. Environments

| Env | Data | Origins | Budget |
|---|---|---|---|
| local | Seeded fictional data | localhost | 0 |
| staging | Fictional only, with a separate pilot cohort | `api.staging.*`, `admin.staging.*` (HTTPS) | ≤ USD 20/month |
| production | Real data, only after RG-03 | `api.*`, `admin.*` | Approved at GA |

### Staging footprint within USD 20/month (indicative)

| Item | Choice | ≈ USD/month |
|---|---|---|
| VM 4 vCPU / 8 GB (api, worker, clamd, Redis, Caddy). Sized for G-21: clamd needs about 1.2 GB, and about twice that while reloading signatures. | Hetzner CX32 or a similar provider | 8–10 |
| Postgres | Neon or Supabase free tier, or Postgres on the VM with a nightly dump to object storage | 0–5 |
| Object storage | Cloudflare R2 (free egress, 10 GB free) | 0–2 |
| Email | Brevo free tier (300/day) | 0 |
| Push | FCM and APNs | 0 |
| Errors | Sentry developer plan | 0 |
| Redis | Redis 7 container on the same VM, `maxmemory 128mb`, no persistence. Required for the OTP throttle (G-20). | 0 |
| Metrics, logs, traces | Grafana Cloud free tier through Grafana Alloy (G-23) | 0 |
| LiveKit | Off until R2, then the Cloud free tier | 0 |

## 2. Deploy

- CI builds an OCI image tagged with the SHA. The image runs as both `api` and `worker` (selected by an env flag).
- Migrations run as a separate one-off job **before** the new API version starts. Migrations must be backward-compatible with the previous API version (expand and contract).
- Production uses a blue-green API deploy with health gates on `/health/ready` (DB, storage, scanner, queue lag), and rolls back automatically when the 5xx rate exceeds 2% for 5 minutes.
- Mobile releases go to the internal track first, then closed testing, then a staged rollout (10% → 50% → 100%). The server can force upgrades through `minAppVersion`.

## 3. Observability

| Signal | Alert |
|---|---|
| API 5xx rate | > 2% for 5 min |
| p95 latency for reads and writes | > 500 / 800 ms for 15 min |
| `intent_due_lag_seconds` p95 | > 120 s (reminders at risk) |
| `dispatch_total{result="dead"}` | > 0 for event_reminder |
| Event-day reminder run | Any 08:00 NPT batch with reminders still pending at 08:15 |
| Scanner unavailable | 2 min |
| Backup job | Missing or failed |
| Audit hash-chain verification | Any mismatch (security incident) |
| Budget | Spending at 80% of the monthly ceiling |
| `event_audience_stale_seconds` (I-11) | Any event stale for more than 15 min (reminders for it are being held) |
| Link-sample queue (G-13) | Any item past its review deadline |
| Redis (OTP throttle) | `/health/ready` reports Redis down for 1 min (sign-in at risk) |
| Calendar horizon | Less than 2 years of `official` BS years remain ahead of today |
| `NODE_ENV` | Any staging or production process reporting `NODE_ENV=test` (test-only auth routes would open). Deploy fails. |

Dashboards: **Ceremony health** (published, queued, sent, suppressed, dead, receipt rate), **API**, **Realtime** (WS connections, fan-out lag) and **Media pipeline**.

## 4. Backup and restore

- Production: managed PITR with an RPO of ≤ 15 min, nightly logical dumps kept for 35 days, and object-storage versioning on `private/`.
- Restore drill quarterly, plus before GA:
  1. Restore into an isolated environment.
  2. Run the invariant checks (edge acyclicity, active claim uniqueness, audit chain, intent and occurrence consistency, media references).
  3. Measure RTO against the 4 h target.
  4. Record the results in the ledger.

## 5. Runbooks (first checks)

| Symptom | First checks |
|---|---|
| Reels missing | `GET /capabilities` for the user, then the tab state shown (capability off, signed-out, empty, error), then `media_object` state for the Reel |
| Calendar days wrong | Client-reported `calendarDatasetVersion` against the server's active version. Grid fixture test on the exact build. Check whether any AD value is shown as primary. |
| Photo save fails | Find the `media_object` by correlation ID: did it stop at pending_upload, scanning or rejected? Was the profile committed? Check the scanner's health. |
| OTP missing | Throttle state, provider response ID, sender verification. Never log the code. |
| Duplicate or missing reminder | `notification_intent` by occurrence_key: status, suppress_reason, attempts, provider_message_id, receipt |
| Stale RSVP count | `rsvp` against `rsvp_history`, then the debounce job |
| Device can't reach API | Build variant's API origin, DNS, TLS, `/health/ready` |
| A reminder was held or late after a link correction | `event.audience_stale_since` for the event, the `audience.reresolve` job in the outbox, then the system revision (02 §4.8) |
| A relative still sees private fields after a revert | `graph_state.version` against the kinship-cache row's `graph_version` for that pair (I-12), then the serializer path |
| "Not invited" for someone who should be | Their `access_invite` row: status, expiry, the destination hash of the normalized address. Pilot only: `AUTH_EMAIL_PILOT_ALLOWLIST`. |

## 6. Incident response

- **Severity levels.** SEV1: privacy exposure, wrong ritual or calendar data sent, or sign-in outage. SEV2: reminders delayed by more than 30 min, or chat down. SEV3: a degraded feature.
- **For a privacy exposure:**
  1. Contain it by turning off the capability or the endpoint.
  2. Preserve evidence through audit and logs.
  3. Determine the scope with audit queries.
  4. Revoke affected sessions and signed URLs.
  5. Notify the privacy owner within 24 h.
  6. Run a postmortem with the root cause and a regression test.
- **Wrong calendar or ritual data sent:** roll back the rule set to the previous active version, then send a governed correction notice (EC-0095).

## 7. Production cost model (A-12, indicative, to approve before the closed beta)

For the re-baselined GA commitment (01 §7: 10,000 accounts, 1,000 concurrent sockets), after the E0 capacity fixes (13 §8.2). Prices are list prices to re-check at approval. USD per month.

| Item | Choice | ≈ USD/month |
|---|---|---|
| API and worker | 2 VMs, 4 vCPU / 8 GB, behind a load balancer (Hetzner CX32 class + LB) | 20–25 |
| Postgres | Managed with PITR (Neon Launch, Supabase Pro, or similar) | 20–30 |
| Redis | Container on each API VM, or a small managed instance | 0–10 |
| Object storage | Cloudflare R2, about 50 GB with versioning on `private/` | 1–3 |
| Email | Brevo or a similar free or low tier | 0–10 |
| SMS OTP (GA, D-01) | See §8. About 5,000–10,000 OTP messages per month at 10k accounts (refresh tokens last 30 days) | 30–100 |
| Push | FCM and APNs | 0 |
| Errors and observability | Sentry team (low tier), Grafana Cloud free | 0–26 |
| Backups | Off-site dump storage | 1–2 |
| LiveKit (R2 only) | Cloud free tier, then usage-based | 0 until R2 |
| **Recurring total** | | **≈ 70–205** |
| One-off and annual | Apple Developer USD 99 per year, Google Play USD 25 once, domain about USD 15 per year, third-party pentest before GA (quote needed) | — |

The owner approves this before the closed beta (doc 18 §7). Budget alerts fire at 80% of the approved ceiling.

## 8. SMS provider for GA (A-13)

Phone OTP becomes primary at GA if D-01 decides so. Most members' numbers are Nepali (+977 NTC and Ncell), with some international.

| Option | Coverage | Notes |
|---|---|---|
| A Nepal aggregator (for example Sparrow SMS or Aakash SMS) | NTC and Ncell, local sender ID | Usually the cheapest per message within Nepal. Sender-ID registration is needed. Confirm the API, delivery reports and pricing by quote. |
| A global provider (for example Twilio Verify, Vonage or MessageBird) | Nepal plus the countries where relatives live | Higher per-message price to Nepal. One provider covers relatives abroad. Verify-style APIs handle the code lifecycle. |
| **Recommended:** route by country through the existing `OtpChannel` abstraction (ADR-0009) | Nepal through the local aggregator, everything else through a global provider | Better cost and deliverability. Both are behind one interface with per-provider throttles. |

**Requirements for any provider:**

- Delivery receipts by webhook.
- No message content kept beyond the provider's legal minimum.
- A data-processing agreement (listed in doc 19 §4).
- A per-destination rate limit on our side (EC-0011…0018).
- A test mode that never sends real SMS in staging.

**Telecom rules to confirm with the provider:** sender-ID registration with the Nepal Telecommunications Authority, template pre-approval if required, and the allowed sending hours for transactional messages.
