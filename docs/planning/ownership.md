# Issue ownership and merge rule

Source of truth: [`planning/assignments.toml`](../../planning/assignments.toml). Applied to GitHub by `scripts/planning/assign_issues.py` (idempotent, read-back verified). To change an owner, edit the file and re-run the script; it only adds assignees, so remove the old one on GitHub by hand.

## Rules

1. Every issue has the project owner as **co-assignee**, whoever does the work.
2. Only the project owner merges pull requests.
3. Owners are chosen from public GitHub activity only (repositories, languages, descriptions). That is a coarse signal, not a skills assessment; the owner can and should override it.

## Split

| Person | Issues | P0 ideal days | Focus | Why this fit |
|---|---|---|---|---|
| `Santozz-x` (owner) | 39 own, plus co-assignee on all 101 | 15.0 | Chain spikes, Soroban vault, `packages/stellar`, indexer core, demo and resilience, security review, release | Critical path (`F-02 → C-06 → R-01 → S-03 → I-01 → I-02 → I-03 → I-05 → DM-01 → DM-03 → DM-04 → RL-01`), the riskiest unknowns, and the final say |
| `MariaPereiraTI` | 26 | 10.5 | Tenancy schema and API (`B-02..B-08`), subledger and reconciliation (`P-*`), matcher (`I-03`, `I-04`, `I-09`), outbox and delivery worker (`W-03`, `W-05`), Docker, integration harness | Public work includes a Go API for a proof-carrying wallet ledger (recent activity, large codebase, Docker and shell scripts) plus TypeScript; closest match to a ledger and data-layer role |
| `wallace-mht` | 36 | 6.25 | SDK (`K-*`), webhook contract and signing (`W-01`, `W-02`, `W-04`), tooling and CI (`F-03..F-11`), demo receiver, dashboard (`D-*`), OpenAPI, docs checks | Public work is TypeScript and Node: a backend with a chat connector and a web widget, plus small web apps and hackathon experience; closest match to the SDK and the web surface. Tasks are well-scoped with clear acceptance criteria and have the owner as reviewer |

Load check: the P0 days above are ideal days for a builder with no assistance factor; they exceed what three people can finish before 2026-12-29 without the cut ladder in [execution-plan.md](execution-plan.md). Gate G1 rescales this with measured velocity.

Known coupling to watch: `QA-01` (Wallace) tests code that Santozz-x and Maria write; `W-04` signing vectors (Wallace) feed `W-05` delivery (Maria); `B-03` (Maria) gates every authenticated endpoint the SDK (Wallace) calls. Agree on the interface in the issue before coding.

## Merge rule

Written rule: only `@Santozz-x` merges (see [CONTRIBUTING.md](../../CONTRIBUTING.md), PR template, `CODEOWNERS`).

**Technical enforcement is not active.** On 2026-12-18 the repository is private under an organization on the free plan, and GitHub answers `403 Upgrade to GitHub Pro or make this repository public` for both branch protection and rulesets. Two collaborators have `write` access, which allows merging a PR. Until one of the options below is chosen, this rule rests on agreement, not on GitHub.

Options to enforce it:

| Option | Effect | Cost |
|---|---|---|
| Make the repository public | Free rulesets: required review from code owners, no direct push, only the owner may merge | Exposes the plan and research; decide with the hackathon in mind |
| Upgrade the organization plan | Same rulesets while staying private | Money |
| Lower Maria and Wallace to `triage` | They can be assigned and comment but cannot push or merge; they work from forks | Forking private repos may be disabled in the org; slower flow |
