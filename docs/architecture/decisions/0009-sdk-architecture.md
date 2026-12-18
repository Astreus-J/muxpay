# ADR-0009: SDK architecture

Status: Proposed · Date: 2026-12-17

## Context
Tenants integrate through a TypeScript SDK. It must be small, typed, safe on retries, and need no codegen to ship in 12 days.

## Decision
`@muxpay/sdk`: hand-written resource clients over `fetch`, types from `packages/shared` (Zod), typed error hierarchy, retries with idempotency-key reuse, async-iterator pagination, webhook `verify` helper, optional `@muxpay/sdk/stellar` sender helper (peer dependency on `@stellar/stellar-sdk` ≥ 17.3.0, never signs). Dual ESM/CJS. Details: [sdk-architecture](../sdk-architecture.md).

## Alternatives considered
- **Generated client from OpenAPI** (openapi-typescript, Kiota): fine later for other languages; weaker ergonomics and extra build step now.
- **Axios-based**: unnecessary dependency on Node ≥ 22.
- **SDK includes wallet/signing**: violates the non-custodial stance.

## Consequences
+ Zero runtime dependencies, exact types, tiny surface.
− Manual upkeep as the API grows; mitigated by contract tests against the real API (K-05) and later OpenAPI-driven checks.
