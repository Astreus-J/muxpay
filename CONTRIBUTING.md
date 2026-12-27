# Contributing to MuxPay

Thanks for helping. The project is in its planning phase: contributions today are mostly documentation, research and experiments (see issues labeled `type: research`).

## Ground rules

- **English only** for code, comments, identifiers, commits, issues, PRs and docs.
- **No secrets, ever.** No keys, seeds, tokens or real customer data in commits, issues, logs or screenshots. Use placeholders. Testnet keys are generated locally and stay in untracked files.
- Be honest about status: do not describe something as working until it has a test or an experiment behind it.
- Facts in docs cite a source or an experiment ([technical-validation](docs/research/technical-validation.md)).

## Workflow

1. Pick an issue (start with the dependency-free ones in [docs/planning/issue-index.md](docs/planning/issue-index.md)). Comment to claim it.
2. Branch from `develop` (the default branch): `feature/<issue>-<slug>`, `fix/…`, `docs/…`, `refactor/…`, `chore/…`. Releases and hotfixes follow gitflow, see [ADR-0014](docs/architecture/decisions/0014-git-workflow.md).
3. Commit in **English** with [Conventional Commits](https://www.conventionalcommits.org/): `feat(indexer): persist raw events idempotently`.
4. Open a pull request **into `develop`** linking the issue (`Closes #n`). Keep it small. The PR title follows the same convention (squash merge uses it). Only `release/*` and `hotfix/*` branches target `main`.
5. **Only the project owner (`@Santozz-x`) merges.** Everyone else opens the pull request, gets it green, and asks for review; nobody merges their own or anyone else's PR, even where the GitHub UI allows it. Every issue lists the project owner as co-assignee, so the owner reviews each one. Ownership of issues is in [docs/planning/ownership.md](docs/planning/ownership.md).
6. CI must be green. For changes to money paths (indexer, ledger, webhooks, auth), include a test that fails without your change.
7. Update docs and, if a decision changed, the ADR.

Details: [engineering conventions](docs/development/conventions.md) and [ADR-0014](docs/architecture/decisions/0014-git-workflow.md).

## Local checks (current)

```bash
python3 scripts/check_docs.py          # docs, links, issue ids, secret patterns
python3 scripts/planning/github_planning.py validate
```

```bash
npm run typecheck                      # every workspace
npm test                               # unit tests
npm run test:integration               # needs DATABASE_URL (a Postgres server)
gitleaks git . --redact                # secret scan, as the CI secrets job runs it
```

Test tags, coverage and the other test commands: [engineering conventions](docs/development/conventions.md#running-tests). Lint arrives with F-04.

## Dependency policy

New runtime dependencies need a one-line justification in the PR. The SDK has no runtime dependencies.

### Updates

[Dependabot](.github/dependabot.yml) opens pull requests every Monday for npm (the root lockfile covers every workspace), Cargo (`contracts/vault`), the Dockerfile, `docker-compose.yml` and GitHub Actions. Minor and patch updates of an ecosystem arrive as one grouped pull request; each major update is its own. A release younger than 3 days (7 for a major) is not proposed, so a freshly compromised package has time to be pulled first. Titles are Conventional Commits (`build(deps): ...`, `ci(deps): ...`), so the pull request title check applies to them too.

A Dependabot pull request is reviewed like any other: the required checks must pass, and the owner merges it. For a major update, read the changelog and say in the pull request what changed for us. Packages that pin an exact version on purpose (see [conventions](docs/development/conventions.md#adding-dependencies)) keep the pin: the update pull request is the place to decide, not to bypass it.

### Vulnerabilities

A finding is any advisory reported by `npm audit` (the `audit` job summary, reported and not a gate), by `cargo audit`, or by a GitHub security alert. Severity is the advisory's own rating. The response time counts from the day the finding is first seen, and ends with a merged fix, a mitigation, or a recorded exception.

| Severity | Respond within | Meaning |
|---|---|---|
| Critical | 2 days | Fix or mitigate first, before other work. Rotate anything the flaw could have exposed. |
| High | 7 days | Fix in the next working session. |
| Moderate | 30 days | Fix with the next grouped update, or sooner if it is cheap. |
| Low | Next weekly batch | Dependabot's Monday pull request is enough. |

A finding in a dependency that never reaches a deployed image (tests, lint, build tools) counts one level lower. Two cases never count lower: anything that runs in CI with a secret, and the Prisma CLI, which ships in the `migrate` image.

When no fixed version exists, or the fix is a breaking change that cannot land in time, open an issue labelled `type: security` with the advisory id, why it is or is not reachable from our code, the mitigation (an `overrides` pin, as done for `effect` in the 2026-12-18 audit, or removing the dependency), and a date to look again, at most 30 days away. The owner accepts the exception in that issue. An exception without a date is not an exception, it is a forgotten finding.

GitHub security alerts and Dependabot security updates are on (since 2026-12-18): an advisory against a dependency we use opens its own pull request, outside the Monday schedule and without the cooldown. The response times above start when that pull request or alert appears. Not covered yet, so a human has to look: `cargo audit` does not run in CI (the vault has few dependencies; run it by hand before a release).

## Security issues

Do not open public issues for vulnerabilities. See [SECURITY.md](SECURITY.md).

## License

By contributing you agree that your contributions are licensed under Apache-2.0.
