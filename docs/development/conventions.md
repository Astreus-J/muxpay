# Engineering Conventions

All code, comments, identifiers, commit messages, issues, PRs and documentation are in **English**.

## TypeScript

- `strict: true` plus `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride`, `verbatimModuleSyntax`.
- `any` is banned (`@typescript-eslint/no-explicit-any: error`); use `unknown` and narrow. Exceptions need a one-line justification comment.
- Explicit types on exported functions, classes and public interfaces; inference is fine inside bodies.
- Money and chain numbers: `bigint` in code, `string` on the wire, `NUMERIC(39,0)` in the database. **Never `number`** for amounts or `u64` ids.
- Naming: `camelCase` values, `PascalCase` types and classes, `SCREAMING_SNAKE_CASE` constants, `kebab-case` file names, one main export per file for classes.
- Errors: throw typed `MuxPayError` subclasses with a stable `code`; never throw strings; no empty `catch`.
- Logging: structured (pino), never `console.log` in application code.
- Dependencies: justify each new runtime dependency in the PR; the SDK has no runtime dependencies.
- Dependency injection through Nest providers; pure logic goes in `packages/*` without framework imports.

## Backend (NestJS)

Controllers: HTTP only. Services: use cases and transactions. Repositories: only where they hide real complexity (ledger, allocation, outbox). DTOs are Zod schemas from `packages/shared`. Every endpoint has OpenAPI metadata and tests. Versioned under `/v1`. Details: [backend architecture](../architecture/backend-architecture.md).

## Rust (contract)

`cargo fmt`, `cargo clippy -- -D warnings`, `#![no_std]`, no `unwrap` in contract code outside tests, explicit error enum, tests with `soroban-sdk` testutils.

## Testing strategy

| Level | Tooling | What it must prove |
|---|---|---|
| Unit | Vitest | Parser, `W…` round-trip, journal balancing, signature vectors, matcher rules |
| Integration | Vitest + Postgres/Redis containers | **Idempotency** (duplicate, overlap, crash, concurrency), allocation under concurrency, outbox, tenant isolation |
| Contract | `cargo test` | Auth on every privileged function, sweep destination fixed, init once |
| SDK | Vitest + mocked fetch; contract tests against local API | Retries, idempotency-key reuse, error mapping, signature verification |
| Testnet | Vitest tag `@testnet`, manual workflow | CAP-84 flow with real transactions (`apps/api/src/testnet/cap84-flow.testnet.test.ts`) |
| E2E | Scripted demo scenario | Whole stack from clean state |

**Coverage**: reported in CI, not used as a merge gate. What is required instead is that every invariant listed in the architecture docs (idempotency layers, ledger balance, tenant isolation, signature verification) has at least one test that fails when the invariant is broken. Reviewers check this on PRs touching those areas. The mapping from invariant to test is kept in the [invariant checklist](invariant-checklist.md).

### Running tests

Vitest runs once from the repository root (`vitest.config.mts`). Each app and package declares its project in its own `vitest.config.ts`; test tags and coverage are defined once, in `packages/config/src/vitest-preset.ts`. Run tests from the root: a package run on its own (`cd apps/api && npx vitest`) fails on any tagged test, because tags are defined at the root.

| Command | Runs |
|---|---|
| `npm test` | Unit tests: every untagged test. No network, no database |
| `npm run test:integration` | Tests tagged `integration`. They need `DATABASE_URL`; locally they are skipped without it, CI never skips them |
| `npm run test:testnet` | Tests tagged `testnet`, which send real transactions. Skipped in every other run, including a plain `npx vitest` |
| `npm run test:volume` | Tests tagged `volume`: the indexer volume measurement (QA-07), which takes minutes and needs `DATABASE_URL`. Skipped in every other run |
| `npm run test:contract` | The SDK against the real API on a test database (needs `DATABASE_URL`): every response the SDK returns is checked against `docs/api/openapi.json` and the schemas of `@muxpay/shared`, plus the OpenAPI snapshot tests. Its own CI job, `sdk-contract` (K-05) |
| `npm run test:coverage` | Unit and integration tests with a coverage report in `coverage/`, no thresholds |
| `npm test -- --project @muxpay/api` | One project only (the same works for the other scripts) |

Tag a suite or a test with the options argument: `describe("registry migration", { tags: ["integration"] }, () => { ... })`. Keep set-up that needs the database (`beforeAll`) inside the tagged suite, so a run that filters it out never connects. A tag that is not defined in the preset fails the run; `npx vitest --list-tags` lists them.

### Test harness

Integration tests share a few utilities. One server serves every test file: Postgres and Redis come from `docker compose up -d postgres redis` locally and from service containers in CI (same images and digests), and each file isolates itself instead of starting its own containers.

