## Summary
<!-- What changes and why. Link the issue. -->
Closes #

## Type
- [ ] feat  - [ ] fix  - [ ] docs  - [ ] refactor  - [ ] test  - [ ] chore / ci

## Checklist
- [ ] PR title follows Conventional Commits
- [ ] Tests added or updated; they fail without this change (required for indexer, ledger, auth, webhooks)
- [ ] Lint, typecheck and CI are green
- [ ] Docs updated; ADR updated if a decision changed
- [ ] No secrets, keys, tokens or real customer data (code, fixtures, logs, screenshots)
- [ ] Money and ids use `bigint` / strings, never `number`
- [ ] Breaking API change? If yes: labeled `breaking-change` and versioning plan noted

## Evidence
<!-- Test output, transaction hashes (testnet), screenshots without secrets. -->

## Risks and rollout
<!-- Anything reviewers should check twice. -->

## Branch and merge

- [ ] Targets `develop` (only `release/*` and `hotfix/*` target `main`).
- [ ] Title is a Conventional Commit in English.

- [ ] I am not merging this myself. Only the project owner merges.
