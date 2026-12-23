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
   The migrations create the `muxpay_tenant` role (row-level security, ADR-0016) and let the user that runs them switch to it. When the API connects as a different database user than the one that migrates, run `GRANT muxpay_tenant TO <that user>;` once, or every tenant request fails with `permission denied to set role`.
4. Build the vault: `cargo build --target wasm32v1-none --release` in `contracts/vault`.
5. `scripts/demo/setup-testnet`: generates accounts into `.env.demo`, funds via Friendbot, issues the demo asset, deploys the SAC and vault, authorizes if needed, prints the contract ids.
6. Start `api`, `indexer`, `worker`. For webhooks to the local receiver below, set `WEBHOOK_ALLOW_PRIVATE_TARGETS=true` in `.env` (development only; refused when `NODE_ENV=production`).
7. Run `scripts/demo/run-scenario`.
8. Capture evidence (see demo plan).

## Local webhook receiver (DM-02)

The demo's webhook receiver is `apps/api/src/cli/webhook-receiver.ts` (built to `apps/api/dist/cli/webhook-receiver.js`). It binds only to `127.0.0.1`, verifies `MuxPay-Signature` over the raw request body with `verifyWebhook` from `@muxpay/shared` (the helper shared with the SDK) and prints one line per delivery, `ACCEPTED ...` or `REJECTED <reason>`. A rejected line carries only a stable reason; the body, secret and signature are never printed.

1. `npm run build` (compiles `packages/*` and `apps/api`).
2. Set `WEBHOOK_ALLOW_PRIVATE_TARGETS=true` in the environment of both the API and the worker. The flag is development only: configuration refuses it in production, and the worker warns when it is set.
3. Register an endpoint such as `http://127.0.0.1:4000/webhooks` (events including `payment.confirmed`) through `POST /v1/webhook-endpoints`. Store the `whsec_` secret returned once in an untracked place; never commit it or put it in logs.
4. Start the receiver with the secret in the environment, or in a file passed with `--secret-file`:

   ```bash
   MUXPAY_WEBHOOK_SECRET=<whsec_...> npm run webhook-receiver -w @muxpay/api
   ```

   Options: `--port <n>` (default 4000; 0 picks a free port), `--secret-file <path>`, `--tamper` (start with the tamper switch on), `-h`/`--help`.
5. For the tamper beat, flip the switch while the receiver runs:

   ```bash
   curl -X POST http://127.0.0.1:4000/__demo/tamper/on   # rejects the next deliveries
   curl -X POST http://127.0.0.1:4000/__demo/tamper/off  # verifies normally again
   ```

   With the switch on, the receiver appends one byte to every body before verification, so a correctly signed delivery prints `REJECTED signature:no_matching_signature` and answers `401`. A delivery whose body was altered after signing is rejected the same way with the switch off. Accepted deliveries answer `200` with `{ "accepted": true, "eventId": "...", "type": "..." }`; rejections answer `401` (signature), `400` (invalid event payload) or `413` (body over 256 KiB).

## Reset between rehearsals

Drop and recreate the database volume; set `INDEXER_START_LEDGER` to the ledger printed by step 5.

## Rollback

Application: redeploy previous image tag. Database: forward-only migrations; restore from backup if a migration fails. Chain: nothing to roll back on testnet.
