# Dashboard screenshots, light ledger look (live testnet run, 2026-12-26)

These are screenshots of the dashboard after the ledger redesign, reading a **real run of the demo scenario on Stellar testnet**. The screenshots in [`../evidence/screenshots/`](../evidence/screenshots) are of the earlier run (2026-12-25) and predate the redesign; the data and the behaviour are the same, the colours and layout are not. Nothing here replaces that package: its transaction hashes and recordings belong to that run.

> **Colours changed afterwards.** On 2026-12-27 the dashboard took the colours of the pitch deck (a dark ground with gold and cyan). The layout, the data and the behaviour in these screenshots are the same; the colours are not, so a new checkout looks darker than these captures. They will be replaced by a new live run.

## What ran

On 2026-12-26, on an empty database (Postgres 17 and Redis 7 in two throwaway containers, the API, the indexer and the worker started from `apps/api/dist`, the indexer starting at the ledger the node was at):

1. `node scripts/demo/setup.ts`: tenant, asset, vault, three customers and their destinations.
2. `node scripts/demo/run.ts`: alice 25, bob 40 and carol 7.5 MUXUSD.
3. `node scripts/demo/resilience.ts`: two transfers nobody could attribute (1.5 and 2.5), the indexer stopped and restarted around two payments (2 and 3), the replay and the tenant isolation check. All beats passed.

That is seven transfers from the three demo payers, plus one top-up of 30 MUXUSD from the demo issuer to payer 2 beforehand, because its balance (14) did not cover the 43 the scenario takes from it. The output of the three commands is in [`run-2026-12-26.txt`](run-2026-12-26.txt). Transactions to check on an explorer (`https://stellar.expert/explorer/testnet/tx/<hash>`):

| Payment | Transaction |
|---|---|
| alice, 25 | `1d338655601d5f52ac12bce7ad6d3fbbb0ca002ce112eac05502d252726f4f44` |
| bob, 40 | `9dda5f873196da636b2809d88e994a6d6ab3d7b756a22d0c9805cc9e33f47249` |
| carol, 7.5 | `3d97b1c86af438d5d118381699ca7b933e09d718fc7bb71b8f571aa380ed653f` |
| unattributed, 1.5 (plain vault address) | `9d26269b95049362cfda61ff0e3824a0e1be9c1b87dd13ae6ef6c809c094957d` |
| unattributed, 2.5 (unissued `W…` id) | `fcc385d0aedbf6aeae7d65504f761dfa32f853c719710ba65012d4cee5c41ad8` |
| restart-b, 3 (made while the indexer was down) | `fe9dfde4c48a95f8ac0f9c583f89cc34b0aa7f4101f9c7344310abfec71a80e7` |

The seventh transfer, restart-a (2 MUXUSD, ends in `…9890` in the screenshots), is not in that output with its hash; it is on the payment's page in the dashboard.

## What the screenshots show, and do not

They were taken with headless Chromium over the DevTools protocol against the Vite dev server (proxying the API), 1440 px wide (390 px for the phone one), with a read-only key and, for Settings, with the tenant's read, write and admin key. Both were throwaway keys of that database, which was dropped afterwards. The key typed in does not appear in any image, but the Settings page lists the first characters of each key, as it does for any user, and those two keys no longer exist.

The vault's on-chain balance is higher than this database's books (this database started empty; the vault was paid before), the same caveat as in the earlier evidence. The database here holds 7 payments, 5 confirmed and 2 unattributed, and the dashboard says so. No webhook endpoint was registered in this run, so the Settings screenshot shows none.

| File | Shows |
|---|---|
| [`01-connect.png`](01-connect.png) | the sign-in screen |
| [`02-overview.png`](02-overview.png) | overview: the four figures and the live list |
| [`03-payments.png`](03-payments.png) | the payments list |
| [`04-payment-detail.png`](04-payment-detail.png) | alice's 25 MUXUSD: chain evidence and ledger postings, which balance to zero |
| [`05-payment-detail-unattributed.png`](05-payment-detail-unattributed.png) | the 1.5 MUXUSD sent to the plain vault address: no customer, booked to the unattributed pool |
| [`06-customers.png`](06-customers.png), [`07-customer-detail.png`](07-customer-detail.png) | the customers, and alice's balance, destination and history |
| [`08-settings.png`](08-settings.png) | Settings with a key that can write: the warning, webhook endpoints, API keys |
| [`09-overview-phone.png`](09-overview-phone.png) | the overview at phone width |
