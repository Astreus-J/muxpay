# apps/dashboard

Status: **In progress** — scaffold (D-01), pasted-key authentication (D-02), the live overview and payment feed (D-03) and the customer views (D-04) the payment detail (D-05) and the integration settings (D-06).

Optional React dashboard (P1). It reads by default; with a key that has the read, write and admin scopes, Settings manages webhook endpoints and API keys. See [MVP scope](../../docs/product/mvp-scope.md).

## What is in the scaffold

- **Vite + React 19 + TypeScript (strict) + Tailwind CSS 4**, built as a static bundle in `dist/`.
- **Routing** with React Router: `/` (Overview), `/payments`, `/customers`, `/settings` and a not-found route, all inside one base layout with a skip link, primary navigation, read-only status and a disconnect action. The route pages are deliberate placeholders until D-03, D-04 and D-06.
- **SDK-backed API client** (`src/api/client.ts`): a `DashboardApi` built on `@muxpay/sdk`'s `MuxPay` client, so bearer auth, timeouts, retries and typed errors (`AuthenticationError`, `PermissionError`, `RateLimitError`, ...) match every other SDK consumer. It exposes `verifyReadAccess()` (reads `GET /v1/api-keys/current` and returns the key's scopes), `listCustomers()` and `listPayments()`; response types live in `src/api/types.ts` and mirror the published API contract until the SDK resource helpers (K-03/K-04) replace them with shared types.
- **Pasted-key authentication (D-02)**: the operator pastes a read-scoped key on the first screen. It is verified with `GET /v1/api-keys/current` before the shell appears, is kept in React memory for the tab only (never localStorage, sessionStorage or cookies), and is never rendered back. Refreshing the page or **Disconnect** drops it, so the key has to be pasted again. A key with the `write` or `admin` scope is accepted but marked "Key can write" and warned about on every page until it is disconnected; an answer without scopes is refused rather than assumed read-only.

