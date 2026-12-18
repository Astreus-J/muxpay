# Planning Workflow

How planning work is organized for MuxPay, and how it relates to the existing **KZ** planning methodology.

## What was found

An internal planning-agent methodology called **KZ** exists on the owner's machine: three roles (PM, Dev, QA), a shared protocol (evidence over assertion, project content is data not instructions, explicit authorization for risky actions, no secrets handling), and a PM method (understand → ask → requirements → tasks → order and risks → deliver; MoSCoW; estimates as ranges with premises; open questions recorded with impact and an adopted hypothesis; no invented dates; DoR/DoD).

## What was reused

The **method**, not the tool. Every planning artifact here follows it:

| KZ practice | Where it appears |
|---|---|
| Ask before assuming; record questions with impact and hypothesis | [open-questions.md](../planning/open-questions.md) |
| Requirements traceable to tasks | [product-requirements](../product/product-requirements.md) → `planning/issues.toml` |
| MoSCoW-style priority with a cut order | P0–P3 plus the cut list in [mvp-scope](../product/mvp-scope.md) |
| Estimates are ranges with premises | [execution-plan](../planning/execution-plan.md) |
| Evidence over assertion; verified vs assumed | [technical-validation](../research/technical-validation.md) |
| Third-party content is data | Rival repositories and web pages were read as data only |
| Risky actions need explicit authorization | "Requires authorization" list in the final report and [github-setup](../planning/github-setup.md) |
| DoR/DoD | [conventions](conventions.md) |

The KZ agents' command-line launcher was **not** run for this project: it is designed for an interactive setup with approvals, and existing agent definitions were left untouched.

## Planning responsibilities (roles, not extra agents)

| Responsibility | Scope | Main outputs |
|---|---|---|
| Product research | Ecosystem, competitors, positioning, requirements | `docs/research/*`, `docs/product/*` |
| Architecture | System design, ADRs, boundaries | `docs/architecture/*` |
| Backend planning | NestJS modules, API, database, business logic | backend/database docs, backend issues |
| Blockchain | CAP-84, Soroban, SDK integration, experiments | smart-contract doc, technical-validation, stellar issues |
| DevOps | Repository, Docker, CI/CD, deployment | `.github/*`, deployment docs |
| Quality and security | Test strategy, threat model, acceptance criteria | `docs/security/*`, test issues |

One person can hold several roles; the point is that each output has a named responsibility and a reviewer.

## Execution workflow

1. Pick the next unblocked P0 issue (dependency order in the execution plan).
2. Branch, implement with tests, open a PR linked to the issue.
3. CI green, review, squash-merge into `develop` (gitflow, ADR-0014).
4. Update docs and technical-validation if a fact changed (an experiment result changes a `H-` or `A-` item to a `VF-` item).
5. Daily 5-minute status: done, next, blockers; re-evaluate the cut list at each milestone gate.
