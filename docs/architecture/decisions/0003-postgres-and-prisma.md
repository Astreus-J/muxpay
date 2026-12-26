# ADR-0003: PostgreSQL with Prisma (raw SQL for constraints)

Status: Proposed · Date: 2026-12-17

## Context
The ledger needs strong constraints: uniqueness for idempotency, check constraints, deferred balance constraint, append-only triggers. Money needs `NUMERIC(39,0)`. Prisma client is at 7.10.1; Prisma 8.0 is still a release candidate (VF-20); Prisma 7 requires Node `^22.18 || ^24.11 || >=26`.

## Decision
PostgreSQL 17 as the only system of record. Prisma 7 for schema, migrations and typed queries. Hand-written SQL migrations for partial unique indexes, `NULLS NOT DISTINCT`, trigger-based immutability, the deferred `SUM(amount)=0` constraint, and later RLS. Use `bigint`/`Decimal` mapping carefully; money crosses the API as strings.

## Alternatives considered
- **Drizzle**: closer to SQL, good migrations; smaller Nest ecosystem; fine fallback.
- **Kysely**: excellent for ledger-style SQL, no schema tooling.
- **TypeORM**: weaker typing; historical migration pain.
- **Raw `pg` only**: maximal control, most boilerplate.

## Consequences
+ Productive typing and migrations; raw SQL escape hatch where correctness matters.
− Prisma cannot express some constraints; they live outside the schema file and need tests.
− Prisma 8 RC: stay on 7.x until 8 is stable.
− If R-05 spike fails, switch to Drizzle or Kysely for the ledger module only.

## Amendment 2026-12-18 (spike R-05)
Prisma 7.10.1 works: `prisma-client` generator with `output`, `prisma.config.ts`, `@prisma/adapter-pg`, raw-SQL triggers appended to a migration and applied with `migrate deploy`, and an enforced append-only table (VF-36). Unique violations arrive as `P2002` and need mapping in the error filter. Tested on PostgreSQL 17 only. Drizzle/Kysely fallback not needed.