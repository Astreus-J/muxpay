# MuxPay Documentation

Status labels: **Planned** (designed, not built), **Validated** (confirmed by experiment), **Implemented**. What is built, and how it was checked, is in the status table of the [README](../README.md); each document carries its own status line, and research facts are marked verified or assumed inside each document.

## Start here

1. [Vision](product/vision.md) and [problem statement](product/problem-statement.md)
2. [MVP scope](product/mvp-scope.md) and [roadmap](product/roadmap.md)
3. [Technical validation](research/technical-validation.md): what is verified and what still needs experiments
4. [Architecture overview](architecture/overview.md)
5. [Execution plan](planning/execution-plan.md) and [open questions](planning/open-questions.md)

## Index

| Area | Documents |
|---|---|
| Research | [ecosystem-analysis](research/ecosystem-analysis.md), [technical-validation](research/technical-validation.md), [indexer-volume](research/indexer-volume.md), [classic-deposits](research/classic-deposits.md) |
| Product | [vision](product/vision.md), [problem-statement](product/problem-statement.md), [product-requirements](product/product-requirements.md), [user-personas](product/user-personas.md), [user-journeys](product/user-journeys.md), [use-cases](product/use-cases.md), [mvp-scope](product/mvp-scope.md), [roadmap](product/roadmap.md), [competitive-positioning](product/competitive-positioning.md) |
| Architecture | [overview](architecture/overview.md), [system-design](architecture/system-design.md), [backend](architecture/backend-architecture.md), [smart-contract](architecture/smart-contract-architecture.md), [indexer](architecture/indexer-architecture.md), [database](architecture/database-design.md), [sdk](architecture/sdk-architecture.md), [security](architecture/security-architecture.md), [integration](architecture/integration-architecture.md), [deployment](architecture/deployment-architecture.md), [payment-requests](architecture/payment-requests.md), [ADRs](architecture/decisions/README.md) |
| Security | [threat-model](security/threat-model.md), [key-management](security/key-management.md), [api-security](security/api-security.md), [webhook-security](security/webhook-security.md), [audit 2026-12-18](security/audit-2026-12-18.md) |
| Operations | [deployment](operations/deployment.md), [monitoring](operations/monitoring.md), [backup-and-recovery](operations/backup-and-recovery.md), [incident-response](operations/incident-response.md) |
| API | [api draft](api/README.md), [SDK documentation](sdk/README.md) ([quickstart](sdk/quickstart.md), [configuration](sdk/configuration.md), [API reference](sdk/api-reference.md), [errors](sdk/errors.md), [webhooks](sdk/webhooks.md), [sender helper](sdk/stellar.md), [recipes](sdk/recipes.md), [examples](sdk/examples.md), [troubleshooting](sdk/troubleshooting.md), [contributing](sdk/contributing.md)) |
| Demo | [demo plan](demo/demo-plan.md) |
| Development | [conventions](development/conventions.md), [invariant checklist](development/invariant-checklist.md), [planning workflow](development/planning-workflow.md), [documentation review](development/review-qa-08.md) |
| Planning | [execution plan](planning/execution-plan.md), [issue index](planning/issue-index.md), [GitHub setup](planning/github-setup.md), [open questions](planning/open-questions.md), [ownership and merge rule](planning/ownership.md) |

## Identifier legend

`VF-` verified fact · `A-` assumption · `H-` hypothesis · `E-` experiment · `TR-` technical risk · `T-` threat · `FR-/NFR-` requirements · `Q-` open question · issue prefixes: `R` research, `F` foundation, `C` contract, `S` stellar library, `B` backend, `I` indexer, `P` payment engine, `W` webhooks, `K` SDK, `D` dashboard, `DM` demo, `QA` quality, `RL` release.

## Conventions

English only. Markdown. Facts cite a source or an experiment. No secrets, ever. Run `scripts/check-docs.sh` before committing.
