# Indexer volume: what the in-process matcher can take

Status: measured 2026-12-24 (QA-07, hypothesis H-02 of [technical-validation](technical-validation.md)). Three runs, kept as [run 1](measurements/qa-07-indexer-volume-run1.json), [run 2](measurements/qa-07-indexer-volume-run2.json) and [run 3](measurements/qa-07-indexer-volume-run3.json); the numbers below come from those files and nowhere else. Runs 1 and 2 were made with an earlier version of the harness whose `nodeCpuMs` also counted the making of the events; run 3 counts only the sink, and is the only run quoted for CPU.

## What was measured

Synthetic ledgers go through the real `PostgresPageSink` and the real `PaymentMatcher` against a real Postgres 17, the way a page from the node would: the raw events are stored, every event is matched, the payment, its journal with two postings and its webhook event and delivery are written, and the cursor moves, in one transaction per page. The events are real XDR and go through the real parser. A world has 5 tenants with one verified vault each, 200 destinations per vault and one subscribed webhook endpoint per tenant. Every scenario has a database of its own.

Not measured: getting the events from the node (E-03 and E-05 measured that), delivering the webhooks (W-05), the API, and a Postgres on its own machine. Making the events happens between pages and is not timed.

How to repeat it: `VOLUME_REPORT=<file> npm run test:volume` (see [conventions](../development/conventions.md#volume-tests)); the generator is `apps/api/src/testing/synthetic-load.ts` and the harness `apps/api/src/testing/indexer-volume.ts`.

## The machine, and why the numbers are a range

All runs: 12th Gen Intel(R) Core(TM) i3-1215U, 8 threads, 11.4 GB, Node v22.23.5, Postgres 17 (embedded-postgres 17.5.0-beta.15) **on the same laptop**, which was not otherwise idle. This is not production hardware and not CI hardware. The runs were made at 15:08, 16:14 and 16:20 UTC on the same code and the same deterministic data, and the speed rose from one to the next by more than 2 times in some scenarios; the cause was not isolated. Every figure below is therefore given as "run 1 / run 2 / run 3", and the honest reading is the range, not any one of them. What does not vary is the work per payment (the number of queries), because the data is deterministic.

## Throughput

| Scenario | Events | Payments | Page limit | Pages | Events per second | Seconds | Time in queries | Queries per payment |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `ignored-only` | 10,000 | 0 | 1,000 | 10 | 1,644 / 2,774 / 3,029 | 6.1 / 3.6 / 3.3 | 53% / 54% / 53% | n/a |
| `payments-only` | 1,000 | 1,000 | 1,000 | 1 | 46 / 66 / 101 | 21.9 / 15.2 / 9.9 | 51% / 53% / 56% | 7.0 |
| `default-mix` | 3,000 | 2,100 | 1,000 | 3 | 68 / 115 / 160 | 44.3 / 26.0 / 18.8 | 52% / 55% / 58% | 7.0 |
| `page-100` | 1,000 | 700 | 100 | 10 | 64 / 118 / 159 | 15.7 / 8.5 / 6.3 | 52% / 56% / 59% | 7.2 |
| `page-500` | 1,000 | 700 | 500 | 2 | 66 / 123 / 166 | 15.3 / 8.2 / 6.0 | 52% / 56% / 59% | 7.0 |

- `ignored-only`: every event goes to a wallet that is not a vault. They are stored in `raw_events` and matched to nothing.
- `payments-only`: every event is a payment for a known customer.
- `default-mix`: 60% known customers, 5% unknown mux ids, 5% plain transfers to a vault, 30% other wallets, pages of the API's default `INDEXER_PAGE_LIMIT` (1,000).
- `page-100` and `page-500`: the default mix with other page sizes.
- "Time in queries" is the sum of the durations Prisma reports for each query, as a share of the time the sink took. It includes the round trip to the database, so it is not the time Postgres spent executing. The rest is work in Node: building the queries, reading the rows, parsing the events.

## Memory and page time

| Scenario | RSS peak (MB) | Heap peak (MB) | Median page (s) | Slowest page (s) |
|---|---:|---:|---:|---:|
| `ignored-only` | 261 / 268.8 / 281.9 | 87.3 / 97.1 / 87.6 | 0.5 / 0.3 / 0.3 | 1.0 / 0.7 / 0.6 |
| `payments-only` | 350.6 / 315 / 379.6 | 156.4 / 117.4 / 156.6 | 21.9 / 15.2 / 9.9 | 21.9 / 15.2 / 9.9 |
| `default-mix` | 423.4 / 443.7 / 452.6 | 227.4 / 232.2 / 228.3 | 15.0 / 8.6 / 6.1 | 15.1 / 9.0 / 6.7 |
| `page-100` | 431.1 / 439.6 / 478.3 | 233.9 / 137.8 / 239.9 | 1.5 / 0.9 / 0.6 | 2.0 / 0.9 / 0.7 |
| `page-500` | 439 / 440.3 / 476.6 | 139.9 / 174 / 135.1 | 8.3 / 4.1 / 3.1 | 8.3 / 4.1 / 3.1 |

The process peaked between 261 and 478 MB of RSS and 87 and 240 MB of heap. The scenarios of a run share one Node process, so the RSS of a later scenario starts from what the earlier ones left (`rssAtStart` in the JSON); the figures show that nothing here comes near the memory of a small server, not how memory grows with volume.

## What the numbers say

1. **The cost is the payments, not the events.** Events that match nothing ran at 1,644 / 2,774 / 3,029 events per second. A payment costs 7.0 queries (7.01 in `payments-only` in every run) and `payments-only` booked 46 / 66 / 101 payments per second.
2. **Payments are booked one at a time.** The matcher inserts the payments of a page in one statement, then awaits `postPayment` for each in turn (`payment-matcher.ts`), so every payment's journal and postings are a series of queries one after another. In run 3 Node's CPU was 83% of the sink's time in `payments-only`, 64% in `default-mix` and 71% in `ignored-only`, and about half the time was in queries. I did not profile where that CPU goes (query building, row mapping or parsing), so this report does not say.
3. **The page size does not change the rate.** `page-100`, `page-500` and `default-mix` ran at 64 / 118 / 159, 66 / 123 / 166 and 68 / 115 / 160 events per second: within each run they are within about 10% of one another, while the runs differ among themselves by much more. A page's size sets how long its transaction stays open, not how fast the indexer is.
4. **A page of 10,000 events sits on the edge of the sink's 60-second transaction timeout.** `oversized-page` sent one page of 10,000 events (about 7,000 payments) with the default mix. Outcome in the three runs: rolled back / rolled back / committed. The scenario took 61.1 / 60.6 / 60.4 s counting the seeding. When it timed out, the transaction was rolled back whole (afterwards 0 raw events and 0 payments in the database), which is what makes a retry safe. A retry reads the same page from the same cursor (`new-events-handler.ts`: "the loop reads the same page again after a wait"), so on a machine too slow for the page the indexer would not get past that cursor. `INDEXER_PAGE_LIMIT` allows 10,000; the default is 1,000, whose pages took 15 / 9 / 6 s at the median in `default-mix` (about 700 payments each).

## What it means for the product (derived from the numbers above, not measured separately)

- **Headroom against real traffic.** VF-31 measured 15,193 `transfer` events in an hour of the mainnet USDC SAC: 4.2 a second on average, with 21.1 a ledger on average, 64 at the 95th percentile and 225 at most in a non-empty ledger. If every one of those events were a payment for a registered vault, the slowest run's 46 payments per second would still be about 11 times that average, and a 225-event ledger would be about 5 seconds of work at that rate. Real traffic to one operator's vaults is a share of the asset's.
- **Where the limit is.** On this laptop, in-process matching tops out at 46 to 101 payments per second. The cost is the 7 queries per payment issued one after another; lowering it means booking the payments of a page together (fewer queries per page), not adding processes, because the stream has one writer by design (I-02). That change is not part of this issue.
- **Page limit.** At 46 payments per second, 60 seconds are 2,760 payments, so the default of 1,000 events (at most 1,000 payments) keeps a margin of about 2.8 times on the slowest run here. Raising `INDEXER_PAGE_LIMIT` toward 10,000 removes that margin, as `oversized-page` shows. Treat the default as the safe value until payments are booked in bulk.

## Limits of this measurement

- One laptop, Postgres on the same machine, three runs that differ by more than 2 times; no confidence interval is claimed.
- One asset, five vaults, 1,000 destinations: a much larger registry would add to what a page reads and is not covered.
- Webhook delivery, the API and the dashboard were not running; in production they compete for the same database.
- Each scenario ran 1 to 10 pages, so the page-time figures are few samples.
