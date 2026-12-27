# The site: landing page and SDK documentation

The project's site is one static folder with two parts. The **landing page** (`index.html`, and `pt-br/index.html` in Portuguese) says what MuxPay is, shows one real payment read from the chain and from the books, the SDK, the testnet run and the limits. The **SDK documentation** (`docs/`) is the manual of `@muxpay/sdk`: a sidebar, a table of contents on each page, code with colours, and the same look. It is plain HTML and CSS, with no script on any page. This folder is not an npm workspace, and there is no build on the host: the documentation pages are generated from `docs/sdk/*.md` and committed (see below).

```bash
python3 -m http.server 8080 --directory apps/landing   # then open http://127.0.0.1:8080
```

Opening `index.html` from the file system works too. Every link inside the folder is relative, so the folder can be served from the root of a host or from a sub-path (GitHub Pages, for example) without a change.

## The documentation site

The Markdown in [`docs/sdk`](../../docs/sdk/README.md) is the source of truth and reads on GitHub too. `scripts/site/build.mjs` turns it into `apps/landing/docs/*/index.html` with a small renderer of its own (no dependency; it knows what `docs/sdk` uses and throws on a link or an anchor that points nowhere):

```bash
npm run build:site    # rewrite apps/landing/docs from docs/sdk
npm run check:site    # what CI runs: the pages match the Markdown, and every link and anchor in the site resolves
```

Change the Markdown, run `npm run build:site`, and commit both. The generated pages say so in their first line, and `.prettierignore` leaves them alone. `docs.css` styles them; `styles.css` is shared with the landing page. The sidebar groups and the order are `PAGES` in `scripts/site/build.mjs`.

The documentation is in two languages. The Portuguese sources are in `docs/sdk/pt-br`, one file for each English page, with the same headings, tables and code in the same order; the build stops if a page is missing in one language, and the pages are generated into `apps/landing/pt-br/docs`. Every page has an EN/PT switch in the top bar that leads to its twin, and the landing page in each language links to the documentation in the same language. The Portuguese is written, not translated word for word. Change both languages together.

## Two languages

The page exists in English (`index.html`, the source of truth) and in Brazilian Portuguese (`pt-br/index.html`). The reader switches with the `EN` / `PT` control in the header, which is a plain link to the other page, so it needs no script and works from the file system too. The Portuguese is written for a Brazilian developer, not translated word for word: code, identifiers, routes, error codes and numbers stay as they are, and terms Brazilian developers use in English (webhook, vault, SDK, endpoint) stay in English.

## Deploying to Vercel

The folder is ready to be a Vercel project of its own: `vercel.json` says there is no framework and no build, and sets the security headers (a strict Content-Security-Policy, `nosniff`, no framing). One script does the whole job and checks the result:

```bash
scripts/deploy-landing.sh --dry-run   # every local check, and what would run; sends nothing
scripts/deploy-landing.sh             # a preview deployment, with a URL of its own
scripts/deploy-landing.sh --prod      # the project's public domain
```

Sign in once, in your own terminal, with `npx vercel@69.10.0 login` (or export `VERCEL_TOKEN`, which the script never prints or stores). The first real run creates the project `muxpay-landing` on your account; `VERCEL_PROJECT` and `VERCEL_SCOPE` (a team) change that, and `VERCEL_ORG_ID` with `VERCEL_PROJECT_ID` use an existing project as it is. The script runs `scripts/check-landing.mjs` first (links, anchors, ids in both languages, nothing loaded from another host), then deploys, then asks the new URL for both pages, the stylesheet, the image and the headers. A preview URL on Vercel is protected by default: the script then says so instead of failing, and you look at it in a browser signed in to Vercel.

### Deploying from the Git integration

When the Vercel project is connected to the GitHub repository, Vercel builds from the repository root unless the project's Root Directory says otherwise. The repository root is a monorepo (API, dashboard, SDK), and a build there fails. So the root has a `vercel.json` of its own: no framework, no install, no build, and `"outputDirectory": "apps/landing"`. With the Root Directory empty, the site deploys as it is. With the Root Directory set to `apps/landing`, Vercel reads `apps/landing/vercel.json` instead, which has the same headers. Both work; `scripts/check-landing.mjs` fails if the two files disagree on the headers or if the root one stops pointing at `apps/landing`.

Do not set the Root Directory to `apps/landing` in the dashboard and also use `scripts/deploy-landing.sh` on the same project: the script uploads the folder itself, so the path would be taken twice.

`scripts/check-landing.mjs` also runs on its own (`node scripts/check-landing.mjs`) and needs no network.

## What is in it

| File | What |
|---|---|
| `index.html` | the page, in English |
| `pt-br/index.html` | the same page in Brazilian Portuguese, sharing the stylesheet, the favicon and the image |
| `docs/` | the SDK documentation pages, generated from `docs/sdk` by `scripts/site/build.mjs` (committed, not edited by hand) |
| `docs.css` | the documentation layout: sidebar, table of contents, code, tables, notes |
| `styles.css` | the look of the dashboard in the pitch deck's colours (deep blue-black ground, gold and cyan, ruled lines, serif headings), written as plain CSS |
| `favicon.ico`, `favicon.png`, `apple-touch-icon.png` | the browser and home-screen icons, cut from the logo |
| `vercel.json` | the Vercel project settings when the Root Directory is `apps/landing`, or when the script deploys the folder: no build, and the security headers (the repository root has a twin for a Git-connected project with an empty Root Directory) |
| `assets/logo-128.png`, `assets/logo-256.png` | the logo at the sizes the pages use (the header, the README); the full-size file is [`docs/brand/muxpay-logo.png`](../../docs/brand/muxpay-logo.png) |
| `assets/overview.png` | a capture of the dashboard from the testnet run of 2026-12-26, copied from [`docs/demo/dashboard-live/`](../../docs/demo/dashboard-live/README.md) |

## Rules for the text

The page says what the repository can back up, and its README and [competitive positioning](../../docs/product/competitive-positioning.md) are the source. Keep it that way when you edit:

- Testnet only, not audited, release v0.1.3. No "production-ready", "mainnet-ready" or "audited".
- No "first" and no "only". Payers are programmatic ones (the `stellar` CLI and `@stellar/stellar-sdk` 17.3.0 or later); no wallet support is claimed.
- The alice figures in "One transfer, read twice" are from the run of 2026-12-26: payment `01a2b28b-41f4-752c-975f-6fca2ec2482c`, transaction `1d338655…4f44`, ledger 6453628. If the run changes, change them together.
- The SDK snippets are adapted from the [quickstart](../../docs/sdk/quickstart.md), which a test runs against the built package; if the SDK's calls change, so do they.

- Both languages change together: same sections, same `id`s, same links, same figures. A change to one page is a change to the other, in the same pull request.
- The two links to the quickstart, the demo runs and the positioning note point at documents that are in English; the Portuguese page says so in the sentence that links them.

Nothing here is published until someone runs the deploy script with the signed-in account of the person who owns the site.
