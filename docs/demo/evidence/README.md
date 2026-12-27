# Demo evidence package (DM-04)

What this folder is: the record of one live run of the [demo scenario](../demo-plan.md) on the Stellar **testnet**, captured on 2026-12-25 (UTC) against a local stack (Postgres 17, Redis 7, API, indexer and worker as plain Node processes, the dashboard on the Vite dev server). Everything here was produced by the scripts in `scripts/demo/` and the shipped dashboard. Nothing was typed in by hand or edited, apart from two things that are said below: terminal control codes were stripped from the `.txt` transcripts (the `.cast` files are the raw recordings), and the per-run throwaway keys are not in any file.

It contains no secret: no seed, API key, webhook secret or password. The files were scanned for Stellar secret seeds, `mpk_` keys, `whsec_` secrets and the throwaway local passwords before they were committed. Public values (contract ids, addresses, transaction hashes, payment ids) are here on purpose.

## What was run, and the on-chain anchors

| Item | Value |
|---|---|
| Network | Stellar testnet (`https://soroban-testnet.stellar.org`) |
| Vault contract | [`CD2ZKRSC…7DG`](https://stellar.expert/explorer/testnet/contract/CD2ZKRSCM3KRVVDG4WRBTGESO4WJAUGP4JYCHD6MSMYU6XPH4SDNL7DG), Wasm sha256 `2ffaed6076f0f033da210c4fb1d98b315857c73ec686ab517ff54dc209ffefba` |
| Asset | `MUXUSD`, SAC [`CBOA6VGD…PTPZ`](https://stellar.expert/explorer/testnet/contract/CBOA6VGDWRBWS5SCI74HEJKQKTMRFY6EWO4KGPUIHAMR2VRPJCEIPTPZ), issuer `GCQYJYGH…TE6M` |
| Indexer start ledger | 6440861 (a fresh database; nothing before it is in the books) |
| Payers | three testnet accounts (`muxpay-demo-payer-1` to `-3` in the Stellar CLI keystore; the keys never left it) |

## The three payments (terminal: [`01-three-payments.txt`](terminal/01-three-payments.txt), recording `.cast`)

Payer to a customer's own `W…` address, one SAC `transfer` each. Each row is a payment the API recorded as `confirmed` and attributed to the customer who paid.

| Customer | Amount | Payment | Ledger | Transaction |
|---|---|---|---|---|
| alice | 25 | `01a2aec3-57e4-721a-8df2-cbe87076d6b9` | 6440941 | [`3b4044b2…e315`](https://stellar.expert/explorer/testnet/tx/3b4044b2ba354b6e289325c97189e0c45fa93027277614a3601e53fd9003e315) |
| bob | 40 | `01a2aec3-6a1c-75fb-84d7-4966a4c673b2` | 6440942 | [`85a64517…a03f`](https://stellar.expert/explorer/testnet/tx/85a645174876cfc43661a4cdcbff3265dfaac44379283663007c3c17f9d9a03f) |
| carol | 7.5 | `01a2aec3-7be7-718f-bfe8-09787750c70e` | 6440943 | [`e15a7dc0…3d44`](https://stellar.expert/explorer/testnet/tx/e15a7dc04ff7f2333d8f8abba0b9088e2b6bbbaab3fd70b4a4e4000add093d44) |

The run ends with the vault holding 72.5 MUXUSD by the ledger: 72.5 attributed, 0 unattributed.

## Resilience beats (terminal: [`02-resilience-beats.txt`](terminal/02-resilience-beats.txt))

| Beat | What happened | Transactions |
|---|---|---|
| Unattributed | 1.5 MUXUSD to the plain vault `C…` and 2.5 MUXUSD to a `W…` with an unissued id: two `unattributed` payments, no customer | [`48898434…3182`](https://stellar.expert/explorer/testnet/tx/488984342216ede0f8090ab6c219bb953c5ad987b357225c519f663cc2df3182), [`379320ba…ead6`](https://stellar.expert/explorer/testnet/tx/379320ba26d57c5dcc2a945357a38e2caa553db69ff0b5315146400b33ecead6) |
| Kill and restart | Pay 2, stop the indexer, pay 3 (the API has no payment for it yet), start the indexer. Rows before: raw events 9, payments 5, journals 5, postings 10. After: 11, 7, 7, 14. Two payments added, nothing doubled | [`ee4de837…9d4a`](https://stellar.expert/explorer/testnet/tx/ee4de837b1ac3b3d689c77101ed2e79c8ef7cde11e73a1f91305647a15819d4a), [`948ae464…2bd4`](https://stellar.expert/explorer/testnet/tx/948ae464d1cdd601e5bad68ac5dd868427a58a8a637f69ef4015ce4f083b2bd4) |
| Replay | The indexer's cursor went back to ledger 6440940 and it read forward again to 6441037. Rows before and after: raw events 11, payments 7, journals 7, postings 14. Every payment's content identical | none (reads only) |
| Second tenant | `other-co` asks for the first tenant's customer, its balances, a payment and the vault balances: four times `404`; its own lists are empty | none |

## Webhooks with a signature check ([`terminal/03-restart-beat-with-webhooks.txt`](terminal/03-restart-beat-with-webhooks.txt), [`webhooks/`](webhooks))

A webhook endpoint was registered (`POST /v1/webhook-endpoints`) and the local receiver (`webhook-receiver`) started with its tamper switch **on**, then the restart beat was repeated (two more payments, [`4ceef875…f967`](https://stellar.expert/explorer/testnet/tx/4ceef875fd623d3d09d1e18566b097180ee5dbeac964c40a01a3de0aea49f967) and [`be1d3cb9…d436`](https://stellar.expert/explorer/testnet/tx/be1d3cb94417c81c0ec9e5ef0b0f0e6172fd7690fc53d94ba115184d797cd436)).

- With the switch on, the receiver printed `REJECTED signature:no_matching_signature` three times and answered `401`; the API recorded each as a failed attempt and kept retrying.
- After `POST /__demo/tamper/off`, the retries were `ACCEPTED payment.confirmed …` for both payments (`webhook-receiver.txt`).
- `webhook-deliveries.json` is the API's own delivery log: the first delivery has attempts `401`, `401`, `200`; the second `401`, `200`. Both end `delivered`.

## Time from the ledger to the feed (DM-05)

`scripts/demo/feed.ts` asks the API every 2 seconds ([`04-live-feed.txt`](terminal/04-live-feed.txt)). The ledger close time comes from the RPC's `getTransaction` (second resolution), the feed time from the feed's own clock; both are UTC on the same machine.

| Payment | Ledger closed | Feed line | Gap |
|---|---|---|---|
| alice 25 | 19:52:44 | 19:52:48 | 4 s |
| bob 40 | 19:52:49 | 19:52:52 | 3 s |
| carol 7.5 | 19:52:54 | 19:52:58 | 4 s |
| unattributed 1.5 | 19:53:24 | 19:53:26 | 2 s |
| unattributed 2.5 | 19:53:29 | 19:53:30 | 1 s |
| restart-a 2 (indexer running) | 20:00:34 | 20:00:39 | 5 s |

That is a few seconds in these runs, including the feed's own 2 s polling interval. The payments made while the indexer was stopped show up after it came back (`restart-b`: ledger 20:00:39, feed line 20:00:47), as they should.

## Dashboard in a real browser ([`screenshots/`](screenshots))

Headless Chromium against the Vite dev server (proxying the API), with a read key and with a read, write and admin key. Both are throwaway keys of the demo tenant.

| File | Shows |
|---|---|
| `01-overview-live-feed.png` | overview: payment count, unattributed count, indexer lag, live list |
| `02-payments.png`, `05-customers.png`, `06-customer-balances.png` | the payments list, the customers, a customer's balances |
| `03-payment-detail-evidence.png`, `04-payment-detail-postings.png` | one payment with its chain evidence (transaction, explorer link, ledger, contract event, payer) and its ledger postings, which balance to zero |
| `07-settings-read-only-key-gated.png` | Settings with a read-only key: management is off |
| `08-settings-admin-lists.png`, `09-settings-after-saved-no-secret.png` | Settings with an admin key: the webhook endpoint and the API keys; a new key is shown once and gone after "I have saved it" (checked in the page text, not in a screenshot, so no key is in an image) |

The screenshots show the dashboard as it looked on 2026-12-25 during the run. The dashboard was redrawn afterwards ([the ledger look](../../../CHANGELOG.md)): the data, the routes and the behaviour are the same, the colours and layout are not, so a screenshot will not match what a new checkout shows. Screens in the current look, from a second run on 2026-12-26 with its own transactions, are in [`../dashboard-live/`](../dashboard-live/README.md).

Looking at the dashboard this way found a real bug that no test had caught: the SDK called the browser's `fetch` as a method of its own client, which a browser refuses (`Illegal invocation`), so the dashboard said "Could not reach the API" in a real browser. It is fixed in [PR 206](https://github.com/Astreus-J/muxpay/pull/206) and the shell no longer calls a write session read-only.

## End-to-end automation (QA-04)

[`qa-04-e2e-two-rounds.txt`](qa-04-e2e-two-rounds.txt) is the output of `npm run demo:e2e -- --rounds 2`, run on 2026-12-25 after the package above was captured: two rounds in a row, each on a new empty database, each paying its own seven transfers (the payers' balances moved by exactly 2 x 27, 2 x 43 and 2 x 11.5 MUXUSD), both passed. A first run of the same command also passed, but its second round was not clean (the indexer started five ledgers back and read the first round's payments, so the unattributed beat skipped its sends). That is why the command now starts the indexer at the current ledger and fails when the database holds more or fewer payments than the round paid. The transcript kept here is of the corrected run.

## Tests ([`tests/`](tests))

- `integration-idempotency-replay-matcher.txt`: the API's idempotency, the indexer's replay and recovery (I-05), the payment matcher and the page sink, against a real Postgres: 139 passed, 1 skipped.
- `stellar-package-cap84.txt`: the `@muxpay/stellar` package, which holds the CAP-84 `W…` codec and the SAC event parser: 396 passed, 4 skipped (the skipped ones need the network).

## Honest notes

- **The first attempt of each script failed, and the failures are kept**: [`00-first-attempt-failed.txt`](terminal/00-first-attempt-failed.txt) and [`02a-resilience-first-attempt-failed.txt`](terminal/02a-resilience-first-attempt-failed.txt). The payers had too little MUXUSD left after earlier runs (transactions `9991c7c4…cba6` and `f420175d…edae`, error `resulting balance is not within the allowed range`). The scripts stopped, as designed. Payer 3 then passed MUXUSD to payers 1 and 2 with plain SAC transfers ([`98b3bf94…cc54`](https://stellar.expert/explorer/testnet/tx/98b3bf9461d549a93cbdce5a7e7446105744da9435d88c898c2ccdda6bd3cc54), [`1371af83…ad8c`](https://stellar.expert/explorer/testnet/tx/1371af839d217362571a6f1fd47b895b66d31682898141441d808f1764f9ad8c), [`335ba3d8…8c90`](https://stellar.expert/explorer/testnet/tx/335ba3d83efdeb28802d5e5e60e5e6f37fd6566dc939c7d0bb85ca2f39568c90), [`dc87728a…4fc3`](https://stellar.expert/explorer/testnet/tx/dc87728abc06e710f77a40c6db6b4ba0c2cd7a4757871ba55475f02b3f0d4fc3)). Those are top-ups, not part of the scenario, and they are on-chain.
- **The vault's on-chain balance is higher than the books.** At the end, the vault held 111.9 MUXUSD on chain and the ledger holds 86.5. The ledger is exact for what the indexer saw: the nine payments from ledger 6440861 on sum to 86.5 MUXUSD, and an independent read of the RPC's events gives the same nine transfers and the same sum. The other 25.4 MUXUSD went to the vault in earlier runs on this same testnet vault, before this database existed. Of those, 0.3 MUXUSD are still inside the RPC's event window and 25.1 are older than it, so that part could not be re-checked from events. We do not claim the two numbers are equal; reconciliation with a starting balance is the open P1 item.
- **Timing is measured, not promised.** The gaps above are from one run on one machine; they include the 2 s polling of the feed.
- **The recording is a terminal recording, not a screen video.** `.cast` files are asciicast v2 (play with `asciinema play <file>`); the `.txt` next to each is the same output as text.
- **The stack was local.** Nothing here ran in a hosted environment, and the dashboard was the Vite dev server, not a production build.
