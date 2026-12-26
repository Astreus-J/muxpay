# Roadmap

Only the hackathon window has dates (given by the owner). Later phases are ordered by dependency and have **exit criteria, not dates**.

## Phase 0: Planning (2026-12-17) — in progress

Exit: research, product, architecture and security docs written; issues prepared; owner approves the plan and decides repository ownership.

## Phase 1: Hackathon MVP (2026-12-18 → 2026-12-29)

| Window | Milestone | Exit criterion |
|---|---|---|
| 12-18 → 12-20 | M1 Discovery & Technical Validation | E-01, E-03 and the R-05 stack spike answered and written into technical-validation.md (Gate G0 on 12-19) |
| 12-18 → 12-20 | M2 Project Foundation | Monorepo builds, CI green, `docker compose up` starts Postgres and Redis |
| 12-19 → 12-21 | M3 Stellar Integration & Vault Contract | Vault deployed on testnet; script sends a `W…` transfer and parses the event |
| 12-20 → 12-23 | M4 Payment Indexer | Restart, replay and crash tests pass; unattributed capture works |
| 12-23 → 12-24 | M5 Payment Processing & Subledger | Status model and reconciliation; dashboard go/no-go (Gate G2) |
| 12-22 → 12-26 | M6 API, Webhooks & SDK | Quickstart works from the SDK; signed webhooks with retries |
| 12-26 → 12-27 | M7 Demo & Dashboard | Scripted demo runs from a clean state; evidence captured |
| 12-27 → 12-28 | M8 Security, Testing & Documentation | Threat-model mitigations checked; docs check passes; freeze 12-28 12:00 UTC |
| 12-28 → 12-29 | M9 Hackathon Release | Submission package ready; submit before 12-29 12:00 UTC (deadline 20:00 UTC) |

Detailed schedule: [execution plan](../planning/execution-plan.md).

## Phase 2: Hardening (after the hackathon)

Exit: mainnet-safe fundamentals.
- Postgres row-level security; audit log complete.
- Own RPC node or provider contract with retention longer than expected outages.
- Galexie or data-lake backfill; gap detection with automatic repair.
- External security review of vault contract and API.
- Reconciliation as a scheduled job with alerting.

## Phase 3: Product breadth

Exit: first external tenant in production.
- Payment requests with expected amounts (paid / partial / overpaid / expired); spec in [payment-requests](../architecture/payment-requests.md).
- `M…` and memo deposits via the same pipeline (CAP-67 events).
- Unsigned sweep and withdrawal builders.
- Multi-asset, multi-network tenants; dashboard with login and roles.

## Phase 4: Ecosystem

Exit: others build on MuxPay.
- Sender helpers and wallet integration guides for `W…`.
- Additional SDKs (Go, Python) generated from OpenAPI.
- Hosted offering and usage metering, if the market validates it.

## Decision points

- Name: decide before any public launch beyond the hackathon (open question Q-02).
- Hosted vs self-hosted: decide after the first two design partners.
