# Deployment Runbook (hackathon demo)

Status: plan; nothing here has been executed. Architecture: [deployment-architecture](../architecture/deployment-architecture.md).

## Prerequisites (verified on the development machine, 2026-12-17)

| Tool | State |
|---|---|
| Node 24.23, npm 11 | present |
| Docker 29.10 + Compose 5.8 | present |
| Rust 1.100 + `wasm32v1-none` target | present |
| **Stellar CLI** | **not installed**; v30.1.0 exists for Linux x86_64. Installing it downloads a binary and needs the owner's approval |
| `psql`, `redis-cli` | not installed (use `docker compose exec`) |

## Steps (to be automated by issues F-06, C-05, C-06, DM-01)

1. `cp .env.example .env` and fill values (no real secrets are committed).
2. `docker compose up -d postgres redis`
3. `npm ci`, run migrations, seed the demo tenant (prints the API key once).
4. Build the vault: `cargo build --target wasm32v1-none --release` in `contracts/vault`.
5. `scripts/demo/setup-testnet`: generates accounts into `.env.demo`, funds via Friendbot, issues the demo asset, deploys the SAC and vault, authorizes if needed, prints the contract ids.
6. Start `api`, `indexer`, `worker`.
7. Run `scripts/demo/run-scenario`.
8. Capture evidence (see demo plan).

## Reset between rehearsals

Drop and recreate the database volume; set `INDEXER_START_LEDGER` to the ledger printed by step 5.

## Rollback

Application: redeploy previous image tag. Database: forward-only migrations; restore from backup if a migration fails. Chain: nothing to roll back on testnet.
