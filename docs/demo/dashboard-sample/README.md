# Dashboard screenshots, current look (sample data)

These are screenshots of the dashboard as it looks after the ledger redesign. **They are not testnet evidence.** The data behind them is invented: a throwaway local server answered the dashboard's API calls with a handful of made-up payments, customers, webhook endpoints and API keys, so the screens could be drawn without a database, an indexer or a funded vault. The transaction hashes are repeated bytes and the customers are fictional. The vault and asset identifiers are the real testnet ones from the demo, and the amounts (27, 43, 11.5, 5, 1.25 and 10 MUXUSD) are in the range the demo pays, but no transfer here happened.

The captures of the real demo run, with transaction hashes to check on an explorer, are in [`../evidence/`](../evidence/README.md). Those predate this look; the data and behaviour are the same, the colours and layout are not.

Taken on 2026-12-25 with the Chromium that ships on the development machine, driven over the DevTools protocol against the Vite dev server (`npm run dev -w @muxpay/dashboard`), at 1440 px wide (390 px for the phone one). The keys typed in were placeholders for the sample server, not keys of any tenant, and none appears in an image.

| File | Shows |
|---|---|
| [`01-connect.png`](01-connect.png) | the sign-in screen |
| [`02-overview.png`](02-overview.png) | overview: the four figures and the live list, read-only session |
| [`03-payments.png`](03-payments.png) | the payments list |
| [`04-payment-detail.png`](04-payment-detail.png) | one payment: chain evidence and the ledger postings, which balance to zero |
| [`05-customers.png`](05-customers.png), [`06-customer-detail.png`](06-customer-detail.png) | the customers and one customer's balances and history |
| [`07-settings.png`](07-settings.png) | Settings with a key that can write: the warning, webhook endpoints and API keys |
| [`08-overview-phone.png`](08-overview-phone.png) | the overview at phone width |
