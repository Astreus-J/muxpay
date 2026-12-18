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

New runtime dependencies need a one-line justification in the PR. The SDK has no runtime dependencies. Audit findings are triaged per [security architecture](docs/architecture/security-architecture.md).

## Security issues

Do not open public issues for vulnerabilities. See [SECURITY.md](SECURITY.md).

## License

By contributing you agree that your contributions are licensed under Apache-2.0.
