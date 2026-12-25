# Security Architecture

Status: design; the controls of the MVP slice are implemented and were reviewed against the code on 2026-12-24 ([review QA-09](../security/review-qa-09.md), [threat model](../security/threat-model.md)): API keys with scopes, row-level security, rate limits, the audit log, signed webhooks with an SSRF guard, idempotency. Not built: a minimum amount per asset (T-16), an external audit. Threats and mitigations are enumerated in [`docs/security/threat-model.md`](../security/threat-model.md). Testnet and mocks only until an external review.

## Principles

1. **Non-custodial.** MuxPay never receives, stores or uses a tenant's or payer's private key. It cannot sign a transaction that moves funds.
2. **Least privilege everywhere**: scoped API keys, separate on-chain roles, per-tenant data scoping.
3. **Verify, don't trust**: all external input (HTTP, chain events, webhook responses) is validated; chain data is parsed defensively.
4. **Secrets only from the environment or a secret manager**; never in git, logs, docs or images.
5. **Append-only evidence** for money and security events.

## Trust boundaries

```mermaid
flowchart LR
  Internet((Internet)) -->|TLS, API key| API
  API --> DB[(Postgres)]
  Indexer -->|TLS| RPC[Stellar RPC<br/>untrusted data source]
  Worker -->|TLS, signed| Receiver[Tenant webhook receiver<br/>untrusted network target]
  Tenant[Tenant operator] -.owns keys.-> Vault[Vault contract]
```

RPC responses are untrusted until parsed; the receiver URL is attacker-influenced (SSRF).

## Controls

| Area | Control |
|---|---|
| **API authentication** | `Authorization: Bearer mpk_<prefix>_<secret>`; lookup by `prefix`, compare `HMAC-SHA256(pepper, key)` with constant-time comparison. Keys are 256-bit random, shown once. |
| **Key rotation** | Multiple active keys per tenant; revoke by id; `last_used_at`; optional `expires_at`. Overlap window is the tenant's choice. |
| **Authorization** | Scopes per key (`read`, `write`, `admin`). MVP enforces `read` vs `write`. |
| **Tenant isolation** | `TenantContext` required in services; tenant-scoped queries; integration test for cross-tenant access; Postgres row-level security as a second layer (FR-22, ADR-0016). |
| **Input validation** | Zod at the edge; strict objects (unknown keys rejected); size limits on bodies; address and id validation via the Stellar SDK. |
| **Rate limiting** | Per key and per IP using Redis (`@nestjs/throttler`); stricter on key-management routes. |
| **Webhook signing** | HMAC-SHA256 with per-endpoint secret; timestamp in the signed payload; replay window; see [webhook-security](../security/webhook-security.md). |
| **SSRF defense** | Webhook URLs must be `https`, resolve to public addresses (re-checked at delivery time, after DNS resolution), no redirects followed, short timeouts, response body size cap. Relaxed only by explicit dev flag. |
| **Secrets management** | Env vars validated at startup; `.env*` ignored by git; secret scanning in CI; webhook secrets encrypted at rest with an application key (rotatable). See [key-management](../security/key-management.md). |
| **Transaction signing** | None by MuxPay. Vault deploy and outflows are signed by the tenant. Demo keys are generated testnet keys kept in an untracked file. |
| **Chain-data integrity** | Events matched by `(contract id, vault id, topic shape)`; amounts as `bigint`; unknown shapes stored raw and ignored. Vault Wasm hash allow-list at registration. |
| **Audit logs** | P1: append-only `audit_log` for key creation/revocation, vault and endpoint changes, manual ledger actions. |
| **Transport** | TLS terminated at the edge in any non-local deployment; HSTS; no plaintext endpoints. |
| **Dependencies** | `npm audit` in CI (reported, not a gate); weekly Dependabot pull requests for npm, Cargo, Docker, Compose and Actions with a release cooldown; lockfiles committed; action SHAs and image digests pinned; severity and response times in [CONTRIBUTING](../../CONTRIBUTING.md#vulnerabilities). `cargo audit` is a manual step before a release. |
| **Logging hygiene** | Redaction of `authorization`, API keys, secrets; request ids; no PII beyond `externalId` and names the tenant supplies. |

## Data classification

| Data | Class | Handling |
|---|---|---|
| API key secrets | Secret | Shown once; only keyed hash stored |
| Webhook endpoint secrets | Secret | Encrypted at rest; shown once at creation |
| Application encryption key, pepper | Secret | Environment/secret manager |
| Customer names, `externalId`, metadata | Tenant data, possibly personal | Tenant-scoped; deletion path post-MVP |
| Chain data (events, tx hashes, addresses) | Public | |

## Residual risks accepted for the hackathon

No external audit; RLS covers the tenant client only (ADR-0016); single Postgres; keys in env; public testnet RPC; no WAF. Each is listed with an owner in the threat model.
