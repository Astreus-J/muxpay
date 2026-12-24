# Threat Model

Status: initial model of 2026-12-17, **reviewed against the code on 2026-12-24 (QA-05)**. Method: assets → trust boundaries → threats (STRIDE-style) → mitigations → owner/status. "Mitigation" is the control the model requires and "Verification" is how it is proved; "Status" says what the code does today, and the section [Review of 2026-12-24](#review-of-2026-12-24-qa-05) gives the evidence for each row and the decision on each gap. The four statuses are **Implemented** (built and tested), **Partial** (built in part; the gap is named), **Accepted** (a decision not to build it for the hackathon, with the reason) and **Planned** (not built, not accepted).

## Assets

1. Tenant funds in vaults (on-chain). 2. Attribution and ledger integrity. 3. API keys and webhook secrets. 4. Tenant and customer data. 5. Availability of ingestion and notifications. 6. Reputation (wrong payment attribution).

## Trust boundaries

Internet ↔ API; indexer ↔ Stellar RPC; worker ↔ tenant webhook URL; tenant operator ↔ vault keys. See [security-architecture](../architecture/security-architecture.md).

## Threats and mitigations

| ID | Threat | Impact | Mitigation | Verification | Status |
|---|---|---|---|---|---|
| T-01 | **Incorrect payment identification** (wrong customer credited; plain transfer mistaken for muxed; wrong asset or vault matched) | Customer credited wrongly; financial loss | Match only on `(network, SAC id, vault id, `to_muxed_id`)`; parse by exact topic and value shape; unknown shapes stored raw, not matched; `u64` ids as `bigint`; unique `(vault, mux_id)`; fixtures from real testnet events | Parser unit tests with recorded events; property test on `W…` round-trip; E-01 | Implemented |
| T-02 | **Duplicate processing** (replay, overlapping pages, concurrent indexers, retries) | Double credit; duplicate webhooks | Unique constraints at every layer (ADR-0007), single-writer advisory lock, transactional cursor, outbox dedupe key | Replay, overlap, crash-injection and concurrency tests (I-05) | Implemented |
| T-03 | **Missing events** (indexer down beyond retention; filter misconfigured; RPC returns partial data) | Unrecorded payments | Gap detection vs `getHealth.oldestLedger`; never advance over a gap automatically; lag alert; reconciliation vs on-chain balance; asset registry drives filters | Gap simulation test; reconciliation test | Partial; the rest accepted for the hackathon |
| T-04 | **RPC downtime or hostile RPC** (stale, forged or censored data) | Delayed or wrong ingestion | Endpoint failover; compare `latestLedger` across endpoints in health; use a trusted provider or own node in production; reconciliation as an independent check (`getLedgerEntries` balance) | Failure injection tests; documented provider policy | Partial; the rest accepted for the hackathon |
| T-05 | **Unauthorized API access** (stolen/guessed key) | Data read, destination creation | 256-bit random keys, keyed hash at rest, scopes, revoke, rate limit, last-used tracking, TLS only, key prefix for identification | Auth tests; key rotation test; secret scanning | Implemented (TLS is the deployment's) |
| T-06 | **Webhook spoofing/replay** (attacker posts fake payment events to tenant) | Tenant releases goods for a fake payment | HMAC-SHA256 with per-endpoint secret; signed timestamp and replay window; tenant told to also verify via API (`GET /v1/payments/{id}`) before fulfilling high-value orders | Signature vector tests shared by SDK and API | Implemented |
| T-07 | **Tenant data leakage** (IDOR, missing tenant filter, cross-tenant joins) | Confidentiality breach | `TenantContext` required by services; tenant-scoped queries; composite FKs including `tenant_id`; 404 not 403 for foreign ids; Postgres row-level security under the tenant client (ADR-0016) | Cross-tenant integration tests for every resource | Implemented |
| T-08 | **Incorrect ledger calculations** (rounding, overflow, unbalanced journals, mutated history) | Wrong balances | `NUMERIC(39,0)` + `bigint`, no floats; `SUM=0` deferred constraint; append-only triggers; reconciliation job | Ledger invariants tests; fuzz amounts up to `i128::MAX` | Implemented; the reconciliation runs on demand, not on a schedule |
| T-09 | **Vault squatting** (tenant B registers tenant A's vault first and reads A's payments) | Information disclosure (chain data is public, attribution is not) | MVP: unique `(network, contract_id)`; known-wasm allow-list. Post-MVP: proof of ownership by owner signature challenge | Registration tests; ownership proof (Phase 2) | Accepted for the MVP; the controls listed are built |
| T-10 | **Compromised signing keys** (tenant owner or operator key) | Vault drained | MuxPay holds none (ADR-0013). Guidance: owner key in cold storage/multisig; operator limited to sweeping to fixed treasury; rotate via `set_operator`. Vault design limits operator blast radius | Contract tests for operator constraints; docs | Implemented |
| T-11 | **SSRF via webhook URL** | Internal network access | HTTPS only; resolve and block private, loopback, link-local ranges at delivery time; no redirects; timeouts; size cap | Unit tests with crafted hosts/DNS rebinding case | Implemented |
| T-12 | **Secret leakage** (repo, logs, error messages, images) | Key compromise | `.env*` ignored, secret scan in CI, log redaction, env validation, no secrets in docs | CI gitleaks job; log redaction tests | Implemented |
| T-13 | **Abuse and DoS** (request floods, huge payloads, pagination abuse) | Availability | Rate limits, body size limits, pagination caps, timeouts | Load smoke test | Partial; the rest accepted for the hackathon |
| T-14 | **Supply chain** (malicious dependency, compromised action) | Arbitrary code execution | Lockfile, `npm audit`, Dependabot with a 3-day release cooldown, pinned action SHAs and image digests, minimal dependencies in SDK | CI audit job; Dependabot pull requests; structure test of `dependabot.yml` | Partial; the rest accepted for the hackathon |
| T-15 | **Malicious or buggy vault contract registered** (cannot withdraw, or has backdoor) | Funds lost or stealable | Wasm hash allow-list; non-upgradeable vault; reproducible build | Hash check test | Implemented |
| T-16 | **Dust/spam and wrong-asset deposits** (attacker sends tiny payments to flood records; payer sends an unregistered asset to the vault) | Noise; funds invisible to MuxPay | Unregistered assets are not indexed (documented) and surface only in reconciliation if the on-chain balance of that asset is read; docs warn payers. A configurable minimum amount per asset was in the first model and is **not built**: see the review | Documentation; reconciliation across registered assets only | Accepted; the minimum amount is not built |
| T-17 | **Clawback or issuer action** reduces vault balance | Ledger differs from chain | Outflow events recorded as vault movements (P1); reconciliation shows the delta | Test with clawback-enabled asset (E-02) | Implemented; the live test with a clawback asset waits for R-02 |

## Review of 2026-12-24 (QA-05)

Every threat was walked against the code, the migrations, CI and the tests, not only against the documents. QA-09 ([review-qa-09](review-qa-09.md)) is the evidence for T-05, T-06, T-07 and T-11. No threat has an unknown status. Gaps are either accepted below, with the reason, or tied to an open issue.

| ID | Status | Evidence | Gap and decision |
|---|---|---|---|
| T-01 | Implemented | `parseSacEvent` takes only the exact topics and value shapes and keeps anything else raw (`sac-event.ts`, tests on recorded testnet events); the matcher decides on `(network, SAC id, vault, mux id)` (`match-decision.test.ts`, `payment-matcher.integration.test.ts`); `u64` ids are `bigint`; `UNIQUE(vault_id, mux_id)` on destinations; seen live: DM-01 (three payments attributed) and QA-03 (a transfer to a new `W…` attributed to its customer) | None |
| T-02 | Implemented | `UNIQUE(network, event_id)` on payments, `dedupe_key` on webhook events, the single-writer advisory lock and the cursor written in the page's transaction (I-02), the crash and replay suite (I-05); seen live: DM-03 rewound the cursor and the counts and digest of the payments did not change | None |
| T-03 | Partial | The indexer stops at a retention gap and moves on only by the `accept-gap` command (I-06); the asset registry drives the filters; reconciliation compares the chain balance with the books (P-04); lag, state and readiness are exposed (I-08) | **Accepted**: no alert rule ships. `docs/operations/monitoring.md` gives starting thresholds and the operator wires the alert. Reason: the hackathon runs one instance watched by people |
| T-04 | Partial | Ordered endpoint failover, backoff and error classification (S-01, I-07); reconciliation reads the balance from the ledger entries, independently of the events; `checkSacContract` (S-04) now refuses a node that answers from another network than the one configured | **Accepted**: the health check does not compare `latestLedger` across endpoints, and there is no written provider policy. Reason: testnet with one public RPC; both belong with a production provider choice (roadmap, Phase 2) |
| T-05 | Implemented | 256-bit keys, HMAC-SHA256 with a pepper, constant-time compare, one code path for every bad credential, scopes, revocation, expiry, last-used, per-key and per-IP limits (B-03, B-10; audit 2026-12-18; QA-09) | TLS ends in front of the API, not in it, so it is the deployment's duty (stated in `api-security.md`). The per-IP limit behind a proxy is a known limit (QA09-4) |
| T-06 | Implemented | Signing and verification with shared test vectors (W-04); a 300 s replay window; raw bytes only; dual signing during rotation (W-08); the "verify before fulfil" guidance in `webhook-security.md`; the demo receiver verifies signatures and shows a tampered one refused (DM-02) | None |
| T-07 | Implemented | Tenant-scoped client with default deny, row-level security in the query's transaction (ADR-0016), composite foreign keys with `tenant_id`, `404` for foreign ids; QA-09's matrix attacks every `/v1` operation with another tenant's ids and finds no leak | The residual risk below stands: code that runs as the system role (the indexer, the delivery worker, the CLI) is not filtered by row-level security |
| T-08 | Implemented | `DECIMAL(39,0)` and `bigint`; journals and postings balanced by deferred constraint triggers; accounts, journals and postings are append-only and cannot be truncated (`20261218130000_ledger`); corrections are new journals (P-05); reconciliation (P-04) | The reconciliation is `POST /v1/reconciliations`, run on demand; there is no scheduled job. **Accepted** for the hackathon: the operator or the tenant runs it |
| T-09 | Accepted for the MVP | `UNIQUE(network, contract_id)` across tenants; the Wasm hash allow-list (S-05, B-05); the answer to a vault that another tenant owns carries no tenant id (QA-09) | Proof of ownership by a signed challenge stays Phase 2, as the model says |
| T-10 | Implemented | The API holds no key that can move funds (ADR-0013; it never signs). In the vault, `withdraw` is the owner's and `sweep` takes no destination: it can only reach the stored treasury (`contracts/vault/src/lib.rs`, C-03, 26 tests in C-04) | Key custody is the tenant's: `key-management.md` gives the guidance |
| T-11 | Implemented | HTTPS only, every resolved address checked, connection pinned to the checked addresses, no redirects, 10 s timeout, 64 KB cap (`safe-http.ts`, 36 tests); registration refuses private literals, including the IPv4-translated form added by QA-09 | None |
| T-12 | Implemented | `.env` and `.env.*` ignored; gitleaks over every commit in CI (QA-06); log redaction with a test that the key never reaches the logs; configuration validated at start (B-01); `check_docs.py` scans the documents for secret patterns; the testnet test and the demo read keys from the Stellar CLI keystore and never print them | Secrets in env files stay in the residual risk below |
| T-13 | Partial | Limits per key, per IP and strict on management routes, with the Redis-failure policy; page size capped at 100; a 1 MB body answers `413` (the framework's default limit, not one we set; QA-09) | **Accepted for the hackathon**: no load smoke test has run (QA-07 #96, the indexer volume test, is open) and the HTTP server's timeouts are Node's defaults. Reason: a demo's volume |
| T-14 | Partial | Lockfile; `npm audit` in CI, reported and **not a merge gate**; Dependabot with the cooldown; GitHub security alerts and security updates on; actions pinned by SHA; images pinned by digest | **Accepted**: `cargo audit` is not in CI, and a high advisory does not block a merge. Reason: the vault has one direct dependency (`soroban-sdk`, pinned `=30.0.0`); the CI summary lists what `npm audit` finds |
| T-15 | Implemented | The allow-list is checked when a vault is registered (`verifyVaultCode`, S-05, B-05), and `scripts/deploy-vault.mjs` compares the built Wasm with `--expect-hash`; the vault has no upgrade function (stated in `lib.rs`); the build is reproducible: rebuilding on 2026-12-24 gave the hash deployed by C-05 (`3d10b58a…a1eb`) | None |
| T-16 | Accepted | Unregistered assets are not indexed; reconciliation only reads registered assets; documented | The **minimum amount per asset is not built**, although the first model listed it. Accepted: a dust payment is one row and, if attributed, one webhook; the chain's own fees bound the flood, and per-key limits do not apply to the chain. Revisit if a tenant is flooded |
| T-17 | Implemented | Outflows, clawbacks and burns are recorded as vault movements (I-09) and reconciliation shows the delta (P-04) | The test with a clawback-enabled asset **on testnet** belongs to experiment E-02, deferred to R-02 (#2); I-09 is tested on synthetic events |

### Gaps, by decision

| Gap | Threat | Decision |
|---|---|---|
| No alert rules shipped | T-03 | Accepted for the hackathon |
| Cross-endpoint `latestLedger` comparison and a provider policy | T-04 | Accepted until a production provider is chosen |
| Reconciliation is on demand | T-08 | Accepted |
| No load smoke test; default HTTP timeouts | T-13 | Accepted; QA-07 (#96) open |
| `cargo audit` absent; `npm audit` not a gate | T-14 | Accepted |
| Minimum amount per asset not built | T-16 | Accepted |
| Clawback on testnet not exercised | T-17 | R-02 (#2), open |

## Residual risk accepted for the hackathon

No external audit; row-level security protects the tenant client only (code that runs as the system role is not filtered); testnet only; public RPC; secrets in env files; single Postgres. These must be closed before any mainnet use (see roadmap Phase 2).

## Review cadence

Update on any new endpoint, new chain interaction, or new data class. Review issue: QA-05.
