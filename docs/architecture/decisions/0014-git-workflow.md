# ADR-0014: Gitflow branching and SemVer releases

Status: Accepted (owner decision, 2026-12-18; replaces the earlier proposal of a trunk-based `main`-only flow) · Date: 2026-12-18

## Context
The first draft proposed `main` only, because the team is small and the window is short. The owner's standard across projects is gitflow with a `develop` branch, with English commit messages, and wants this project to follow it. Consistency across projects and contributors outweighs the extra promotion step.

## Decision

**Branches**

| Branch | Purpose | Created from | Merged into | Merge method |
|---|---|---|---|---|
| `main` | Released code only. Every commit on it is a release, tagged `vX.Y.Z`. | n/a | n/a | n/a |
| `develop` | Integration branch and the repository default. | `main` | n/a | n/a |
| `feature/<issue>-<slug>`, `fix/…`, `docs/…`, `refactor/…`, `chore/…` | One piece of work. | `develop` | `develop` | **Squash**, PR title is a Conventional Commit |
| `release/X.Y.Z` | Stabilization only: version bump, CHANGELOG, bug fixes. No new features. | `develop` | `main`, then back into `develop` | **Merge commit** (no fast-forward, no squash) |
| `hotfix/X.Y.Z` | Urgent fix to a released version. | `main` | `main`, then back into `develop` | **Merge commit** |

**Versioning**: [SemVer](https://semver.org/). `0.y.z` until the `/v1` API is declared stable; a breaking change bumps `y` while in `0.x`. Releases are annotated tags `vX.Y.Z` on `main`, with a CHANGELOG entry ([Keep a Changelog](https://keepachangelog.com/en/1.1.0/)). The SDK follows the same version (ADR-0009). The API URL major (`/v1`) is separate and changes only on incompatible API changes (ADR-0011).

**Commits**: English, [Conventional Commits](https://www.conventionalcommits.org/) (`type(scope): summary`), also for PR titles because squash merges use them.

**Protection** (applied on GitHub on 2026-12-18): both `main` and `develop` require a pull request and the `docs-and-structure` and `typecheck` checks, block force pushes and deletion, apply to admins, and restrict pushes to the project owner, so only the owner merges. `develop` requires linear history; `main` does not, because release and hotfix merges are merge commits.

**Release steps**
1. `git switch -c release/X.Y.Z develop`; bump versions, update CHANGELOG, fix only release blockers.
2. PR `release/X.Y.Z` → `main` (merge commit). The owner merges.
3. Tag `vX.Y.Z` (annotated) on the merge commit; publish the release notes.
4. PR `main` → `develop` to bring the release commit and any release fixes back.

## Alternatives considered
- **Trunk-based `main` only** (the earlier draft): fewer merges, but breaks the owner's cross-project convention and gives no place for stabilization.
- **Squash release branches into `main`**: loses the link between a release and the commits it contains; gitflow expects a merge commit.

## Consequences
+ Same flow as the owner's other projects; stabilization has a home; `main` is always a tagged release.
− A promotion step (`develop` → `release/*` → `main` → back-merge) for every release. With a 12-day window there is one planned release (`v0.1.0`, issue RL-02).
− Docs and CI must watch two long-lived branches.
