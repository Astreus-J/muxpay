# Documentation review (QA-08)

Status: **Done for the MVP** (2026-12-25, `develop` after K-06). Scope: every Markdown file of the repository, the status table of the README, the links, and the runnable commands the docs give. Method: read each status line, compare it with the code and with measurements taken that day, run the checker, follow the links, and fix what disagreed. Nothing here was taken from memory of an earlier run unless it says so.

## What the check script does now

`python3 scripts/check_docs.py` (CI job `docs-and-structure`) already checked required files, ADR sections, relative links, issue ids and secret patterns. This review added **heading anchors**: a link such as `file.md#some-heading` fails when the file has no such heading (GitHub's slug rules, repeated headings numbered, code fences ignored; tested in `scripts/planning/test_check_docs.py`). It found one broken anchor (`database-design.md` pointed at a renamed heading of `indexer-architecture.md`), now fixed.

External links were not added to CI (a network check makes a flaky gate). They were checked once by hand on 2026-12-25 with a plain HTTP request: 28 distinct public URLs in the Markdown files, 26 answer 200; one answers 403 (a news site that refuses automated clients) and one answers 405 (the testnet RPC endpoint, which only takes `POST`). Neither is a dead link.

## What disagreed with the code, and what changed

| Where | It said | It is | Fixed |
|---|---|---|---|
| `README.md`, status table | 28 operations, 26 under `/v1` | 30 operations, 28 under `/v1` (counted in `docs/api/openapi.json`) | yes |
| `README.md`, stack table and structure | the SDK and the dashboard were partial or a scaffold | the SDK is done for the MVP; the dashboard has the overview, payments and customer pages | yes |
| `docs/README.md` | "At this commit, everything is Planned" | the MVP slice is built | yes |
| `docs/architecture/overview.md` | design, nothing implemented | design, with the MVP slice built | yes |
| `docs/architecture/security-architecture.md` | no controls implemented | the MVP controls are implemented and were reviewed (QA-09); what is not built is listed | yes |
| `docs/architecture/backend-architecture.md` | compatibility "is spike R-05" | R-05 is done | yes |
| `docs/demo/demo-plan.md` | plan that depends on experiments E-01 to E-03 | the scenario runs on testnet; the experiments passed; the evidence package (DM-04) is not captured | yes |
| `docs/planning/execution-plan.md` | proposal awaiting owner approval | the plan the work has followed since 2026-12-18 | yes |
| `docs/architecture/database-design.md` | an anchor into the indexer document | the heading had been renamed | yes |

## Left as it is, because it is the owner's to decide

- **`docs/product/vision.md`** says "draft for approval". Whether it is approved is the owner's call.
- **The 15 ADRs marked Proposed** (only ADR-0014 is Accepted). Most describe what was built. Accepting them is a decision, not a documentation fix; the list is `docs/architecture/decisions/`.
- **Open questions** R-06 (official rules link, A-05) and R-07 (name) stay open in [open-questions](../planning/open-questions.md).

## README status table, row by row

| Row | Checked how, on 2026-12-25 | Result |
|---|---|---|
| Research and CAP-84 validation | Section 10 of technical-validation read against the experiment records; R-04 added the sender facts | agrees; E-04 has no wallet run, as the row says |
| Vault contract | `cargo test` in `contracts/vault`: 28 passed, 0 failed, 1 ignored (the Wasm budget test, which needs the built Wasm) | agrees with "28 tests pass (1 ignored)" |
| `W…` destination generation | `POST /v1/destinations` is in the OpenAPI document; the SDK contract test (K-05) creates a destination and reads back a `W…` address | agrees |
| Event indexer | Tests for the retention gap, replay and recovery exist in the indexer, and for RPC failover in the RPC client; the RL-03 rehearsal ran restart and replay on testnet | agrees |
| Payment identification and subledger | Matcher, journals, reversal, assignment, adjustments and reconciliation each have tests (`apps/api/src/ledger`, `payments`, `corrections`, `reconciliation`); the demo run attributed three payments | agrees |
| REST API and OpenAPI | Operations counted in the document: 30, 28 under `/v1` at the time of the review (34 and 32 once D-05 added the postings read and D-06 the key routes) | **corrected** (see above) |
| TypeScript SDK | The resources listed exist in `packages/sdk/src/resources`; the contract test and the examples run against the build | agrees |
| Signed webhooks | Rotation, redelivery, URL guard and signature tests exist; the demo receiver accepted two signed deliveries in RL-03 | agrees |
| Read-only dashboard | Pages in `apps/dashboard/src/pages`: overview, payments, customers, customer detail, settings (a placeholder until D-06) | agrees: partial |
| Demo scenario on testnet | RL-03 ran it from a clean clone; evidence capture (DM-04) not done | agrees |
| Opt-in testnet test | `npm run test:testnet` exists and is skipped elsewhere; the GitHub environment is not created | agrees |
| Mainnet, audit | QA-05 and QA-09 documents exist; no external audit | agrees |

Test totals that day on `develop`: `npm test` 1697 passed; `npm run test:integration` 851 passed (local Postgres).

## What this review did not cover

- Every sentence of every document. The research documents (`docs/research/`) were read for status and links, not re-derived; their claims carry their own verified or assumed labels.
- The quickstart was not read by someone who did not write it (K-06 asks for that).
- A check that the commands in `docs/operations/deployment.md` still work after the last merges: it was rehearsed from a clean clone (RL-03) before the K-05, K-06 and DM-05 changes, which do not touch it.
