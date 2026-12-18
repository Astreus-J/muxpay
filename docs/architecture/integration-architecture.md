# Integration Architecture

## External systems

| System | Direction | Purpose | Auth | Failure handling |
|---|---|---|---|---|
| **Stellar RPC** (primary + fallback list) | MuxPay → RPC | `getEvents`, `getHealth`, `getLatestLedger`, `getLedgerEntries`, `getTransaction` | Provider-specific, often none on testnet | Backoff, failover, gap detection (client: `packages/stellar` S-01, VF-48) |
| **Stellar Horizon** | Not used | Documented as going to be deprecated (VF-17) | | |
| **Friendbot** | Dev scripts → Friendbot | Fund testnet accounts | none | Demo uses pre-funded accounts as fallback |
| **Stellar CLI** | Developer machine | Build/deploy contract, key generation for demo | local keystore | Optional: JS SDK can deploy; CLI not installed yet (needs approval) |
| **Tenant webhook receiver** | MuxPay → tenant | `payment.*` events | HMAC signature | Retries and delivery log |
| **Tenant server** | Tenant → MuxPay | REST via SDK | API key | Idempotency keys; retries |
| **PostgreSQL**, **Redis** | Internal | State, queues, rate limits | credentials from env | Readiness fails if unavailable |
| **Payer** | Payer → SAC (chain) | `transfer` to `W…` | Payer's own signature | Out of MuxPay's control |

## Chain interface contract

What MuxPay depends on, and where each assumption is verified:

| Dependency | Value | Verification |
|---|---|---|
| Event topics for SAC transfer | `["transfer", from, to]` | VF-05, E-01 |
| Event value for muxed transfer | `map{amount: i128, to_muxed_id: u64}`; a SAC can also emit a String or Bytes id, which MuxPay reports as unrecognized (it only allocates u64 ids) | VF-05, VF-47, E-01 |
| `W…` encoding | SEP-23, SDK ≥ 17.3.0 | VF-03, VF-11, VF-46, unit tests with SEP-23 vectors (S-02, implemented) |
| Event id uniqueness | RPC `id` field | VF-15, E-03 |
| Retention | ~7 days default | VF-15, `getHealth` at startup |

A **contract test suite** (`packages/stellar`) holds recorded real events (from testnet, captured during E-01) as fixtures so parser regressions are caught offline.

## Tenant integration surfaces

1. **REST `/v1`** (OpenAPI) → SDK.
2. **Webhooks** → tenant receiver.
3. **Sender helper** → payer's code (builds unsigned `transfer` to `W…`).
4. **Vault contract** → tenant deploys and owns; MuxPay only reads.

## Integration with the vault lifecycle (non-custodial)

```
Tenant (own machine)                         MuxPay
  1. build + deploy vault (script)              
  2. init(owner, operator, treasury)            
  3. POST /v1/vaults {contractId, network} ───▶ read ledger entry, check wasm hash, store
  4. POST /v1/assets {sacContractId}        ───▶ validate SAC, enable on vault
  5. (if AUTH_REQUIRED) issuer authorizes vault for the asset (tenant/issuer action)
```

MuxPay never receives keys at any step. Outflows (`withdraw`, `sweep`) are tenant-signed; MuxPay observes the resulting transfer events.

## Versioning and compatibility

- API: `/v1`, additive; deprecation announced with `Deprecation` and `Sunset` headers.
- Webhooks: payload has `api_version`; new fields additive.
- Chain: protocol upgrades monitored; `getVersionInfo` logged at startup; parser rejects unknown value shapes loudly (stored raw, flagged) instead of misattributing.

## Non-integrations (explicit)

No fiat rails, no anchors/SEP-24/31, no KYC providers, no exchanges, no price oracles in the MVP.