| Need | Utility | How it isolates |
|---|---|---|
| A migrated database | `createTestDatabase()` in `apps/api/src/database/test-database.ts` | A new database per test file, all migrations applied; `drop()` removes it |
| A clean database per test | `resetDatabase(db)` in the same file | `TRUNCATE ... RESTART IDENTITY` on every table, keeping the schema. Needs a role that may set `session_replication_role` (the superuser of compose and CI), because the ledger's append-only triggers also guard TRUNCATE |
| Redis | `createTestRedis()` in `apps/api/src/testing/test-redis.ts` | A random key prefix per file; `clear()` deletes only that prefix. Pass `prefix` to BullMQ |
| A Stellar RPC node | `FakeStellarRpc` in `apps/api/src/testing/fake-stellar-rpc.ts` | Serves `getHealth`, `getLatestLedger` and `getEvents` with the cursor, id, retention and error behaviour measured in VF-27 to VF-29; `fail()` scripts HTTP errors, JSON-RPC errors, garbage, hangs and dropped connections |

Locally, database and Redis tests skip without `DATABASE_URL` and `REDIS_URL`; in CI a missing variable fails the run instead. The whole integration suite takes under ten seconds on a laptop.

### Volume tests

`apps/api/src/indexer/indexer-volume.volume.test.ts` (QA-07) measures how much the in-process matcher can take: synthetic ledgers from `src/testing/synthetic-load.ts` (deterministic, real XDR, a mix of known customers, unknown mux ids, plain transfers and other wallets) go through the real `PostgresPageSink` and `PaymentMatcher` in pages of the size `INDEXER_PAGE_LIMIT` allows, and `src/testing/indexer-volume.ts` reports events per second, the time the queries took (as Prisma reports it), Node's CPU and the memory it held. Each scenario has a database of its own. `VOLUME_REPORT=<file> npm run test:volume` also writes the numbers as JSON. The report and what it means are in [indexer-volume](../research/indexer-volume.md); the numbers belong to the machine that produced them and are not a promise about another.

`indexer-volume.integration.test.ts` runs the same harness at a size that fits a normal run, in CI too, so that a harness that quietly drops events cannot go unnoticed: every event is stored, every payment booked with its two postings, its webhook event and its delivery, and the books of each vault equal the payments matched.

### Testnet tests

`apps/api/src/testnet/cap84-flow.testnet.test.ts` (QA-03) is the CAP-84 flow with nothing simulated but the database: it registers the demo asset and the vault through the API, makes a customer and a `W...` destination, starts the indexer at the ledger the public RPC is at, sends a real transfer to that `W...` from a funded payer, and waits for the API to show a `confirmed` payment attributed to that customer (with the transaction, the ledger, the sender, the amount, the customer's balance and the vault's split). Each run uses a new database, a new customer and an amount of its own (1 `MUXUSD` and a random number of stroops), and the indexer starts at the node's tip, so earlier runs cannot be mistaken for this one.

| Needs | Where it comes from |
|---|---|
| `DATABASE_URL` | A Postgres server it may create a database on (`docker compose up -d postgres`); the workflow starts one |
| `MUXPAY_TESTNET_ASSET_CODE`, `_ASSET_ISSUER`, `_ASSET_SAC_ID` | The variables of the GitHub environment `testnet`; locally `.env.demo` (written by `scripts/testnet-setup.sh`) |
| `MUXPAY_TESTNET_VAULT_ID`, `_VAULT_WASM_HASH` | The same environment; locally `.env.vault` (written by `scripts/deploy-vault.mjs`) |
| `MUXPAY_TESTNET_PAYER_SECRET` | A **secret** of the environment `testnet`: the key of an account that holds the asset and some XLM. Locally the Stellar CLI keystore (the identity of payer 1 in `.env.demo`, or `MUXPAY_TESTNET_PAYER_IDENTITY`) |
| `MUXPAY_TESTNET_RPC_URL` | Optional; the public testnet RPC by default |

