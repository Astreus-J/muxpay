# apps/dashboard

Status: **In progress** — scaffold (D-01) on `develop`; the live feed, customer views and settings arrive with D-03, D-04 and D-06.

Optional read-only React dashboard (P1). See [MVP scope](../../docs/product/mvp-scope.md).

## What is in the scaffold

- **Vite + React 19 + TypeScript (strict) + Tailwind CSS 4**, built as a static bundle in `dist/`.
- **Routing** with React Router: `/` (Overview), `/payments`, `/customers`, `/settings` and a not-found route, all inside one base layout with a skip link, primary navigation, read-only status and a disconnect action. The route pages are deliberate placeholders until D-03, D-04 and D-06.
- **SDK-backed API client** (`src/api/client.ts`): a `DashboardApi` built on `@muxpay/sdk`'s `MuxPay` client, so bearer auth, timeouts, retries and typed errors (`AuthenticationError`, `PermissionError`, `RateLimitError`, ...) match every other SDK consumer. It exposes `verifyReadAccess()`, `listCustomers()` and `listPayments()`; response types live in `src/api/types.ts` and mirror the published API contract until the SDK resource helpers (K-03/K-04) replace them with shared types.
- **Minimal pasted-key connect flow**: the operator pastes a read-scoped key on the first screen. It is verified with a read request before the shell appears, is kept in React memory for the tab only (never localStorage, sessionStorage or cookies), and is never rendered back. D-02 owns the full authentication UX.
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

The development and preview servers proxy `/v1` to `http://127.0.0.1:3000` (`vite.config.ts`), so the API runs unchanged on its default port with no CORS change. Start it with the commands in [apps/api README](../api/README.md) and seed a tenant with a `read`-scoped key (`node dist/cli/seed-tenant.js --name demo --scopes read`). Paste that key into the connect screen.

For a deployed build on a different origin, set `VITE_MUXPAY_API_URL` to the API origin and allow-list the dashboard origin on the API, as required by [API security](../../docs/security/api-security.md); the API enables no CORS by default. Serving the static bundle behind the same origin as the API (reverse proxy) needs neither.

## Layout

```
src/
  api/          DashboardApi over @muxpay/sdk, response types, error messages
  components/   BrandMark, PageHeader, base Layout (nav + shell)
  pages/        Overview, Payments, Customers, Settings, NotFound placeholders
  session/      SessionProvider (memory-only session), ConnectScreen
  testing/      Vitest setup (RTL cleanup, storage reset)
  App.tsx       routes; the connect screen gates the shell
  config.ts     public API base URL resolution
  main.tsx      React entry with BrowserRouter
```

Tests fail if the key is rendered or stored, if connect does not use the SDK with a bearer header, if routing/layout disappears, or if an authentication error echoes the key. `src/api/client.test.ts` checks the SDK request shape; `src/App.test.tsx` covers the connect gate, navigation, disconnect and not-found route.

Related issues: D-01..D-06
