# ADR-0010: Monorepo with npm workspaces

Status: Proposed · Date: 2026-12-17

## Context
API, SDK, shared types, stellar library, dashboard and contract evolve together; the owner prefers a monorepo. `pnpm` and `bun` are not installed on the development machine; `npm` 11 and `yarn` 1.22 are. The sibling project OrbitPay uses npm workspaces.

## Decision
One repository. npm workspaces for `apps/*` and `packages/*`. The Rust contract lives in `contracts/vault` with its own Cargo workspace. No Turborepo or Nx initially; add Turborepo if build/test times justify it. Package names under the `@muxpay` scope (unpublished).

## Alternatives considered
- **Multiple repositories**: independent versioning, but cross-repo type sharing and atomic changes cost more than they give at this size.
- **pnpm workspaces**: stricter dependency isolation and faster installs; requires installing pnpm. Reasonable upgrade later.
- **Turborepo from day one**: caching helps when builds are slow; premature.

## Consequences
+ Atomic cross-package changes; one CI; no new tool install.
− Hoisting can hide missing dependencies; mitigated by lint rule `import/no-extraneous-dependencies`.
