# ADR-0001: TypeScript as the primary backend language

Status: Proposed · Date: 2026-12-17

## Context
The product is an API, an indexer, a webhook worker and a client SDK. The official Stellar SDK for JavaScript supports `W…` addresses since 17.3.0 (VF-11, VF-12) and is the reference for transaction building. The owner chose TypeScript. The SDK must share types with the API.

## Decision
TypeScript (strict) on Node.js 24 for backend, SDK and dashboard. Rust only for the Soroban contract.

## Alternatives considered
- **Go** (Go SDK parses `W…` from 0.8.0): strong for indexers, but splits types between server and TS SDK, and the owner's other project (OrbitPay) already uses Go, so a second Go service adds no new risk but loses type sharing here.
- **Rust everywhere**: best contract/server code sharing, slowest to iterate within 12 days.
- **Python**: fast for scripts, weak fit for shared SDK types.

## Consequences
+ One language for server, SDK, dashboard; shared Zod types.
+ Official SDK is first-class.
− `bigint` handling discipline needed for `i128` and `u64`.
− Node runtime performance is adequate for the MVP; indexer throughput is unmeasured (H-02).

## Amendment 2026-12-24 (QA-07)
- Indexer throughput is now measured: [indexer-volume](../../research/indexer-volume.md). On one laptop the matcher books 46 to 101 payments per second, far above the 4.2 events a second of the mainnet USDC SAC (VF-31). The decision stands; the report names what limits it (payments are booked one at a time, 7 queries each) and the page limit that keeps a page inside the sink's 60-second transaction.
