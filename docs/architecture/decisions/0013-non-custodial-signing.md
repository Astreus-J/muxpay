# ADR-0013: Non-custodial signing model

Status: Proposed · Date: 2026-12-17

## Context
The brief: MuxPay should not hold customer private keys unnecessarily. Holding keys turns an infrastructure product into a custodian with regulatory and security burden.

## Decision
MuxPay holds **no private keys** that can move tenant or payer funds. The vault is owned by the tenant's key. Deploy, `withdraw`, `sweep` and role changes are signed by the tenant. MuxPay only reads chain state. Later helpers return **unsigned** XDR. Only demo scripts in this repository generate testnet keys, stored in an untracked file.

## Alternatives considered
- **MuxPay-operated shared vault**: simplest UX, custodial; rejected.
- **MuxPay operator key for sweeps**: convenient automation; the operator role exists in the vault but its key stays with the tenant (their own automation).
- **Delegated signing via a KMS**: valid later for tenants who want automation; out of scope.

## Consequences
+ A MuxPay compromise cannot steal funds.
− Tenants own key management; onboarding needs clear guidance ([key-management](../../security/key-management.md)).