The test fails, naming what is missing, when any of it is absent: a run that cannot send is not a pass. Locally: `DATABASE_URL=... npm run test:testnet -- apps/api/src/testnet`. In GitHub: Actions, `testnet`, Run workflow (it also runs the SDK's transfer test, which needs the same payer secret and some XLM). The secret and the variables are set by the repository owner in Settings, Environments, `testnet`; nothing in the repository holds a key.

## Secret scanning

CI runs [gitleaks](https://github.com/gitleaks/gitleaks) 8.30.1, checksum verified, over every commit of every branch (`secrets` job). The rules are the gitleaks defaults plus a Stellar secret seed rule, in `.gitleaks.toml`. Findings are redacted in the log.

- **A finding that is a real key:** rotate it first, then remove it. Deleting the commit does not take the value away from anyone who fetched it.
- **A false positive:** add the narrowest allow-list entry to `.gitleaks.toml` (one value, or one rule on one path) with a one-line reason. Never allow-list a whole file for every rule.
- **Before pushing:** `gitleaks git . --redact` scans the history; `gitleaks git --pre-commit --staged --redact .` scans what is staged.
- **Optional pre-commit hook.** Install gitleaks from its [releases](https://github.com/gitleaks/gitleaks/releases) (verify the checksum), then:

```bash
printf '#!/bin/sh\nexec gitleaks git --pre-commit --staged --redact --no-banner .\n' > .git/hooks/pre-commit
chmod +x .git/hooks/pre-commit
```

## Code quality tooling

ESLint (flat config in `packages/config/eslint.mjs`) with type-aware rules, Prettier (preset in `packages/config/prettier.config.mjs`), `.editorconfig`, `tsc --noEmit`, `npm audit` (reported), `cargo audit`, secret scan, markdown link check. All run in CI; PRs cannot merge red.

- `npm run lint` (fix with `npm run lint:fix`): type-aware `@typescript-eslint/no-explicit-any: error`, `import-x/no-extraneous-dependencies`, no `console` in application code (CLI commands excepted).
- `npm run format:check` (fix with `npm run format`): Prettier with 160-column lines and trailing commas. Markdown prose, generated files, snapshots and ESLint fixtures are excluded in `.prettierignore`.

## Git

- Conventional Commits: `feat`, `fix`, `docs`, `refactor`, `test`, `chore`, `ci`, `perf`, `build`; optional scope naming the area (`api`, `indexer`, `sdk`, `shared`, `stellar`, `contract`, `db`, `config`, `ops`, …). Breaking change: `!` or `BREAKING CHANGE:` footer.
- Gitflow (ADR-0014): `main` holds tagged releases, `develop` is the integration and default branch.
- Work branches: `feature/<issue>-<slug>`, `fix/…`, `docs/…`, `refactor/…`, `chore/…` off `develop`; `release/X.Y.Z` off `develop`; `hotfix/X.Y.Z` off `main`.
- Commit messages and PR titles are in English.
- PRs into `develop`: small, linked to an issue (`Closes #n`), squash-merged with a conventional title. `release/*` and `hotfix/*` PRs into `main` are merge commits, then merged back into `develop`.
- Versions: SemVer, annotated tags `vX.Y.Z` on `main`, CHANGELOG updated in the release branch.

## Pull request titles

Work branches are squash-merged, so the PR title becomes the commit message on `develop`. The `pr-title` check (`.github/workflows/pr-title.yml`) runs `packages/config/pr-title.mjs` when a PR is opened, edited or updated, and fails on any of these:

- **Shape:** `type(scope)!: description`; scope and `!` are optional.
- **Type:** one of the Conventional Commits types above, lowercase.
- **Scope:** lowercase letters, digits and single hyphens, like `(api)` or `(shared-ui)`; one scope per title.
- **Spacing:** exactly one space after the colon; no leading or trailing whitespace.
- **Description:** not empty and not ending with a period.
- **Length:** at most 100 characters, commitlint's default. Every title merged before the check fits.

Check a title locally with `PR_TITLE="feat(api): add customers" node packages/config/pr-title.mjs`. A failing check is fixed by editing the title; the check reruns on its own. To revert, title the PR with the type of the change it undoes (GitHub's `Revert "…"` title fails).

## Definition of Ready (issue)

Objective clear; acceptance criteria verifiable; scope and out-of-scope stated; dependencies done or noted; no blocking open question.

## Definition of Done (issue)

Implemented; tests that fail without the change; lint, typecheck, CI green; docs updated (and ADR if a decision changed); acceptance criteria checked; no secrets; PR reviewed (or self-review checklist when single-builder); issue closed with evidence link.

## Adding dependencies
Edit the workspace `package.json` and run `npm install` at the root. `npm install -w <workspace> <pkg>@<version>` fails with ERESOLVE while the Nest peer ranges are stale (VF-40). Keep the root `overrides` (VF-33). The root `typescript` alias points at `@typescript/typescript6` (the JS compiler API `typescript-eslint` supports) while `@typescript/native` aliases TypeScript 7 and provides the `tsc` binary; keep both aliases and the `typescript: "$typescript"` override until `typescript-eslint` supports TypeScript 7.

## ESM and imports (decided by spike R-05)
`apps/api` and the library packages are ES modules (`"type": "module"`, `nodenext`). Relative imports end in `.js` (`import { x } from "./x.js"`). Constructor dependencies use an explicit `@Inject(token)`; injection by class type is unverified under Vitest (VF-38), and a class used that way must be imported as a value, not with `import type`.

## Workspace libraries (`packages/*`)
An app imports a library by its package name (`import { RpcClient } from "@muxpay/stellar"`). Each library compiles with `tsc` to `dist/` (`npm run build -w @muxpay/stellar`) and its `package.json` points `exports`, `main` and `types` there, so the same import works in Node, in `tsc` and in the Docker image. Rules:
- `npm run build` builds the libraries first (the `workspaces` order in the root `package.json` is `packages/*` then `apps/*`), `npm run build:packages` builds only them, and `typecheck` and `lint` run it first because the apps' types come from `dist/*.d.ts`.
- Tests of an app resolve the libraries to their TypeScript source (alias in the app's `vitest.config.ts`), so a library edit is visible without a rebuild. A new library imported by an app needs an entry there.
- A new library gets `build` and `tsconfig.build.json` (copy `packages/stellar`) and a line in `build:packages` and in the Dockerfile `COPY --from=build` list.
- Order matters when a library imports another one: list the dependency first in `build:packages` and keep it before the dependent in the glob order of `workspaces` (alphabetical inside `packages/*`), or move to TypeScript project references (`tsc -b`).