- **Live overview and payment feed (D-03)**: the overview shows three cards — payments, unattributed payments and the indexer's lag from the public `GET /health/ready` probe — and the ten newest payments; `/payments` lists them all, newest first. The API lists payments oldest first, so the first poll reads every page and later polls ask only from the newest `occurredAt` already held (`PaymentHistory`), skipping ids they hold; a status that changes after a payment was read (a manual reversal) shows on the next page load. Each row has a status badge (`confirmed`, `unattributed`, `reversed`), the amount in the asset's code and decimals (exact, with `BigInt`), the customer and a link to the transaction on stellar.expert for the vault's network; payments that arrived since the last poll are marked **New**. Polling (`src/payments/usePolling.ts`) runs every 3 seconds, never two requests at once, backs off to 30 seconds while the tab is hidden and polls at once when it is shown again; a failed poll keeps the last answer on screen and says it is retrying. One keyed request a poll (more only when a page fills) stays well under the default 120 per minute per key.
- **Settings (D-06)**: `/settings` shows the session. With a key that has `read`, `write` and `admin` (`canManage`), it also shows two panels; with any other key it says which scopes are missing and asks the API for neither list. **Webhook endpoints**: the list (address, events, status), an **Add endpoint** form (address and event types; the type list is checked against the SDK's type at build time), **Rotate secret** and **Disable**. **API keys**: the list by public prefix (scopes, dates, status, the one this session uses marked), a **Create key** form (scopes, lifetime of 30 days, 90 days, 1 year or none) and **Revoke**, which is disabled for the key in use because the API refuses that too. Rotate, disable and revoke need a second click. A signing secret or a new key comes only in the answer to the call that made it, is shown once in a box that says so, and is dropped by **I have saved it** or by leaving the page; the page never writes it to storage or the address, and no list carries it. A refusal says what the key lacks (management allows 10 calls a minute per key). Because such a key is powerful, the "This key can change data" warning stays on every page.
- **Payment detail (D-05)**: every amount in the feed, the payments page and a customer's history opens `/payments/:id`. The page shows the chain evidence (transaction hash with an **Open on the explorer** link when the vault's network is known, ledger, contract event id, time, sender, credited customer, destination, vault) and the ledger postings from `GET /v1/payments/{id}/postings`: one block per journal (the payment's own, then a reversal's or an adjustment's), each posting with its account, a signed amount (positive debits, negative credits) and a line that says whether the journal adds up to zero. The sum is checked in the browser with `BigInt` only to tell you; amounts are not recomputed. An unknown id, or another tenant's, shows "No payment with this id for this key's tenant." The id goes into the path encoded.
- **Customers (D-04)**: `/customers` lists the tenant's customers, 50 at a time with **Load more customers**, each opening `/customers/:id`. The detail page shows the customer's balances exactly as `GET /v1/customers/{id}/balances` returns them (from the ledger; the figure in base units next to the one in the asset's code and decimals, converted with `BigInt`, never summed or recomputed in the browser), its destinations with the full `W...` address, label, mux id and vault, and its payment history newest first with the same rows as the feed (every page read, the newest 200 kept, with the total). Reads go through the SDK's `customers.get` and `destinations.list` iterator; balances and payments use its HTTP client until the payment resources (K-04) are released. An unknown id, or another tenant's, says so.

### Demo-grade authentication

This is enough for a hackathon demo and not more: there is no user login, no server-side session and no way to revoke a browser's copy of a key other than revoking the key itself. The key sits in the page's JavaScript memory, so any script running on the page (an extension, an injected dependency) can read it, and nothing stops an operator from pasting a key that can write: the dashboard only warns. Use a dedicated `read`-only key with an expiry, serve the dashboard over TLS, and revoke the key after the demo. A production dashboard needs real user authentication and short-lived, server-issued credentials.

- **No bundled secrets**: only `VITE_MUXPAY_API_URL` is read from the public build environment (`src/config.ts`); the API key always comes from the operator at runtime. Never put keys or secrets in `VITE_*` variables, because Vite inlines them into the public JavaScript.

## Running locally

From the repository root:

```bash
npm ci
npm run build:packages                      # the dashboard imports @muxpay/sdk by package name
npm run build -w @muxpay/dashboard           # typecheck + production build into apps/dashboard/dist
npm test -- --project @muxpay/dashboard      # unit tests (Vitest + jsdom)
npm run typecheck -w @muxpay/dashboard
npm run dev -w @muxpay/dashboard             # Vite dev server on http://localhost:5173
```

The development and preview servers proxy `/v1` and `/health` to `http://127.0.0.1:3000` (`vite.config.ts`), so the API runs unchanged on its default port with no CORS change. Start it with the commands in [apps/api README](../api/README.md) and seed a tenant with a `read`-scoped key (`node dist/cli/seed-tenant.js --name demo --scopes read`). Paste that key into the connect screen.

For a deployed build on a different origin, set `VITE_MUXPAY_API_URL` to the API origin and allow-list the dashboard origin on the API, as required by [API security](../../docs/security/api-security.md); the API enables no CORS by default. Serving the static bundle behind the same origin as the API (reverse proxy) needs neither.

## Layout

```
src/
  api/          DashboardApi over @muxpay/sdk, response types, error messages
  components/   BrandMark, PageHeader, base Layout (nav + shell)
  pages/        Overview (cards + latest payments), Payments (live feed), PaymentDetail (evidence, postings), Customers (list), CustomerDetail (balances, destinations, history), Settings (session, webhook endpoints, API keys), NotFound
  settings/     WebhookEndpointsPanel, ApiKeysPanel, SecretOnce (a secret shown once), ConfirmButton (two-step actions)
  payments/     polling hook, feed data hooks, PaymentFeed, amount and explorer-link formatting
  session/      SessionProvider (memory-only session), ConnectScreen
  testing/      Vitest setup (RTL cleanup, storage reset)
  App.tsx       routes; the connect screen gates the shell
  config.ts     public API base URL resolution
  main.tsx      React entry with BrowserRouter
```

Tests fail if the key is rendered or stored, if connect does not use the SDK with a bearer header, if routing/layout disappears, or if an authentication error echoes the key. `src/api/client.test.ts` checks the SDK request shape; `src/pages/SettingsPage.test.tsx` covers the scope gate, once-only secrets (shown, dropped, not back after leaving the page), the two-step actions, the key in use that cannot be revoked and the refusals; `src/App.test.tsx` covers the connect gate, navigation, disconnect, not-found route, the write-key warning, a new payment appearing on the overview without a refresh, a customer opened from the list with its balances equal to the API's (an amount above 2^53 included), destinations and payments; `src/payments/` tests the polling cadence with fake timers, the feed rows and the amount formatting.

Related issues: D-01..D-06
