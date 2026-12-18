# Technical Validation

Status: living document. Last verified: 2026-12-17.

This document separates what was **verified against official sources**, what is an **assumption**, what is an **unverified hypothesis**, and what needs an **experiment** before the design depends on it. Nothing in `docs/architecture/` should rely on an item that is not marked "Verified" here without citing the experiment that resolves it.

Verification method: primary sources read on 2026-12-17 (stellar-protocol, stellar-docs, SDK changelogs, live public RPC/Horizon queries). Links are in [ecosystem-analysis.md](ecosystem-analysis.md#sources).

## 1. Verified facts

| ID | Fact | Source |
|---|---|---|
| VF-01 | CAP-84 "Muxed Contract Addresses" has status **Implemented**, protocol version **30**. | `core/cap-0084.md` preamble |
| VF-02 | Protocol 30 is live on **both** networks. Horizon root returns `current_protocol_version: 30` on testnet and mainnet. Public testnet RPC reports `protocolVersion: 30` (stellar-rpc 30.0.1, core 30.0.0). | Live queries, 2026-12-17 |
| VF-03 | A muxed contract address is `SC_ADDRESS_TYPE_MUXED_CONTRACT`: a 32-byte contract id plus a `uint64` id. Strkey prefix `W`, version byte `0xb0` (`22 << 3`), 40-byte payload (contract id, then id big-endian). | CAP-84; SEP-23 |
| VF-04 | Only the Stellar Asset Contract (SAC) `transfer` function accepts a `MuxedAddress`. `approve`, `balance`, `transfer_from`, `burn`, `burn_from`, `mint`, `clawback`, `set_authorized`, `trust` still take `Address`. | stellar-docs `tokens/stellar-asset-contract` |
| VF-05 | For a muxed destination the `transfer` event is `topics: ["transfer", from, to]` with `to` the **underlying `C…` address** and `data: { amount: i128, to_muxed_id: u64 }`. For a plain destination `data` is the bare `i128`. | CAP-84; stellar-docs SAC page |
| VF-06 | When the issuer is a party, SAC emits `mint`/`burn` instead of `transfer`. `mint` keeps `to_muxed_id`; `burn` drops it. | stellar-docs SAC page |
| VF-07 | A muxed address is rejected in contract data keys (including instance storage). A contract function declaring an `Address` argument fails if given a muxed address; one declaring `MuxedAddress` accepts both. | CAP-84; stellar-docs SAC page |
| VF-08 | A classic `payment` operation cannot target a contract. A contract receives an asset through SAC `transfer`, invoked in a transaction of its own, with `MEMO_NONE`. | stellar-docs `send-and-receive-c-accounts` |
| VF-09 | SAC runs **no code** in the receiving contract. Only the receiving contract can authorize moving its balance. Tokens sent to a contract without a withdraw path stay there. | stellar-docs `send-and-receive-c-accounts` |
| VF-10 | A `C…` address holds an `i128` balance in contract storage (no trustline). If the issuer sets `AUTH_REQUIRED`, the contract must be authorized with `set_authorized` before it can hold the asset. Balances can be clawed back only if `AUTH_CLAWBACK_ENABLED` was set when the balance was created. | stellar-docs SAC page |
| VF-11 | Minimum SDK versions that parse `W…`: JavaScript SDK **17.3.0** (16.4.0 decodes the XDR but `Address` still rejects `W`), Go SDK 0.8.0, Java SDK 6.0.0. `@stellar/stellar-sdk` latest is 17.5.0 (requires Node ≥ 22.12). | stellar-docs; js-stellar-sdk CHANGELOG |
| VF-12 | js-stellar-sdk 17.3.0 adds `StrKey.encodeMuxedContract/decodeMuxedContract/isValidMuxedContract`, `Address.muxedContract()`, `encodeMuxedContractAddress()`, `extractBaseAddress()`, and `TransactionBuilder.addSacTransferOperation()` accepting a `W…` destination. | js-stellar-sdk CHANGELOG |
| VF-13 | `soroban-sdk` v30.0.0 provides `MuxedAddress` with `address()` and `id()`; a `MuxedAddress` with an id may be `M…` or `W…`. A dedicated migration note exists (`v30_muxed_contracts`). | rs-soroban-sdk source |
| VF-14 | Stellar CLI v30.1.0 released 2026-12-15 (Linux x86_64 asset exists). It is **not installed** on the development machine; `wasm32v1-none` Rust target is. | GitHub releases; local inspection |
| VF-15 | RPC `getEvents`: history is bounded by `history-retention-window`, stock default **120,960 ledgers (about 7 days)**, operator-configurable, inspectable via `getHealth`. `limit` 1–10,000 (default 100). Max **5 filters**, **5 contract ids per filter**, topic filters of 1–4 segments with `*` and trailing `**`. Cursor-based pagination. Clients must deduplicate by the event `id`. | stellar-docs `getEvents`, `pagination` |
| VF-16 | Event response fields: `id`, `transactionIndex`, `operationIndex`, `topic[]`, `value`, `txHash`, plus `latestLedger`, `oldestLedger`, `cursor`. | stellar-docs `getEvents` |
| VF-17 | Horizon is documented as going to be deprecated. Historical access beyond RPC retention is expected to come from indexers or a data lake (Galexie). | stellar-docs `data/indexers` |
| VF-18 | Horizon `contract_credited` effects carry optional `contract_muxed` and `contract_muxed_id` (decimal string) for SAC transfers to a `W…` address. | js-stellar-sdk CHANGELOG 17.3.0 |
| VF-19 | The CAP-84 document itself lists **Test Cases: TBD** and **Implementation: TBD**. The behavior above is therefore corroborated by the docs and SDKs, not by CAP-provided test vectors. | `core/cap-0084.md` |
| VF-20 | Package versions on 2026-12-17: NestJS core 12.7.2, Prisma client 7.10.1 (Prisma 8.0 is release-candidate), BullMQ 6.7.15, Zod 4.6.7, nestjs-zod 5.6.0, Vitest 5.1.2, React 19.3.1, Tailwind 4.3.5, TypeScript 7.1.2. Prisma requires Node `^22.18 || ^24.11 || >=26`. | `npm view` |
| VF-21 | **E-01 passed on testnet (2026-12-18).** A SAC `transfer` of 25 `MUXUSD` from a G account to the muxed address `WD2ZKRSC…SDNKAAAAAAAAAAD5F55Y` (vault `CD2ZKRSC…L7DG`, mux id 1001) succeeded in ledger 6314334, tx `fec62b23008aac910249fffeb8be145995d1ceaef80e55f3c8a7d8b82fbed08c`, `MEMO_NONE`, one `invoke_host_function` operation. The vault's SAC balance went to 250000000 stroops and the payer's to 750000000. Confirmed through RPC, Horizon and SAC `balance`. | Experiment R-01, script `scripts/spikes/r01-cap84-transfer.mjs` |
| VF-22 | The transfer event read through RPC `getEvents` has **4 topics**: `"transfer"`, `from` (`G…`), `to` (the vault's plain `C…`, not the `W…`), and the asset string `MUXUSD:G…`. The value is a map `{ amount: i128, to_muxed_id: u64 }`: `{"amount":"250000000","to_muxed_id":"1001"}`. Event id `0027119858026061824-0000000000`. The destination `W…` never appears in the event; only its id does. | Fixture `packages/stellar/fixtures/cap84-sac-transfer-event.json` |
| VF-23 | js-stellar-sdk 17.5.0 does the whole sender side: `encodeMuxedContractAddress(C…, id)` builds the `W…` and `TransactionBuilder.addSacTransferOperation(W…, asset, amount)` produces a signable transaction with no manual simulation. Filter `{ type: "contract", contractIds: [SAC], topics: [["transfer", "**"]] }` returned the event. | Same script |
| VF-24 | **Finality (A-01 verified from the docs).** "A transaction's result is final as soon as the ledger that includes it closes" and "Closed ledgers aren't reorganized or rolled back"; the guarantee comes from SCP and "holds as long as the network's quorums overlap in well-behaved validators". So no `pending` state and no confirmation depth are needed; the one condition is a quorum failure, which an operator cannot detect from events alone. Observations agree: no event had a ledger above `latestLedger`, and re-reads were identical (VF-30). | Stellar docs, *Transaction lifecycle* (read 2026-12-18) |
| VF-25 | **Ledger time (A-02 verified).** Measured from `getHealth` over the 120,960-ledger window: 5.0000 s per ledger on testnet and 5.0006 s on mainnet. | `scripts/spikes/r03-getevents.mjs`, `docs/research/measurements/` |
| VF-26 | **Retention measured.** `ledgerRetentionWindow` is 120,960 ledgers (7.0 days) on the public testnet RPC and on two public mainnet RPCs (`mainnet.sorobanrpc.com`, `soroban-rpc.mainnet.stellar.gateway.fm`). Providers can change it. | `getHealth`, 2026-12-18 |
| VF-27 | **Ordering and ids (H-06 confirmed).** Event ids are `<19-digit TOID>-<10-digit event index>`; the ledger is `TOID >> 32`. Across 30,129 testnet events (2,000 ledgers, all contracts) and 15,193 mainnet USDC events (720 ledgers) ids were unique and strictly increasing, ledgers non-decreasing, and the ledger encoded in the id matched `event.ledger`. | Same measurements |
| VF-28 | **Cursor semantics.** The cursor of a full page is the last event id; of a non-full page it is the end of the scanned span (`<TOID>-4294967295`), so an **empty page still advances the cursor**. A stored event id is accepted as a cursor and resumes strictly after it. Resuming from the cursor in 100-event pages (301 resumes on testnet, 146 on mainnet) reproduced the single-pass id sequence exactly. A cursor **cannot be combined with `startLedger` or `endLedger`** (`-32602 ledger ranges and cursor cannot both be set`) and reads on to the tip, so the client bounds the read. `endLedger` is **exclusive** (`[L, L+1)` returns only `L`, `[L, L)` returns nothing). A malformed cursor gives `-32602 invalid event id`. | `r03-cursor-semantics.mjs`; same measurements |
| VF-29 | **Limits and errors.** One call scans at most about 10,000 ledgers (an empty scan from the oldest ledger advanced the cursor by 9,999). The public mainnet RPC answered such a scan with `-32001 request exceeded processing limit threshold`, so catch-up must shrink its span on that error and keep iterating through empty pages. `limit` above 10,000, more than 5 filters, or more than 5 contract ids per filter give `-32602`. A `startLedger` **or a cursor** outside the retention window gives `-32600 startLedger must be within the ledger range: <oldest> - <latest>`; that is the gap signal. | Same scripts |
| VF-30 | **Re-read stability.** Re-reading the same ledger range seconds later returned identical ids, transaction hashes and values on both networks. This shows short-term stability only, not a long-term guarantee (see VF-24 for the guarantee). | Same measurements |
| VF-31 | **Volume and shapes.** Mainnet USDC SAC, 720 ledgers (1 hour): 15,193 `transfer` events, 21.1 per ledger on average, 14 median and 64 p95 and 225 max per non-empty ledger; 796 (5.2%) have a map value `{amount, to_muxed_id}`, so muxed destinations (`M…` or `W…`) are already live on mainnet. Testnet, all contracts, 2,000 ledgers: 30,129 events (15.1 per ledger); 29,921 have 4 topics, and the rest (1 or 3 topics, `Vec` or `u32` values) come from non-SAC contracts that also emit a `transfer` topic. A parser must therefore filter by registered contract id and check the shape. A full read of 15,193 events took about 10 s in 16 pages; one day at that rate would be roughly 365,000 events, extrapolated and not measured. | Same measurements |
| VF-32 | **R-05 stack spike (2026-12-18), Node 24.23.** Nest 12.7.3 (Express), `@nestjs/swagger` 12.1.3, `@nestjs/bullmq` 12.0.2, `nestjs-zod` 5.6.0, Zod 4.6.7, BullMQ 6.7.16 with `ioredis` 6.2.0, Prisma 7.10.1 with `@prisma/adapter-pg`, `pg` 8.23.1, TypeScript 7.1.2, Vitest 5.1.2 with Vite 8.4.4, PostgreSQL 17, Redis 7. All components **work together at runtime**; the install needs two declared overrides (VF-33). A boot test, a Zod endpoint, a Prisma insert, a raw-SQL trigger, a delayed BullMQ job, generated OpenAPI and a Nest DI test under Vitest all passed on a strictly installed tree. | R-05 spike (code deleted, recipe below) |
| VF-33 | **Declared peer ranges are stale.** `nestjs-zod@5.6.0` (latest, no newer release) declares `@nestjs/common ^10 \|\| ^11` and `@nestjs/swagger ^7.4.2 \|\| ^8 \|\| ^11`, and `@nestjs/swagger@12.1.3` declares `typescript ^5.5 \|\| ^6`. A plain `npm install` fails with ERESOLVE. A strict install works with: `"overrides": { "nestjs-zod": { "@nestjs/common": "^12.0.0", "@nestjs/swagger": "^12.0.0" }, "typescript": "$typescript" }` (320 packages, `npm ls` clean). The maintainers have not declared this combination supported; we rely on the runtime tests. | npm ERESOLVE report; spike |
| VF-34 | **Nest 12 is ESM-only.** `@nestjs/*` 12 packages cannot be `require`d: TypeScript reports TS1479 in a CommonJS app. `apps/api` must use `"type": "module"`, `module`/`moduleResolution` `nodenext`, and `.js` extensions on relative imports. TypeScript 7.1.2 compiles decorators and emits `design:paramtypes`. | Spike |
| VF-35 | **BullMQ 6 in ESM needs a client instance.** `ioredis` is an optional peer; with connection options in native ESM BullMQ throws asking for an installed client. Fix: install `ioredis` and pass `connection: new Redis({ …, maxRetriesPerRequest: null })`. A job with `delay: 1500` ran after 1,545 ms and 1,568 ms in two runs. | Spike |
| VF-36 | **Prisma 7.10.1.** Needs the `prisma-client` generator with an explicit `output`, a `prisma.config.ts` holding the datasource URL, and a driver adapter (`PrismaPg`). `prisma migrate dev --create-only` produced the migration; appending raw SQL (function and `BEFORE UPDATE OR DELETE` trigger) and running `migrate deploy` worked, and a raw `UPDATE` was rejected by the trigger (`P0001 RawEvent is append-only`) leaving the row unchanged. A duplicate primary key surfaces as `P2002` (HTTP 500 unless mapped). The CLI suggests Prisma 8 (still RC, not used). | Spike |
| VF-37 | **Zod and OpenAPI.** `createZodDto` plus a global `ZodValidationPipe` rejects bad bodies with HTTP 400, but the body is nestjs-zod's own shape (`statusCode`, `message`, `errors[]`), **not RFC 9457**. `cleanupOpenApiDoc(SwaggerModule.createDocument(...))` produced `EchoDto` with `minLength`, `pattern` and `description` from the schema. `POST` returns 201 by default in Nest. | Spike |
| VF-38 | **Vitest 5.1.2 needs `vite` installed explicitly** (peer). Constructor injection of a Nest provider worked in a Vitest test with default configuration. A negative control that disabled `emitDecoratorMetadata` in `tsconfig.json` still passed, so the mechanism that supplies the metadata under Vitest is **not established**; do not assume the tsconfig flag controls it. | Spike |
| VF-39 | **npm blocks install scripts pending approval** on this machine (`npm install-scripts`): `@prisma/engines` postinstall, `msgpackr-extract`, `@scarf/scarf`. Prisma 7 (query compiler) generated, migrated and queried without them, so builds must not depend on those scripts. | npm warnings during the spike |
| VF-40 | **B-01 (2026-12-18), findings from using the stack for real.** (1) `npm install -w @muxpay/api <pkg>@<version> ...` failed with ERESOLVE in three attempts, with the scoped overrides, with flat overrides and with a `.` self-override. Declaring the same versions in `apps/api/package.json` and running a plain `npm install` at the root succeeded with the scoped overrides from VF-33 and `npm ls` clean. The cause of the difference was not isolated; the rule is: **add dependencies by editing the manifest, then run `npm install`**. (2) The F-03 `nest` preset needed no change: it extends `node-lib` (NodeNext) and the package is `"type": "module"`. (3) All constructor injection in `apps/api` uses explicit `@Inject(token)`, so DI **by class type** under Vitest was not exercised here and the open question in VF-38 stays open; the convention is to use explicit tokens until it is settled. (4) A request-scoped value (request id) is carried with `AsyncLocalStorage`; `res.on('finish')` is not assumed to keep it, so the request logger reads the id from the response header. | B-01 implementation and tests |

## 2. Assumptions (believed true, not verified here)

| ID | Assumption | Consequence if wrong |
|---|---|---|
| A-01 | **Verified, see VF-24.** Ledger close gives finality; no `pending` state needed. Residual condition: quorum overlap. | Keep the idempotent upsert; a replayed event id with a different hash or value is logged as a critical conflict (cheap check, see indexer architecture). |
| A-02 | **Verified, see VF-25** (5.0 s per ledger). A polling interval of 2–3 s is adequate. | Tune poll interval. Low impact. |
| A-03 | The demo will use a self-issued testnet asset wrapped by a SAC deployed by us. Friendbot (`friendbot.stellar.org`) is reachable (HTTP 405 on `HEAD`, host responds) and funds accounts. | Fallback: another funded testnet account. |
| A-04 | One vault contract per tenant (owner = tenant key) is acceptable as the custody model. | See ADR-0006 and ADR-0013. |
| A-05 | Hackathon window is 2026-12-14 to 2026-12-29, deadline 2026-12-29 20:00 UTC. Stated by the project owner; **three unrelated repositories** list the same window (see ecosystem analysis) but no official rules page was found by web search. | Re-verify the rules page (issue R-06). Submission requirements are unknown. |

## 3. Unverified hypotheses

| ID | Hypothesis | How to test |
|---|---|---|
| H-01 | Ordinary wallets (Freighter, Lobstr, etc.) cannot yet send to a `W…` address. Likely, because it requires `InvokeHostFunction` UX. | E-04: survey; the demo does not depend on it (payer is a script). |
| H-02 | **Supported (VF-31).** Reading and matching every `transfer` event of one large asset in process is cheap: USDC on mainnet is about 15,000 events per hour, and only registered SAC contract ids are requested (5 filters × 5 ids per call). Not yet tested end to end with the matcher. | E-05 done; matcher volume test is QA-07. |
| H-03 | A tenant vault holding assets of several issuers needs `set_authorized` only for `AUTH_REQUIRED` assets. | E-02. |
| H-04 | Classic payments to a `G…`/`M…` account emit the same `transfer` event shape (CAP-67), so the same indexer can later serve `M…` deposits. | E-06 (post-MVP). |
| H-05 | **Confirmed with conditions (VF-32 to VF-39).** NestJS 12 + Prisma 7 + `nestjs-zod` 5 + BullMQ 6 work together on Node 24 once the app is ESM, two npm overrides are declared, `ioredis` is installed and passed as an instance, and `vite` is installed for Vitest. | Spike R-05 done. A compatibility smoke test runs in CI (B-01) so a dependency bump that breaks the combination is caught. |
| H-06 | **Confirmed (VF-27, VF-28).** Ids are monotonic within and across pages and cursor resume is lossless on both networks. Caveat: tested by fresh requests with a saved cursor, not by killing an OS process; the cursor is a plain request parameter and the server holds no session. | E-03 done; crash tests with a real process kill are I-05. |

## 4. Experiments required (map to GitHub issues)

| ID | Question | Pass criterion | Issue |
|---|---|---|---|
| E-01 | Does SAC `transfer` to a `W…` of a deployed vault succeed and emit `to_muxed_id` readable via `getEvents`? | Event decoded: `to` = vault `C…`, `to_muxed_id` = chosen id, `amount` correct. | R-01 (**passed**, VF-21 to VF-23) |
| E-02 | Behavior at the edges: id `0`, id `2^64-1`, undeployed contract, `AUTH_REQUIRED` asset, issuer as sender (`mint`), transfer of `i128` above `i64::MAX`. | Each case documented as success or specific error code. | R-02 |
| E-03 | Event ordering, id stability, resume via cursor, behavior outside retention, `getHealth` window on the public testnet RPC. | Documented values; resume test with forced restart loses nothing. | R-03 (**done**, VF-24 to VF-30) |
| E-04 | Which senders can target `W…` today (js-stellar-sdk, stellar-cli, Freighter)? | Matrix filled. | R-04 |
| E-05 | Event volume for a candidate asset, to size the in-process matching approach. | Events per ledger measured over 1 hour on testnet and mainnet (read-only). | R-03 (**done**, VF-31) |
| E-06 | Event shape for a classic payment to an `M…` account. | Captured sample event. | P-08 (post-MVP) |

## 5. Technical risks

| ID | Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|---|
| TR-01 | Wallet support for `W…` is thin, so real customers cannot pay from their usual wallet. | High | Medium | Position MuxPay for programmatic payers and contract accounts first; document sender requirements; provide a sender helper in the SDK. |
| TR-02 | RPC retention (about 7 days) is shorter than an outage, so events are lost to the indexer. | Medium | High | Alert on indexer lag; run own RPC with longer window post-MVP; Galexie backfill (issue I-10). |
| TR-03 | Public RPC rate limits or downtime during the demo. | Medium | High | Configurable endpoint list with failover; pre-recorded evidence; runbook. |
| TR-04 | Dependency compatibility surprises (H-05). | Medium | Medium | Day-1 spike; fallback to class-validator or Kysely/Drizzle documented in ADRs. |
| TR-05 | Single-event-source assumption misses a path (for example `transfer` through a non-SAC token that does not emit the CAP-67 convention). | Medium | Medium | MVP supports SAC assets only and rejects other token contracts at asset registration. |
| TR-06 | `W…` strkey is newer than most tooling; third-party validators may reject it. | Medium | Low | SDK validates and normalizes; docs show raw `C…` + id as an alternative representation. |
| TR-07 | Ledger-entry-based reconciliation reads `balance` of the vault in the SAC; the call shape may differ per asset type. | Low | Medium | Use `getLedgerEntries` on contract data or a simulated `balance()` call; test in E-01. |
| TR-08 | Rival projects ship the same on-chain core in the same hackathon (see competitive positioning). | Certain | Medium | Differentiate on the multi-tenant service layer, not the vault. |

## 6. Open questions

Tracked in [`docs/planning/open-questions.md`](../planning/open-questions.md).

## 7. What E-01 does not prove

- One transfer, one asset (`MUXUSD`, no auth flags), testnet, one payer. Edge cases are E-02 (R-02); event ordering, retention and cursor resume are E-03 (R-03).
- Finality (A-01) is still an assumption: a single successful read says nothing about reorgs.
- The vault was the C-02 scaffold (`init` and getters only). It received funds and, as designed, cannot move them yet: `withdraw` and `sweep` arrive in C-03. **Those 25 `MUXUSD` are stuck in a testnet-only vault by design of the spike.**
- Wallet support for `W…` (H-01) is untouched.

## 8. What E-03 and E-05 do not prove

- The testnet and mainnet readings are one-off samples taken on 2026-12-18; mainnet volume varies by hour and day. USDC may not be the busiest SAC.
- Resume was tested with fresh requests and a saved cursor, not by killing a process (I-05).
- Two public RPC providers were checked for mainnet retention; their limits (for example `-32001`) are provider-specific. The production design assumes a self-hosted or contracted RPC (Phase 2).
- Raw summaries are in `docs/research/measurements/`; the scripts that produced them are `scripts/spikes/r03-getevents.mjs` and `scripts/spikes/r03-cursor-semantics.mjs`.

## 9. R-05 spike recipe (the code was deleted, as the issue requires)

Pin the versions in VF-32; use the overrides in VF-33; Nest app as ESM. Components exercised: `POST /v1/echo` with a `createZodDto` body, `POST /v1/events` writing a Prisma model, `POST` raw `UPDATE` against a table guarded by a trigger, `POST /v1/jobs` adding a BullMQ job with `delay: 1500` and a `@Processor` recording when it ran, OpenAPI written by `SwaggerModule` + `cleanupOpenApiDoc`, and one Vitest test using `@nestjs/testing`. Two throwaway containers (Postgres 17, Redis 7) on local ports. Not covered: Fastify, Prisma 8, PostgreSQL 16/18, the Docker build of the app, production-mode builds, load.
