# Architecture Decision Records

Format: Context, Decision, Alternatives considered, Consequences, Status. Status values: **Proposed** (awaiting owner approval), **Accepted**, **Superseded**. Date of all initial ADRs: 2026-12-17. Facts cited as `VF-xx`, `A-xx`, `H-xx` refer to [technical-validation](../../research/technical-validation.md).

| ADR | Title | Status |
|---|---|---|
| [0001](0001-typescript-backend.md) | TypeScript as the primary backend language | Proposed |
| [0002](0002-nestjs.md) | NestJS as the backend framework | Proposed |
| [0003](0003-postgres-and-prisma.md) | PostgreSQL with Prisma (raw SQL for constraints) | Proposed |
| [0004](0004-redis-and-queues.md) | Postgres outbox as truth, BullMQ for delivery | Proposed |
| [0005](0005-validation-zod.md) | Zod as the single validation strategy | Proposed |
| [0006](0006-smart-contract-responsibilities.md) | Minimal vault contract; no per-customer on-chain state | Proposed |
| [0007](0007-event-indexing-strategy.md) | RPC `getEvents` polling with atomic checkpointing | Proposed |
| [0008](0008-payment-identification-model.md) | Payment identification: vault per tenant, sequential ids, derived `W…` | Proposed |
| [0009](0009-sdk-architecture.md) | SDK architecture | Proposed |
| [0010](0010-monorepo.md) | Monorepo with npm workspaces | Proposed |
| [0011](0011-api-versioning.md) | URI versioning, additive within a version | Proposed |
| [0012](0012-webhook-delivery.md) | Webhook delivery, signing and retry strategy | Proposed |
| [0013](0013-non-custodial-signing.md) | Non-custodial signing model | Proposed |
| [0014](0014-git-workflow.md) | Gitflow branching and SemVer releases | Accepted |
| [0015](0015-subledger-model.md) | Append-only balanced journal subledger | Proposed |
| [0016](0016-row-level-security.md) | Row-level security as a second layer of tenant isolation | Proposed |

The brief's repository sketch lists both `docs/decisions/` and `docs/architecture/decisions/`; we keep **one** location: this directory.
