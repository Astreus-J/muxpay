# Product Requirements

Priority scale: **P0** essential for the MVP, **P1** important for the MVP, **P2** post-MVP, **P3** future. Status of every requirement: *Not started*.

## Functional requirements

| ID | Requirement | Pri | Notes |
|---|---|---|---|
| FR-01 | A tenant (company) exists and authenticates to the API with an API key. MVP creates tenants by seed script or admin endpoint; no public sign-up. | P0 | Keys are hashed at rest, shown once. |
| FR-02 | Create, read, update, list customers. A customer has an optional `externalId` supplied by the tenant. | P0 | `externalId` unique per tenant. |
| FR-03 | Register a **vault**: a deployed MuxPay vault contract (`C…`) on a network, owned by the tenant. MuxPay verifies the contract's code hash on-chain. | P0 | MuxPay never deploys with tenant keys. |
| FR-04 | Register an **asset**: a SAC contract id plus code and issuer. Non-SAC tokens are rejected. | P0 | TR-05. |
| FR-05 | Generate a **deposit destination** for a customer on a vault: an unused 64-bit id and the derived `W…` address. Idempotent per customer when requested. | P0 | Offline derivation. |
| FR-06 | **Ingest** SAC `transfer` and `mint` events for registered assets from Stellar RPC, resumable and replayable. | P0 | |
| FR-07 | **Identify** a payment: event destination `to` equals a registered vault and `to_muxed_id` equals an allocated destination id, giving a customer. | P0 | |
| FR-08 | Record payments that cannot be attributed (unknown id, plain transfer to the vault) as **unattributed**, never discard them. | P0 | |
| FR-09 | Payment status model: `confirmed`, `unattributed`, `reversed`. | P0 | See ADR-0015. |
| FR-10 | Per-customer **subledger**: append-only entries; balance and payment history per customer and asset. | P0 | Attribution ledger, not a bank balance. |
| FR-11 | Versioned REST API `/v1` with OpenAPI 3 document. | P0 | |
| FR-12 | TypeScript SDK: customers, destinations, payments, webhook signature verification. | P0 | |
| FR-13 | **Webhooks**: endpoint registration, HMAC-signed deliveries, retries with backoff, delivery log. | P0 | At-least-once. |
| FR-14 | **Idempotency**: no duplicate payment or ledger entry for the same event, under replay and concurrency; `Idempotency-Key` on mutating API calls. | P0 | |
| FR-15 | **Reconciliation**: compare vault on-chain balance with the sum of attributed payments minus recorded sweeps; report differences. | P1 | |
| FR-16 | Read-only **dashboard**: live payment feed, customers, payment detail. | P1 | See [mvp-scope.md](mvp-scope.md). |
| FR-17 | **Audit log** of security-relevant API actions. | P1 | |
| FR-18 | Payment requests (expected amount, status paid/partial/overpaid). Spec: [payment-requests](../architecture/payment-requests.md). | P2 | |
| FR-19 | Record vault **outflows and clawbacks** as vault movements surfaced in reconciliation (P1). Reverse a payment on manual correction via compensating entries (P2). A clawback is an issuer action on the vault balance and is not attributable to one customer. | P1 movements / P2 manual | I-09, P-05 |
| FR-20 | Classic `M…` and memo deposits through the same pipeline. | P3 | H-04. |
| FR-21 | Sweep or withdrawal helpers returning **unsigned** transactions for the tenant to sign. | P2 | Non-custodial. |
| FR-22 | Postgres row-level security for tenant isolation. | P2 | Application-level isolation is P0. |

## Non-functional requirements

| ID | Requirement | Pri |
|---|---|---|
| NFR-01 | **Security**: API keys hashed; webhook signing; tenant isolation on every query; no private keys in MuxPay; secrets only from environment. See [security-architecture](../architecture/security-architecture.md). | P0 |
| NFR-02 | **Reliability**: process restart or RPC outage never loses or duplicates a payment within the RPC retention window. | P0 |
| NFR-03 | **Observability**: structured JSON logs; indexer lag exposed as a number; health and readiness endpoints. | P1 |
| NFR-04 | **Latency target**: a payment is visible via API within 15 s of ledger close at p95 on testnet. This is a target to measure, not a measured result. | P1 |
| NFR-05 | **Developer experience**: runnable quickstart under 15 minutes; typed errors; OpenAPI published. | P0 |
| NFR-06 | **Portability**: `docker compose up` starts Postgres, Redis, API and indexer. | P0 |
| NFR-07 | **Testability**: indexer and ledger covered by replay and concurrency tests; a testnet integration test for the CAP-84 flow. | P0 |
| NFR-08 | **Documentation**: every public endpoint documented; ADRs for significant decisions. | P1 |

## Constraints

- Deadline 2026-12-29 20:00 UTC (stated by the owner, see A-05).
- Network for the demo: Stellar testnet (Protocol 30).
- Language: TypeScript for backend and SDK; Rust for the contract.
- All code, comments, commits and docs in English.

## Traceability

Each issue in `planning/issues.toml` lists the requirement IDs it satisfies. See [execution plan](../planning/execution-plan.md).
