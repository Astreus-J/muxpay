# GitHub Setup

Status: **prepared locally; nothing has been created on GitHub.** The authenticated account, available organizations, and name conflicts were inspected on 2026-12-17; the owner has not chosen where the repository goes (Q-01).

## What was verified

| Check | Result |
|---|---|
| `gh` authentication | Logged in as a **user account** (the login differs from the local git identity), with scopes `repo`, `workflow`, `read:org`, `gist` |
| `project` scope | **Absent**: creating a Projects board requires `gh auth refresh -s project` by the owner |
| Organizations (admin role) | Several, including one used by a sibling project in the same working tree |
| Repository named `muxpay` under the user account | Does not exist |
| Repository named `muxpay` under the sibling project's organization | Does not exist |
| Public repositories named `muxpay` elsewhere | At least six (see ecosystem analysis, Q-02) |

## Decisions the owner must make before publishing

1. **Owner**: personal account or organization (Q-01). Local `git` identity and the GitHub login differ; commits will carry the local identity.
2. **Visibility**: public (as suggested) or private until the hackathon submission.
3. **Name**: keep `muxpay` or rename (Q-02).
4. **Branch model**: decided on 2026-12-18, gitflow (ADR-0014).

## Publish procedure (after approval)

```bash
# 1. create (owner and visibility confirmed by the owner)
gh repo create <OWNER>/muxpay --public --description "Developer-first payment identification, indexing, and reconciliation infrastructure for Stellar." --source . --remote origin --push
# 2. dry run, then apply labels, milestones and issues
python3 scripts/planning/github_planning.py apply --repo <OWNER>/muxpay --dry-run
python3 scripts/planning/github_planning.py apply --repo <OWNER>/muxpay --yes
```

The apply step is idempotent (issues matched by `[ID]` title prefix) and **reads back** labels, milestones and issue counts to verify. Verify the output; do not assume success.

## Labels

24 labels in `planning/labels.toml`: six `type:`, nine `area:` (the brief's seven plus `stellar` and `webhooks`, which fit no existing area), four `priority:` (P0 critical, P1 high, P2 medium, P3 low), two `status:`, plus `good first issue`, `hackathon-mvp`, `breaking-change`.

## Milestones

Nine, from `planning/milestones.toml`, with due dates inside the hackathon window (proposals, not commitments). They follow the brief's list with Webhooks folded into "API, Webhooks & SDK".

## Issues

101 issues, each with description, context, objective, scope checklist, acceptance criteria, technical considerations, dependencies (and downstream), priority, milestone, labels and Definition of Done. Dependencies are rendered as issue references after creation. GitHub's native "blocked by" relationship is **not** used automatically: its API was not verified in this environment, so references live in the issue body.

## Project board (needs the `project` scope)

Columns: Backlog, Ready, In progress, In review, Done. Fields: Priority, Milestone, Estimate, Track (A/B/C). Views: by milestone, by priority, blocked. Issue F-11 tracks this.

## Branch protection (applied to `main` and `develop`, see ADR-0014)

- Require pull request before merging; at least 1 approval when there are two or more contributors (a solo maintainer may rely on required checks).
- Require status checks (job names, as GitHub lists them): `docs-and-structure`, `secrets`, `lint`, `typecheck`, `test`, `docker`, `pr-title`. See [CI checks](#ci-checks).
- Require branches to be up to date; require conversation resolution.
- `develop`: squash merge with **Pull request title** as the default commit message (Settings → General → Pull Requests), linear history. `main`: merge commits from `release/*` and `hotfix/*`.
- Block force pushes and deletions; restrict who can push to `main`.
- Require signed commits only if all contributors can sign.

## CI checks

Every check runs the same command a developer runs locally, so a red check reproduces on a laptop.

| Check | Workflow | Runs on | Required | Local equivalent |
|---|---|---|---|---|
| `docs-and-structure` | `ci.yml` | every PR, push to `main`/`develop` | yes | `python3 -I scripts/planning/github_planning.py validate`, `python3 -I scripts/check_docs.py`, `python3 -I scripts/planning/github_planning.py index` |
| `secrets` | `ci.yml` | same, over every commit of every branch | yes | `gitleaks git . --redact` (see [secret scanning](../development/conventions.md#secret-scanning)) |
| `typecheck` | `ci.yml` | same | yes | `npm run typecheck` |
| `test` | `ci.yml` | same, with Postgres and Redis service containers | yes | `npm test`, then `npm run test:coverage` with `DATABASE_URL` and `REDIS_URL` set (`docker compose up -d postgres redis`) |
| `docker` | `ci.yml` | same | yes | `docker compose --profile app up -d --build` |
| `lint` | `ci.yml` | same | yes | `npm run lint`, `npm run format:check` |
| `audit` | `ci.yml` | same | **no**: findings are reported in the job summary, never a gate | `npm audit` |
| `vault (fmt, clippy, test, wasm)` | `contracts.yml` | PRs touching `contracts/**` | **no**: a path-filtered check never reports on other PRs, and a required check that never reports blocks the merge | `cargo fmt --check`, `cargo clippy -- -D warnings`, `cargo test` in `contracts/vault` |
| `pr-title` | `pr-title.yml` | PR opened, edited, reopened or updated | yes | `PR_TITLE="…" node packages/config/pr-title.mjs` (see [pull request titles](../development/conventions.md#pull-request-titles)) |
| `testnet` | `testnet.yml` | manual dispatch only | no | `npm run test:testnet`, in the GitHub environment `testnet` (secret `MUXPAY_TESTNET_PAYER_SECRET`, variables listed in [conventions](../development/conventions.md#testnet-tests)) |

Dependabot (`.github/dependabot.yml`, F-10) is configuration, not a workflow: its pull requests go through the same required checks, and `packages/config/test/dependabot.test.mjs` (run by `npm run test -w @muxpay/config`) checks the file's structure, because GitHub reports a bad file only in the Dependabot tab after the merge.

Workflows use `permissions: contents: read` and pin third-party actions to full commit SHAs, with the release tag in a comment.

## Branching

Gitflow (ADR-0014): `main` (tagged releases), `develop` (default), short-lived `feature/*`, `fix/*`, `docs/*`, `refactor/*`, `chore/*` off `develop`, plus `release/*` and `hotfix/*`.

## Conventional commits

`type(scope): summary` as in [conventions](../development/conventions.md). PR titles are validated by the `pr-title` check (F-09) because squash merges into `develop` use the title; rules in [pull request titles](../development/conventions.md#pull-request-titles). Commit messages are in English.

## Templates

Pull request template, bug report, feature request and task templates are in `.github/`.
