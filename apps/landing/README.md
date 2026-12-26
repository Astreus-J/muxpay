# Landing page

The project's page: what MuxPay is, one real payment read from the chain and from the books, the SDK, the testnet run and the limits. It is plain HTML and CSS. There is no build, no package and no script, so this folder is not an npm workspace and nothing in CI builds it.

```bash
python3 -m http.server 8080 --directory apps/landing   # then open http://127.0.0.1:8080
```

Opening `index.html` from the file system works too. Every link inside the folder is relative, so the folder can be served from the root of a host or from a sub-path (GitHub Pages, for example) without a change.

## What is in it

| File | What |
|---|---|
| `index.html` | the page |
| `styles.css` | the look of the dashboard (paper, ink, ruled lines, serif headings), written as plain CSS |
| `favicon.svg` | the mark |
| `assets/overview.png` | a capture of the dashboard from the testnet run of 2026-12-26, copied from [`docs/demo/dashboard-live/`](../../docs/demo/dashboard-live/README.md) |

## Rules for the text

The page says what the repository can back up, and its README and [competitive positioning](../../docs/product/competitive-positioning.md) are the source. Keep it that way when you edit:

- Testnet only, not audited, v0.1.0 release candidate. No "production-ready", "mainnet-ready" or "audited".
- No "first" and no "only". Payers are programmatic ones (the `stellar` CLI and `@stellar/stellar-sdk` 17.3.0 or later); no wallet support is claimed.
- The alice figures in "One transfer, read twice" are from the run of 2026-12-26: payment `01a2b28b-41f4-752c-975f-6fca2ec2482c`, transaction `1d338655…4f44`, ledger 6453628. If the run changes, change them together.
- The SDK snippets are adapted from the [quickstart](../../docs/sdk/quickstart.md), which a test runs against the built package; if the SDK's calls change, so do they.

Nothing here is published. Putting it on a host is a separate decision.
