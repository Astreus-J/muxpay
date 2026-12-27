# ADR-0007: RPC `getEvents` polling with atomic checkpointing

Status: Proposed · Date: 2026-12-17 · Amended 2026-12-18 with measurements (R-03)

## Context
Events are available from Stellar RPC with cursor pagination and unique ids (VF-15, VF-16); retention is about 7 days by default; Horizon is going away (VF-17); filter limits are 5 × 5.

## Decision
A single-writer polling loop per network over `getEvents`, filtering by SAC contract ids and `transfer`/`mint` topics, matching vaults in process, persisting raw events and effects and the cursor in **one** transaction, with gap detection against `getHealth` and explicit operator action to cross a gap. Details: [indexer-architecture](../indexer-architecture.md).

## Alternatives considered
- **Horizon streaming/effects** (`contract_credited` has `contract_muxed_id`, VF-18): lower-level convenience, but Horizon deprecation makes it a dead end.
- **Galexie/data lake as the primary source**: complete history, but heavy to run for a 12-day MVP; kept as backfill option (I-10).
- **Third-party indexers** (Mercury, Goldsky, Alchemy): faster, but add vendor dependency and cost; keep as swappable event sources behind an interface.
- **Per-vault topic filters**: blocked by the filter limits at multi-tenant scale.

## Consequences
+ Simple, restart-safe, testable offline with recorded fixtures.
− Cannot recover beyond retention without extra infrastructure; detected, not hidden.
− In-process matching wastes bandwidth if an asset has high unrelated volume (H-02).

## Measured constraints (amendment, R-03)
Verified against the public testnet and mainnet RPCs (VF-24 to VF-31):
- The loop resumes with the RPC cursor alone; a cursor cannot be combined with `startLedger`/`endLedger`, and `endLedger` is exclusive. An empty page still returns an advanced cursor (at most about 10,000 ledgers per call), so the indexer stores it and keeps iterating until it reaches the tip.
- A stale `startLedger` or cursor fails with `-32600 startLedger must be within the ledger range`; that error is the gap signal. A provider may answer a long scan with `-32001`; the indexer then shrinks its span.
- Finality needs no `pending` state (docs, VF-24).
- Not every `transfer`-topic event is a SAC transfer: events are validated by registered contract id, topic count and value shape before parsing.
- Volume is not a problem for in-process matching at the scale measured (USDC on mainnet is about 15,000 events per hour).
