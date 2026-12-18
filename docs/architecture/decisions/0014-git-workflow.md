# ADR-0014: Trunk-based Git workflow (`main` only)

Status: Proposed · Date: 2026-12-17

## Context
The brief suggests `main` and `develop` plus `feature/*`, `fix/*`, `docs/*`, `refactor/*`, and asks us to evaluate whether `develop` is necessary. The team is one to two builders; the window is 12 days; there is no release train. (Note: the owner's other projects use a `develop` branch; that is a convention there, not a requirement here.)

## Decision
`main` is the only long-lived branch, protected, always releasable. Work happens on short-lived branches `feature/*`, `fix/*`, `docs/*`, `refactor/*`, `chore/*` merged by pull request with squash merge and a conventional-commit title. Tags `v*` mark releases.

## Alternatives considered
- **Gitflow with `develop`**: adds a second integration branch and promotion step that earns nothing without parallel release lines or QA gates.
- **Direct commits to `main`**: fastest, but no CI gate or review trail.

## Consequences
+ Fewer merges, one deploy source.
− If a stabilization phase is needed later, add a `release/*` branch; reversible. If the owner prefers `develop`, change this ADR before the repository is published.
