# Deployment Runbook (hackathon demo)

Status: rehearsed from a clean clone on Stellar testnet on 2026-12-25 (RL-03, [record below](#rehearsal-record-rl-03)). Architecture: [deployment-architecture](../architecture/deployment-architecture.md).

## Prerequisites (verified on the development machine, 2026-12-17; Stellar CLI row 2026-12-24)

| Tool | State |
|---|---|
| Node 24.23, npm 11 | present |
| Docker 29.10 + Compose 5.8 | present |
| Rust 1.100 + `wasm32v1-none` target | present |
| **Stellar CLI** | 30.1.0 (`stellar --version`: `stellar 30.1.0 (91ab0ef3…)`, `stellar-xdr 30.0.0`), installed in `~/.local/bin` from the official release asset `stellar-cli-30.1.0-x86_64-unknown-linux-gnu.tar.gz` of `stellar/stellar-cli` with the owner's approval. Its SHA-256 (`3b63e324…ba67b`) equals the digest GitHub lists for that asset. `scripts/vault-wasm-hash.sh` builds the vault for `wasm32v1-none` with it and prints the hash deployed by C-05 (`3d10b58a…a1eb`), so the build is reproducible. Checked 2026-12-24 |
| `psql`, `redis-cli` | not installed (use `docker compose exec`) |

## Steps (F-06, C-05, C-06, DM-01, DM-02 and DM-03 are done)

1. `cp .env.example .env` and fill values (no real secrets are committed). Nothing reads `.env` by itself except Docker Compose and the Stellar CLI: in **every shell** that runs a step below, load it first with `set -a; . ./.env; set +a` (Prisma, the apps and the demo scripts take their settings from the environment). Keep `STELLAR_NETWORK_PASSPHRASE` commented out: the Stellar CLI also reads `.env` and treats an empty value as set, which breaks every `stellar ... --network testnet`.
2. `docker compose up -d postgres redis`
3. `npm ci`, `npm run build:packages`, `npm run build -w @muxpay/api`, run the migrations (`npm run db:migrate -w @muxpay/api`). The demo tenant is created by step 7.
   The migrations create the `muxpay_tenant` role (row-level security, ADR-0016) and let the user that runs them switch to it. When the API connects as a different database user than the one that migrates, run `GRANT muxpay_tenant TO <that user>;` once, or every tenant request fails with `permission denied to set role`.
4. `scripts/testnet-setup.sh`: generates the demo accounts into the Stellar CLI keystore, funds them via Friendbot, issues the demo asset `MUXUSD`, deploys its SAC and writes the public values to `.env.demo`. It has to come before the vault, whose roles are these accounts. To rehearse with accounts that do not exist yet, point the CLI at an empty keystore: `export STELLAR_CONFIG_HOME=$(mktemp -d)`.
5. Build the vault: `scripts/vault-wasm-hash.sh` (prints its hash). Deploy it with `scripts/deploy-vault.mjs` (see below), using the addresses of `.env.demo` as owner, operator and treasury; it writes `.env.vault`, which the demo reads, and prints the ledger of the deployment.
6. Start `api` and `indexer` (`npm run start:api -w @muxpay/api`, `npm run start:indexer -w @muxpay/api`) with `STELLAR_NETWORK=testnet` and the vault's hash from step 4 in `MUXPAY_VAULT_WASM_HASHES`; set `INDEXER_START_LEDGER` a few ledgers below the current one so the indexer does not scan old history. The metrics listener is off unless `METRICS_PORT` is set, and `.env.example` sets it to 9464, so the processes you start from the same `.env` all try to listen there and the second one dies with `EADDRINUSE`: give each its own `METRICS_PORT` (for example 9464, 9465 and 9466 for `api`, `indexer` and `worker`), leave it empty, or choose another one if something else already holds 9464. For webhooks to the local receiver below, also start `worker` and set `WEBHOOK_ALLOW_PRIVATE_TARGETS=true` in `.env` (development only; refused when `NODE_ENV=production`).
7. `node scripts/demo/setup.ts`, then `node scripts/demo/run.ts` (see [Running the demo scenario](#running-the-demo-scenario-dm-01)).
8. `node scripts/demo/resilience.ts` with your indexer's stop and start commands (see [Resilience beats](#resilience-beats-dm-03)).
9. Capture evidence (see demo plan).

## Deploying a vault (C-05)

`scripts/deploy-vault.mjs` deploys a `MuxPayVault` on **testnet** and proves from the chain that it is the code that was built. It is tenant-side tooling: the deployer pays the fees and nothing else, and is not the owner, so the owner key never touches it.

1. Build the vault and note its hash: `scripts/vault-wasm-hash.sh` (the hash depends on the toolchain, so the one on the allow-list is the one the `contracts` workflow prints).
2. Build the packages the script imports: `npm run build:packages`.
3. Put the deployer's testnet secret seed where the script can read it and git cannot see it: the environment variable `MUXPAY_DEPLOYER_SECRET`, or a line `MUXPAY_DEPLOYER_SECRET=S...` in `.env.deploy` (ignored by git like every `.env.*`). With a Stellar CLI identity: `MUXPAY_DEPLOYER_SECRET="$(stellar keys secret <identity>)" node scripts/deploy-vault.mjs ...`.
4. Run it with the three roles (public addresses) and, when you have one, the hash to expect:

   ```bash
   node scripts/deploy-vault.mjs --owner G... --operator G... --treasury G... --expect-hash <sha256>
   ```

What it does: checks the Wasm against `--expect-hash` before sending anything; uploads it and checks the hash the node stored it under; creates the contract; calls `init`; reads the instance back with `getLedgerEntries` (the same read that registers a vault) and checks that its code hash is the build's; reads `owner()`, `operator()` and `treasury()` and checks they are the ones asked for. Any difference is an error and no result file is written. The last check matters because `init` can be called by anyone once the contract exists: a vault whose roles are not yours must not be registered or funded.

The result goes to `.env.vault` (public values only: contract id, Wasm hash, roles, ledger, the three transaction hashes). An existing file stops the run **before** anything is sent, so the record of an earlier vault is not lost; `--overwrite` replaces it. The last line printed is the hash to add to `MUXPAY_VAULT_WASM_HASHES`. The secret is held in memory only: it is never printed, written, or put in an error (anything printed is scrubbed of it). Only testnet is accepted; there is no option for another network.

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

## Running the demo scenario (DM-01)

Two commands, both written in TypeScript and run by Node directly (24 or later), from the repository root, after steps 1 to 6. Neither takes a key on its command line or prints one.

```bash
node scripts/demo/setup.ts   # tenant, vault, asset, customers, destinations
node scripts/demo/run.ts     # three testnet payments, then the evidence
```

`setup.ts` takes the demo tenant's API key from `MUXPAY_API_KEY` or `.env.demo.tenant`. With neither, it creates the tenant `acme-pay` with the API's own `seed-tenant` command (it needs `DATABASE_URL` and `API_KEY_PEPPER` in the environment) and keeps the key in `.env.demo.tenant`, which git ignores and only its owner can read; the key is not printed. Then it registers the demo asset's SAC and the vault from `.env.vault` (the API reads both from the chain and refuses a vault whose Wasm hash is not on `MUXPAY_VAULT_WASM_HASHES`), lets the vault hold the asset, and creates the customers `alice`, `bob` and `carol` with one destination (a `W...` address) each. It looks before it creates, so it can run again: nothing is duplicated.

`run.ts` pays 25, 40 and 7.5 `MUXUSD` from payer 1, 2 and 3 to the three destinations with the SDK's `buildSacTransfer`, signing with each payer's own key. The key is read from the Stellar CLI keystore for the length of the payment and is not printed or written. It waits until the API has a payment for each transaction (up to 120 s, `--wait-seconds`; if the indexer is not running it says so) and checks that each one is `confirmed`, attributed to the customer who paid, to the destination that was paid, on the demo vault and asset, with the amount that was sent. Any difference ends the run with exit code 1. Then it prints the evidence: for each customer the `W...` address, the payment id, the ledger, the transaction with its testnet explorer link and the balance, and the vault's balance split into attributed and unattributed. A customer who already has a confirmed payment of the demo amount is not paid again, so a second run sends nothing and prints the same records; `--again` sends another round.

What it does not do: the webhook receiver and the tamper switch (DM-02); the resilience beats are the next command. The payments and balances are read with the SDK's HTTP client until the SDK has its own payments resource (K-04).

### The whole scenario in one command (QA-04)

```bash
npm run demo:e2e -- --rounds 2
```

For each round it creates a new, empty Postgres database, applies the migrations, starts the API, the indexer and the worker on it (their own random pepper and encryption key, kept in memory), runs `setup.ts`, `run.ts` and `resilience.ts` in this process, checks that the database holds exactly the payments the round paid (3 after `run`, 7 after `resilience`), then stops the processes, drops the database and removes the tenant files. It exits 0 only when every round passed, and stops at the first failure. Two rounds in a row is the acceptance of QA-04.

Needs, besides steps 1 to 5: `DATABASE_URL` of a Postgres **on this machine** whose user may create databases, `REDIS_URL` of a Redis on this machine (default `redis://127.0.0.1:6379`; its database `E2E_REDIS_DB`, 15 by default, never 0, is flushed at the start and end of a round), the API built (`npm run build`), and enough of the demo asset in the payers. A round sends seven transfers and pays 27, 43 and 11.5 `MUXUSD` from payers 1, 2 and 3; the command reads the three balances first and refuses, sending nothing, if they do not cover the rounds (`scripts/testnet-setup.sh` tops each payer up to 100, which covers two rounds). It refuses too when `.env.demo.tenant` or `.env.demo.other` exist, because those keys belong to another database.

What is and is not retried: a call to the Stellar node that throws (a dropped connection, a timeout) is tried up to three times, and sending the same signed transaction again is safe because the node knows it by its hash. A step that fails, or a round, is never retried: a flake in the scenario is reported as a failure. The indexer of each round starts at the ledger the node is at when the round starts, so it cannot read the previous round's payments; the payment count check would catch it if it did. Logs of the three processes stay in a temporary folder (named at the end) only when the run failed.

### Resilience beats (DM-03)

```bash
node scripts/demo/resilience.ts \
  --indexer-stop "docker compose stop indexer" --indexer-start "docker compose start indexer"
```

Run it after `run.ts`, with `DATABASE_URL` in the environment (the beats count rows and, for the replay, move the stopped indexer's cursor, the only thing it writes). The two commands are yours: they run through `sh -c`, and have to stop and start the indexer you are running (a `kill` of its pid and the `node dist/indexer.js` line work as well as compose). `--only unattributed,restart,replay,isolation` picks beats; `--again` repeats the ones that send payments; `--replay-from-ledger <n>` starts the replay later than the first payment (use it when the first payment is older than the node's retention window, or the stream goes into a gap).

1. **unattributed**: from payer 3, 1.5 `MUXUSD` to the vault's plain `C...` address and 2.5 to a `W...` of the same vault with an id nobody was given (from 4,000,000,000,000 up). Two payments `unattributed`, with no customer and no destination.
2. **restart**: a payment to `restart-a`, the indexer stopped, a payment to `restart-b` made while it is down (the API has none for it), the indexer started. Exactly two new payments, events and journals and four postings, counted in the database before and after.
3. **replay**: the indexer stopped, its cursor moved to the end of the ledger before the tenant's first payment, the indexer started and waited for until it is at least as far as it was. Every count and a fingerprint of every payment (id, status, customer, amount) are the same afterwards.
4. **isolation**: a second tenant (`other-co`, created with the seed command; its key goes to `.env.demo.other`, git-ignored, mode 600, never printed) asks for the first tenant's customer, the customer's balances, a payment and the vault's balances: all 404, while the owner gets 200; its own lists are empty.

The command exits 1 at the first beat whose result differs from what is promised, naming the difference. A beat that sends payments does not send them again when they are recorded, so running it twice sends nothing the second time; the replay and the isolation check run every time.

### Stop and start commands for plain processes

The compose commands above fit the `--profile app` stack. With the indexer started by hand (`node dist/indexer.js` from `apps/api`), the two commands are yours to write, and the **start command must detach**: the script waits until the command's output pipe closes, so a start that leaves the node process holding it makes the beat hang. Put the process in its own session and send its output to a file, and keep the pid of the node process itself, not of a wrapper:

```bash
# start.sh                                    # stop.sh
setsid nohup node dist/indexer.js \           kill "$(cat indexer.pid)"
  >> indexer.log 2>&1 < /dev/null &
echo $! > indexer.pid
```

### Live feed in the terminal (DM-05)

```bash
node scripts/demo/feed.ts            # the last 5 payments, then every new one within a poll or two
node scripts/demo/feed.ts --history 0 --interval 1
node scripts/demo/feed.ts --once     # print what is there and stop
```

It is the dashboard's feed without a browser, for a recording or a terminal-only demo: it reads `GET /v1/payments` through the SDK with the demo tenant's key (`MUXPAY_API_KEY` or `.env.demo.tenant`; the `read` scope is enough) and prints one line per payment (time, `NEW`, status, amount, customer, ledger, short transaction hash) with the explorer link under it. A payment that changes status, for example an unattributed one that is assigned, is printed again as `UPDATE`. If the API stops answering it says so once and keeps trying; a refused key stops it with the reason. Ctrl-C stops it. The API has no "since" filter, so each poll reads the last page it knows of, and a payment far behind that page that changes status is not noticed.

## Reset between rehearsals

Drop and recreate the database volume; set `INDEXER_START_LEDGER` to the ledger printed by step 5.

## Rollback

Application: redeploy previous image tag. Database: forward-only migrations; restore from backup if a migration fails. Chain: nothing to roll back on testnet.

## Rehearsal record (RL-03)

Run on 2026-12-25 from a fresh `git clone` of `develop` at commit `976188d` (the freeze commit is the owner's to record when the freeze is called), with an empty Stellar keystore (`STELLAR_CONFIG_HOME`), a new Compose project and volume, `npm ci --offline` (the local npm cache), and testnet accounts created for the occasion. The whole path ran: build, migrations, `testnet-setup.sh`, vault build (same hash, `3d10b58a…a1eb`) and deployment, API, indexer and worker, `setup.ts`, `run.ts` (three payments confirmed and attributed: 25, 40 and 7.5 `MUXUSD`), all four resilience beats, a signed webhook accepted by the local receiver, and the clone's unit tests, lint, format, docs, typecheck and integration suites.

The vault was `CBM7JAB6DLMKDMX5RLBQADHOZYGDUCDTH453ITR4DX3KFQ6AIRA6ACLP` and the asset's SAC `CAPYKQEQI2NAKAXZXOVSRFWUYRDQJAPELJMG6LINJNSQPRGIH7O3AIEO`; the payments are `dcbd0ed7…f43e`, `a3ebe9d0…8bb6` and `3def158a…acd8` (testnet, public).

Steps the documented path did not say, found by the rehearsal and fixed here:

| What happened | Fix |
|---|---|
| `prisma migrate deploy` failed with "Authentication failed ... `placeholder`": nothing loads `.env` | Step 1 now says to load it in every shell |
| `scripts/testnet-setup.sh` failed with "network passphrase is used but rpc-url is missing": `.env.example` had `STELLAR_NETWORK_PASSPHRASE=` empty and the Stellar CLI reads the `.env` of the directory it runs in | The line is commented out in `.env.example`, a test keeps any empty `STELLAR_` variable out of it, and step 1 says why |
| The steps built and deployed the vault (step 4) before `testnet-setup.sh` created the accounts that are its roles (step 5) | Steps 4 and 5 swapped |
| A resilience start command that leaves the node process attached to the output pipe hangs the beat | New section above, with a command that detaches |
| `npm test` failed with the shell's `.env` loaded: `indexer.service.test.ts` took `INDEXER_START_LEDGER` from the environment | The test sets it empty |
| `npm run test:integration` timed out once, in the `afterAll` of the volume test (10 s hook default), with every test inside it passing; it passed three times alone | Hook timeout of the API project raised to 60 s (the same flake was seen in I-05) |

Not covered by the rehearsal: the optional `docker compose --profile app up --build` (the image `node:24.23.0-bookworm-slim` is not on this machine and pulling it was not part of the approval), the opt-in `npm run test:testnet` (QA-03, run on its own earlier), the dashboard, and the evidence capture of DM-04 (recording and screenshots), which is still to be done.
