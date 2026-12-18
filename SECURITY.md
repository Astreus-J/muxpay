# Security Policy

## Status

MuxPay is **pre-alpha, testnet-only, unaudited**. Do not use it with real funds or real customer data.

## Reporting a vulnerability

Please **do not** open a public issue. Use GitHub's private vulnerability reporting ("Security" tab → "Report a vulnerability") on the published repository. A dedicated security contact address has not been set up yet (open question Q-07); until the repository is published and private reporting is enabled, contact the project owner directly.

Include: affected component, steps to reproduce, impact, and any suggested fix. Never include real keys or secrets in a report.

## Scope

In scope: API authentication and tenant isolation, indexer correctness (misattribution, duplicate accounting), webhook signing and delivery, the vault contract, dependency issues with a practical exploit path.

Out of scope: denial of service by volumetric traffic against a demo instance, testnet-only token value, social engineering, issues in third-party services.

## Response targets (best effort, small team)

Acknowledge within 3 days; assessment within 7 days; fix timeline depends on severity.

## Design stance

MuxPay is non-custodial: it holds no private keys able to move tenant funds. See [security architecture](docs/architecture/security-architecture.md) and the [threat model](docs/security/threat-model.md).
