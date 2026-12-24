# Threat Model

Status: initial model, 2026-12-17. Method: assets → trust boundaries → threats (STRIDE-style) → mitigations → owner/status. Nothing is implemented yet; "Mitigation" is the **required** control and "Verification" is how we will prove it.

## Assets

1. Tenant funds in vaults (on-chain). 2. Attribution and ledger integrity. 3. API keys and webhook secrets. 4. Tenant and customer data. 5. Availability of ingestion and notifications. 6. Reputation (wrong payment attribution).

## Trust boundaries

Internet ↔ API; indexer ↔ Stellar RPC; worker ↔ tenant webhook URL; tenant operator ↔ vault keys. See [security-architecture](../architecture/security-architecture.md).

## Threats and mitigations

| ID | Threat | Impact | Mitigation | Verification | Status |
|---|---|---|---|---|---|
| T-01 | **Incorrect payment identification** (wrong customer credited; plain transfer mistaken for muxed; wrong asset or vault matched) | Customer credited wrongly; financial loss | Match only on `(network, SAC id, vault id, `to_muxed_id`)`; parse by exact topic and value shape; unknown shapes stored raw, not matched; `u64` ids as `bigint`; unique `(vault, mux_id)`; fixtures from real testnet events | Parser unit tests with recorded events; property test on `W…` round-trip; E-01 | Planned |
| T-02 | **Duplicate processing** (replay, overlapping pages, concurrent indexers, retries) | Double credit; duplicate webhooks | Unique constraints at every layer (ADR-0007), single-writer advisory lock, transactional cursor, outbox dedupe key | Replay, overlap, crash-injection and concurrency tests (I-05) | Planned |
| T-03 | **Missing events** (indexer down beyond retention; filter misconfigured; RPC returns partial data) | Unrecorded payments | Gap detection vs `getHealth.oldestLedger`; never advance over a gap automatically; lag alert; reconciliation vs on-chain balance; asset registry drives filters | Gap simulation test; reconciliation test | Planned |
| T-04 | **RPC downtime or hostile RPC** (stale, forged or censored data) | Delayed or wrong ingestion | Endpoint failover; compare `latestLedger` across endpoints in health; use a trusted provider or own node in production; reconciliation as an independent check (`getLedgerEntries` balance) | Failure injection tests; documented provider policy | Planned |
| T-05 | **Unauthorized API access** (stolen/guessed key) | Data read, destination creation | 256-bit random keys, keyed hash at rest, scopes, revoke, rate limit, last-used tracking, TLS only, key prefix for identification | Auth tests; key rotation test; secret scanning | Planned |
| T-06 | **Webhook spoofing/replay** (attacker posts fake payment events to tenant) | Tenant releases goods for a fake payment | HMAC-SHA256 with per-endpoint secret; signed timestamp and replay window; tenant told to also verify via API (`GET /v1/payments/{id}`) before fulfilling high-value orders | Signature vector tests shared by SDK and API | Planned |
| T-07 | **Tenant data leakage** (IDOR, missing tenant filter, cross-tenant joins) | Confidentiality breach | `TenantContext` required by services; tenant-scoped queries; composite FKs including `tenant_id`; 404 not 403 for foreign ids; Postgres row-level security under the tenant client (ADR-0016) | Cross-tenant integration tests for every resource | Planned |
| T-08 | **Incorrect ledger calculations** (rounding, overflow, unbalanced journals, mutated history) | Wrong balances | `NUMERIC(39,0)` + `bigint`, no floats; `SUM=0` deferred constraint; append-only triggers; reconciliation job | Ledger invariants tests; fuzz amounts up to `i128::MAX` | Planned |
| T-09 | **Vault squatting** (tenant B registers tenant A's vault first and reads A's payments) | Information disclosure (chain data is public, attribution is not) | MVP: unique `(network, contract_id)`; known-wasm allow-list. Post-MVP: proof of ownership by owner signature challenge | Registration tests; ownership proof (Phase 2) | Partially planned; accepted for MVP |
| T-10 | **Compromised signing keys** (tenant owner or operator key) | Vault drained | MuxPay holds none (ADR-0013). Guidance: owner key in cold storage/multisig; operator limited to sweeping to fixed treasury; rotate via `set_operator`. Vault design limits operator blast radius | Contract tests for operator constraints; docs | Planned |
| T-11 | **SSRF via webhook URL** | Internal network access | HTTPS only; resolve and block private, loopback, link-local ranges at delivery time; no redirects; timeouts; size cap | Unit tests with crafted hosts/DNS rebinding case | Planned |
| T-12 | **Secret leakage** (repo, logs, error messages, images) | Key compromise | `.env*` ignored, secret scan in CI, log redaction, env validation, no secrets in docs | CI gitleaks job; log redaction tests | Planned |
| T-13 | **Abuse and DoS** (request floods, huge payloads, pagination abuse) | Availability | Rate limits, body size limits, pagination caps, timeouts | Load smoke test | Planned |
| T-14 | **Supply chain** (malicious dependency, compromised action) | Arbitrary code execution | Lockfile, `npm audit`, Dependabot with a 3-day release cooldown, pinned action SHAs and image digests, minimal dependencies in SDK | CI audit job; Dependabot pull requests; structure test of `dependabot.yml` | Partial: `cargo audit` is not in CI; GitHub security alerts and Dependabot security updates are on |
| T-15 | **Malicious or buggy vault contract registered** (cannot withdraw, or has backdoor) | Funds lost or stealable | Wasm hash allow-list; non-upgradeable vault; reproducible build | Hash check test | Planned |
| T-16 | **Dust/spam and wrong-asset deposits** (attacker sends tiny payments to flood records; payer sends an unregistered asset to the vault) | Noise; funds invisible to MuxPay | Minimum amount per asset (configurable, default 0); unregistered assets are not indexed (documented) and surface only in reconciliation if the on-chain balance of that asset is read; docs warn payers | Documentation; reconciliation across registered assets only | Accepted |
| T-17 | **Clawback or issuer action** reduces vault balance | Ledger differs from chain | Outflow events recorded as vault movements (P1); reconciliation shows the delta | Test with clawback-enabled asset (E-02) | Planned P1 |

## Residual risk accepted for the hackathon

No external audit; row-level security protects the tenant client only (code that runs as the system role is not filtered); testnet only; public RPC; secrets in env files; single Postgres. These must be closed before any mainnet use (see roadmap Phase 2).

## Review cadence

Update on any new endpoint, new chain interaction, or new data class. Review issue: QA-05.
