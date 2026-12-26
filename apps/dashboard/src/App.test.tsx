import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.js";

const KEY = `mpk_0123456789ab_${"a".repeat(64)}`;
const KEY_ID = "01890000-0000-7000-8000-0000000000aa";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function keyResponse(scopes: readonly string[] = ["read"]): Response {
  return jsonResponse({ id: KEY_ID, scopes });
}

const ASSET_ID = "01890000-0000-7000-8000-0000000000a1";
const VAULT_ID = "01890000-0000-7000-8000-0000000000f1";

/** What the API holds for the pages behind the gate; tests change it between polls. */
let feedPayments: unknown[] = [];
/** What the readiness probe answers; `null` makes it fail. */
let healthBody: unknown = { status: "ok", checks: {}, indexer: { health: "ok", lagLedgers: 3, lastLedger: 1200, latestLedger: 1203, reasons: [] } };
let feedCustomers: { id: string; externalId: string | null; name: string | null; metadata: object; createdAt: string }[] = [];
let feedBalances: { assetId: string; amount: string }[] = [];
let feedPostings: unknown = { paymentId: "", journals: [] };
const CUSTOMER_PAGE = 2;

/** Answers by URL after the first call, so pages that poll get a fresh, readable body every time. */
function routed(url: string): Response {
  if (url.endsWith("/v1/api-keys/current")) return keyResponse();
  if (url.endsWith("/health/ready")) return healthBody === null ? new Response("down", { status: 500 }) : jsonResponse(healthBody);
  const customer = /\/v1\/customers\/([^/?]+)(\/balances)?$/.exec(url);
  if (customer !== null) {
    const found = feedCustomers.find((item) => item.id === customer[1]);
    if (found === undefined)
      return jsonResponse({ type: "about:blank", title: "Not Found", status: 404, code: "not_found", detail: "Customer not found." }, 404);
    return jsonResponse(customer[2] === undefined ? found : { customerId: found.id, balances: feedBalances });
  }
  if (url.includes("/v1/customers")) {
    const start = Number(new URL(url).searchParams.get("cursor") ?? "0");
    const data = feedCustomers.slice(start, start + CUSTOMER_PAGE);
    return jsonResponse({ data, nextCursor: start + CUSTOMER_PAGE < feedCustomers.length ? String(start + CUSTOMER_PAGE) : null });
  }
  if (url.includes("/v1/destinations")) {
    const customerId = new URL(url).searchParams.get("customerId");
    const data =
      customerId === null
        ? []
        : [
            {
              id: "01890000-0000-7000-8000-0000000000d1",
              customerId,
              vaultId: VAULT_ID,
              muxId: "1001",
              wAddress: `W${"Q".repeat(68)}`,
              label: "main",
              createdAt: "2026-12-24T10:00:00.000Z",
            },
          ];
    return jsonResponse({ data, nextCursor: null });
  }
  if (url.includes("/v1/assets")) {
    return jsonResponse({
      data: [{ id: ASSET_ID, network: "testnet", sacContractId: `C${"A".repeat(55)}`, code: "MUXUSD", issuer: `G${"B".repeat(55)}`, decimals: 7 }],
      nextCursor: null,
    });
  }
  if (url.includes("/v1/vaults")) {
    return jsonResponse({ data: [{ id: VAULT_ID, network: "testnet", contractId: `C${"V".repeat(55)}`, status: "verified" }], nextCursor: null });
  }
  const one = /\/v1\/payments\/([^/?]+)(\/postings)?$/.exec(url);
  if (one !== null) {
    const found = feedPayments.find((item) => (item as { id: string }).id === decodeURIComponent(one[1] ?? ""));
    if (found === undefined)
      return jsonResponse({ type: "about:blank", title: "Not Found", status: 404, code: "not_found", detail: "Payment not found." }, 404);
    return jsonResponse(one[2] === undefined ? found : feedPostings);
  }
  if (url.includes("/v1/payments")) {
    const customerId = new URL(url).searchParams.get("customerId");
    const data = feedPayments.filter(
      (item) =>
        (!url.includes("status=unattributed") || (item as { status: string }).status === "unattributed") &&
        (customerId === null || (item as { customerId: string | null }).customerId === customerId),
    );
    return jsonResponse({ data, nextCursor: null });
  }
  return jsonResponse({ data: [], nextCursor: null });
}

/** The first call (the key check) gets `response`; every later call is answered by `routed`. */
function stubFetch(response: Response = keyResponse()): ReturnType<typeof vi.fn> {
  let first = true;
  const fetchMock = vi.fn((input: string): Promise<Response> => {
    if (!first) return Promise.resolve(routed(input));
    first = false;
    return Promise.resolve(response);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function renderApp(initialPath = "/"): void {
  render(
    <MemoryRouter initialEntries={[initialPath]}>
      <App />
    </MemoryRouter>,
  );
}

async function submitKey(): Promise<void> {
  fireEvent.change(screen.getByLabelText("Read-only API key"), { target: { value: KEY } });
  fireEvent.click(screen.getByRole("button", { name: "Connect" }));
  await waitFor(() => {
    expect(screen.queryByRole("heading", { name: "Connect to your tenant" })).toBeNull();
  });
}

async function connect(): Promise<void> {
  await submitKey();
  await screen.findByRole("heading", { level: 1, name: "Overview" });
}

beforeEach(() => {
  feedPayments = [];
  healthBody = { status: "ok", checks: {}, indexer: { health: "ok", lagLedgers: 3, lastLedger: 1200, latestLedger: 1203, reasons: [] } };
  feedCustomers = [];
  feedBalances = [];
  feedPostings = { paymentId: "", journals: [] };
});

describe("dashboard scaffold", () => {
  it("opens on the connect screen and shows no navigation before a key is verified", () => {
    const fetchMock = stubFetch();
    renderApp();

    expect(screen.getByRole("heading", { name: "Connect to your tenant" })).toBeTruthy();
    expect(screen.getByLabelText("Read-only API key").getAttribute("type")).toBe("password");
    expect(screen.queryByRole("navigation", { name: "Primary" })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("verifies a pasted key through the SDK, renders the base layout and never renders or stores the key", async () => {
    const fetchMock = stubFetch();
    renderApp();

    await connect();

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toMatch(/\/v1\/api-keys\/current$/);
    expect(init.method).toBe("GET");
    expect(init.headers).toMatchObject({ Authorization: `Bearer ${KEY}` });
    expect(screen.getByRole("navigation", { name: "Primary" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Overview" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Payments" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Customers" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Settings" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1, name: "Overview" })).toBeTruthy();
    expect(screen.getByText("Read-only session")).toBeTruthy();
    expect(document.body.textContent ?? "").not.toContain(KEY);
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });

  it("navigates between placeholder routes and disconnect returns to the connect screen", async () => {
    stubFetch();
    renderApp();
    await connect();

    fireEvent.click(screen.getByRole("link", { name: "Payments" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Payments" })).toBeTruthy();
    expect(await screen.findByText("No payments yet. New ones appear here within a few seconds.")).toBeTruthy();

    fireEvent.click(screen.getByRole("link", { name: "Customers" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Customers" })).toBeTruthy();
    expect(await screen.findByText("No customers yet.")).toBeTruthy();

    fireEvent.click(screen.getByRole("link", { name: "Settings" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Settings" })).toBeTruthy();
    expect(screen.getByText("Memory only")).toBeTruthy();

    fireEvent.click(screen.getAllByRole("button", { name: "Disconnect" })[0] as HTMLElement);

    expect(await screen.findByRole("heading", { name: "Connect to your tenant" })).toBeTruthy();
    expect(screen.queryByRole("navigation", { name: "Primary" })).toBeNull();
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });

  it("shows the not-found page for an unknown route after connecting", async () => {
    stubFetch();
    renderApp("/not-a-route");

    await submitKey();

    expect(await screen.findByRole("heading", { level: 1, name: "Page not found" })).toBeTruthy();
    fireEvent.click(screen.getByRole("link", { name: "Back to overview" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Overview" })).toBeTruthy();
  });

  it("explains a rejected key without showing the key or entering the shell", async () => {
    stubFetch(jsonResponse({ type: "about:blank", title: "Unauthorized", status: 401, code: "unauthorized", requestId: "req_test" }, 401));
    renderApp();

    fireEvent.change(screen.getByLabelText("Read-only API key"), { target: { value: KEY } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("The API rejected this key. Check the key and try again.");
    expect(alert.textContent).not.toContain(KEY);
    expect(screen.getByRole("heading", { name: "Connect to your tenant" })).toBeTruthy();
    expect(screen.queryByRole("navigation", { name: "Primary" })).toBeNull();
    expect(localStorage.length).toBe(0);
  });

  it("keeps the key field from being remembered by the browser", () => {
    stubFetch();
    renderApp();

    expect(screen.getByLabelText("Read-only API key").getAttribute("autocomplete")).toBe("off");
  });

  it("trims the pasted key before it is sent", async () => {
    const fetchMock = stubFetch();
    renderApp();

    fireEvent.change(screen.getByLabelText("Read-only API key"), { target: { value: `  ${KEY}\n` } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await screen.findByRole("heading", { level: 1, name: "Overview" });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.headers).toMatchObject({ Authorization: `Bearer ${KEY}` });
  });

  it("asks for a key and calls nothing when the field holds only blanks", async () => {
    const fetchMock = stubFetch();
    renderApp();

    fireEvent.change(screen.getByLabelText("Read-only API key"), { target: { value: "   " } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));

    expect((await screen.findByRole("alert")).textContent).toBe("Paste a read-scoped API key to continue.");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByRole("navigation", { name: "Primary" })).toBeNull();
  });

  it("clears the old error on a new attempt, sends one request at a time and enables the button again after a failure", async () => {
    let finishSecond: (response: Response) => void = () => undefined;
    const fetchMock = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValueOnce(jsonResponse({ type: "about:blank", title: "Unauthorized", status: 401, code: "unauthorized", requestId: "req_1" }, 401))
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            finishSecond = resolve;
          }),
      );
    vi.stubGlobal("fetch", fetchMock);
    renderApp();

    fireEvent.change(screen.getByLabelText("Read-only API key"), { target: { value: KEY } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await screen.findByRole("alert");
    const retry = screen.getByRole("button", { name: "Connect" });
    expect((retry as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(retry);
    const pending = await screen.findByRole("button", { name: "Connecting..." });
    expect((pending as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.submit(screen.getByLabelText("Read-only API key").closest("form") as HTMLFormElement);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    finishSecond(keyResponse());
    expect(await screen.findByRole("heading", { level: 1, name: "Overview" })).toBeTruthy();
  });

  it("shows no write warning for a key that can only read", async () => {
    stubFetch(keyResponse(["read"]));
    renderApp();
    await connect();

    expect(screen.queryByText("This key can change data.")).toBeNull();
    expect(screen.queryByText("Key can write")).toBeNull();
    expect(screen.getAllByText("Read-only")).toHaveLength(2); // the header badge and the overview's session card
    expect(screen.getByText("Read-only session")).toBeTruthy();
    expect(screen.getByText("Read-only access through the MuxPay SDK")).toBeTruthy();
  });

  it.each([
    ["write", ["read", "write"]],
    ["admin", ["read", "admin"]],
  ])("accepts a key with the %s scope but warns on every page until it is disconnected", async (_scope, scopes) => {
    stubFetch(keyResponse(scopes));
    renderApp();
    await connect();

    expect(screen.getByRole("alert").textContent).toContain("This key can change data.");
    expect(screen.getAllByText("Key can write")).toHaveLength(2); // the header badge and the overview's session card
    expect(screen.queryByText("Read-only")).toBeNull();
    // The shell must not call a session read-only when its key can write.
    expect(screen.queryByText("Read-only session")).toBeNull();
    expect(screen.queryByText("Read-only access through the MuxPay SDK")).toBeNull();
    expect(screen.getByText("Session can write")).toBeTruthy();

    fireEvent.click(screen.getByRole("link", { name: "Payments" }));
    await screen.findByRole("heading", { level: 1, name: "Payments" });
    expect(screen.getByRole("alert").textContent).toContain("use a read-only key unless you need that");

    fireEvent.click(screen.getByRole("link", { name: "Settings" }));
    await screen.findByRole("heading", { level: 1, name: "Settings" });
    expect(screen.getAllByText("Key can write")).toHaveLength(2); // the header badge and the session's access row

    fireEvent.click(screen.getAllByRole("button", { name: "Disconnect" })[0] as HTMLElement);
    await screen.findByRole("heading", { name: "Connect to your tenant" });
    expect(screen.queryByText("This key can change data.")).toBeNull();
  });

  it("refuses to open the shell when the API does not say what the key may do", async () => {
    stubFetch(jsonResponse({ data: [], nextCursor: null }));
    renderApp();

    fireEvent.change(screen.getByLabelText("Read-only API key"), { target: { value: KEY } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));

    expect((await screen.findByRole("alert")).textContent).toBe("The API did not say what this key may do.");
    expect(screen.queryByRole("navigation", { name: "Primary" })).toBeNull();
  });

  it("shows the counts, the indexer lag and the newest payments, and a new payment appears without a refresh", async () => {
    const payment = (id: string, status: string) => ({
      id,
      status,
      customerId: status === "unattributed" ? null : "01890000-0000-7000-8000-0000000000c1",
      destinationId: null,
      vaultId: "01890000-0000-7000-8000-0000000000f1",
      assetId: "01890000-0000-7000-8000-0000000000a1",
      amount: "10000000",
      from: null,
      txHash: "ab".repeat(32),
      ledger: 1200,
      eventId: "0000001200-0000",
      occurredAt: "2026-12-24T12:00:00.000Z",
    });
    feedPayments = [payment("01890000-0000-7000-8000-000000000001", "confirmed"), payment("01890000-0000-7000-8000-000000000002", "unattributed")];
    stubFetch();
    renderApp();
    await connect();

    const summary = screen.getByRole("region", { name: "Summary" });
    await waitFor(() => {
      expect(summary.textContent).toContain("Payments2");
    });
    expect(summary.textContent).toContain("Unattributed1");
    expect(summary.textContent).toContain("Indexer lag3 ledgers");
    expect(summary.textContent).toContain("last ledger 1200");
    expect(screen.getAllByRole("listitem")).toHaveLength(2);

    feedPayments = [payment("01890000-0000-7000-8000-000000000003", "confirmed"), ...feedPayments];
    await waitFor(
      () => {
        expect(screen.getAllByRole("listitem")).toHaveLength(3);
      },
      { timeout: 4_000 },
    );
    expect(await screen.findByText("New")).toBeTruthy();
    expect(summary.textContent).toContain("Payments3");
  }, 10_000);
  const row = (n: number) => ({
    id: `01890000-0000-7000-8000-${String(n).padStart(12, "0")}`,
    status: "confirmed",
    customerId: null,
    destinationId: null,
    vaultId: "01890000-0000-7000-8000-0000000000f1",
    assetId: "01890000-0000-7000-8000-0000000000a1",
    amount: "1",
    from: null,
    txHash: "ab".repeat(32),
    ledger: n,
    eventId: `${n}-0`,
    occurredAt: `2026-12-24T12:00:${String(n).padStart(2, "0")}.000Z`,
  });

  it("lists only the ten newest payments on the overview, and all of them on the payments page", async () => {
    feedPayments = Array.from({ length: 12 }, (_, i) => row(i + 1));
    stubFetch();
    renderApp();
    await connect();

    await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(10));
    expect(screen.getByRole("region", { name: "Summary" }).textContent).toContain("Payments12");

    fireEvent.click(screen.getByRole("link", { name: "Payments" }));
    await screen.findByRole("heading", { level: 1, name: "Payments" });
    await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(12));
  });

  it.each([
    [1, "Indexer lag1 ledgerIndexer ok"],
    [0, "Indexer lag0 ledgersIndexer ok"],
    [null, "Indexer lag—Indexer ok"],
  ])("shows an indexer lag of %s as '%s'", async (lagLedgers, expected) => {
    healthBody = { status: "ok", checks: {}, indexer: { health: "ok", lagLedgers, lastLedger: 1200, latestLedger: 1203, reasons: [] } };
    stubFetch();
    renderApp();
    await connect();

    const summary = screen.getByRole("region", { name: "Summary" });
    await waitFor(() => expect(summary.textContent).toContain(expected));
  });

  it("says the health probe could not be read, and still shows the payments", async () => {
    healthBody = null;
    feedPayments = [row(1)];
    stubFetch();
    renderApp();
    await connect();

    const summary = screen.getByRole("region", { name: "Summary" });
    await waitFor(() => expect(summary.textContent).toContain("Payments1"));
    expect(summary.textContent).toContain("Indexer lag—");
    expect(summary.textContent).toContain("The health probe could not be read.");
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
  });

  it("lists customers a page at a time and opens one with its balances equal to the API, its destinations and its payments (D-04)", async () => {
    const alice = "01890000-0000-7000-8000-0000000000c1";
    feedCustomers = [
      { id: alice, externalId: "alice-001", name: "Alice", metadata: {}, createdAt: "2026-12-20T10:00:00.000Z" },
      { id: "01890000-0000-7000-8000-0000000000c2", externalId: "bob-002", name: null, metadata: {}, createdAt: "2026-12-21T10:00:00.000Z" },
      { id: "01890000-0000-7000-8000-0000000000c3", externalId: null, name: null, metadata: {}, createdAt: "2026-12-22T10:00:00.000Z" },
    ];
    // Above 2^53: the page must show the API's figure, not a float's.
    feedBalances = [{ assetId: ASSET_ID, amount: "123456789012345678901" }];
    const paid = (n: number, customerId: string | null) => ({
      id: `01890000-0000-7000-8000-00000000010${n}`,
      status: "confirmed",
      customerId,
      destinationId: null,
      vaultId: VAULT_ID,
      assetId: ASSET_ID,
      amount: `${n}0000000`,
      from: null,
      txHash: `${n}${n}`.repeat(32),
      ledger: 1200 + n,
      eventId: `000000120${n}-0000`,
      occurredAt: `2026-12-24T12:0${n}:00.000Z`,
    });
    feedPayments = [paid(1, alice), paid(2, null), paid(3, alice)];
    stubFetch();
    renderApp();
    await connect();

    fireEvent.click(screen.getByRole("link", { name: "Customers" }));
    const list = await screen.findByRole("list", { name: "Customers" });
    expect(list.textContent).toContain("Alice");
    expect(list.textContent).toContain("bob-002");
    fireEvent.click(screen.getByRole("button", { name: "Load more customers" }));
    await waitFor(() => {
      expect(screen.getByRole("list", { name: "Customers" }).textContent).toContain("Customer 018900…00c3");
    });
    expect(screen.queryByRole("button", { name: "Load more customers" })).toBeNull();

    fireEvent.click(screen.getByRole("link", { name: "Alice" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Alice" })).toBeTruthy();
    const balances = screen.getByRole("region", { name: "Balances" });
    expect(balances.textContent).toContain("123456789012345678901 base units");
    await waitFor(() => {
      expect(balances.textContent).toContain("12345678901234.5678901 MUXUSD");
    });
    expect(screen.getByRole("region", { name: "Destinations" }).textContent).toContain(`W${"Q".repeat(68)}`);
    const history = screen.getByRole("region", { name: "Payment history" });
    expect(history.textContent).toContain("2 payments, newest first.");
    const rows = screen.getAllByRole("listitem").filter((row) => history.contains(row));
    expect(rows.map((row) => row.textContent?.match(/\d+ MUXUSD/)?.[0])).toEqual(["3 MUXUSD", "1 MUXUSD"]);
  });

  it("says when the customer does not exist for this key's tenant (D-04)", async () => {
    stubFetch();
    renderApp("/customers/01890000-0000-7000-8000-00000000dead");
    await submitKey();

    expect((await screen.findByRole("alert")).textContent).toBe("No customer with this id for this key's tenant.");
  });

  it("asks for 50 customers at a time, shows their external ids, and does not ask twice for the same page", async () => {
    feedCustomers = [
      { id: "01890000-0000-7000-8000-0000000000c1", externalId: "alice-001", name: "Alice", metadata: {}, createdAt: "2026-12-20T10:00:00.000Z" },
      { id: "01890000-0000-7000-8000-0000000000c2", externalId: "bob-002", name: "Bob", metadata: {}, createdAt: "2026-12-21T10:00:00.000Z" },
      { id: "01890000-0000-7000-8000-0000000000c3", externalId: "cy-003", name: "Cy", metadata: {}, createdAt: "2026-12-22T10:00:00.000Z" },
    ];
    const fetchMock = stubFetch();
    renderApp();
    await connect();

    fireEvent.click(screen.getByRole("link", { name: "Customers" }));
    const list = await screen.findByRole("list", { name: "Customers" });
    expect(list.textContent).toContain("alice-001");
    const calls = (): string[] => fetchMock.mock.calls.map((call) => String(call[0])).filter((url) => /\/v1\/customers\?/.test(url));
    expect(calls()).toEqual([expect.stringContaining("limit=50")]);

    const more = screen.getByRole("button", { name: "Load more customers" });
    fireEvent.click(more);
    fireEvent.click(more);
    await waitFor(() => expect(screen.getByRole("list", { name: "Customers" }).textContent).toContain("Cy"));
    expect(calls().filter((url) => url.includes("cursor=2"))).toHaveLength(1);
  });

  it("shows a customer's destination with its label, mux id and vault, and says when nothing was credited (D-04)", async () => {
    const id = "01890000-0000-7000-8000-0000000000c3";
    feedCustomers = [{ id, externalId: null, name: null, metadata: {}, createdAt: "2026-12-22T10:00:00.000Z" }];
    feedBalances = [];
    feedPayments = [
      {
        id: "01890000-0000-7000-8000-000000000101",
        status: "confirmed",
        customerId: id,
        destinationId: null,
        vaultId: VAULT_ID,
        assetId: ASSET_ID,
        amount: "10000000",
        from: null,
        txHash: "ab".repeat(32),
        ledger: 1200,
        eventId: "0000001200-0000",
        occurredAt: "2026-12-24T12:00:00.000Z",
      },
    ];
    stubFetch();
    renderApp(`/customers/${id}`);
    await submitKey();

    expect(await screen.findByRole("heading", { level: 1, name: "Customer 018900…00c3" })).toBeTruthy();
    expect(screen.getByText(/No external id/)).toBeTruthy();
    expect(screen.getByRole("region", { name: "Balances" }).textContent).toContain("Nothing credited yet.");
    expect(screen.getByRole("region", { name: "Destinations" }).textContent).toContain("main · mux id 1001 · vault 018900…00f1");
    expect(screen.getByRole("region", { name: "Payment history" }).textContent).toContain("1 payment, newest first.");
  });

  it("puts the customer id in the balances path encoded, so an odd id cannot reach another route", async () => {
    const fetchMock = stubFetch();
    renderApp("/customers/a%2Fb%3Fc");
    await submitKey();

    await screen.findByRole("alert");
    const urls = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(urls.some((url) => url.endsWith("/v1/customers/a%2Fb%3Fc/balances"))).toBe(true);
    expect(urls.some((url) => url.includes("/v1/customers/a/b"))).toBe(false);
  });
  describe("payment detail (D-05)", () => {
    const CUSTOMER = "01890000-0000-7000-8000-0000000000c1";
    const PAYMENT = "01890000-0000-7000-8000-000000000101";
    const TX = "ab".repeat(32);
    const payment = (overrides: object = {}) => ({
      id: PAYMENT,
      status: "confirmed",
      customerId: CUSTOMER,
      destinationId: "01890000-0000-7000-8000-0000000000d1",
      vaultId: VAULT_ID,
      assetId: ASSET_ID,
      amount: "123456789012345678901",
      from: `G${"S".repeat(55)}`,
      txHash: TX,
      ledger: 1201,
      eventId: "0000005157-0003",
      occurredAt: "2026-12-24T12:00:00.000Z",
      ...overrides,
    });
    const account = (type: string, ids: { vaultId?: string; customerId?: string } = {}) => ({
      id: `acc-${type}`,
      type,
      vaultId: ids.vaultId ?? null,
      customerId: ids.customerId ?? null,
    });

    it("opens from the payments list and shows the chain evidence, the explorer link and the postings exactly as the API returns them", async () => {
      feedPayments = [payment()];
      feedPostings = {
        paymentId: PAYMENT,
        journals: [
          {
            id: "j1",
            kind: "payment",
            createdAt: "2026-12-24T12:00:01.000Z",
            postings: [
              { id: "1", account: account("vault_holdings", { vaultId: VAULT_ID }), assetId: ASSET_ID, amount: "123456789012345678901" },
              { id: "2", account: account("customer", { customerId: CUSTOMER }), assetId: ASSET_ID, amount: "-123456789012345678901" },
            ],
          },
        ],
      };
      stubFetch();
      renderApp();
      await connect();

      fireEvent.click(screen.getByRole("link", { name: "Payments" }));
      await screen.findByRole("heading", { level: 1, name: "Payments" });
      fireEvent.click(await screen.findByRole("link", { name: /12345678901234\.5678901 MUXUSD/ }));

      const evidence = await screen.findByRole("region", { name: "Chain evidence" });
      expect(evidence.textContent).toContain(TX);
      expect(evidence.textContent).toContain("1201");
      expect(evidence.textContent).toContain("0000005157-0003");
      expect(evidence.textContent).toContain(`G${"S".repeat(55)}`);
      const explorer = await screen.findByRole("link", { name: "Open on the explorer" });
      expect(explorer.getAttribute("href")).toBe(`https://stellar.expert/explorer/testnet/tx/${TX}`);
      expect(explorer.getAttribute("rel")).toContain("noopener");
      expect(screen.getByRole("link", { name: CUSTOMER }).getAttribute("href")).toBe(`/customers/${CUSTOMER}`);

      const postings = screen.getByRole("region", { name: "Ledger postings" });
      expect(postings.textContent).toContain("Payment");
      expect(postings.textContent).toContain("balances to zero");
      expect(postings.textContent).toContain("Vault holdings");
      expect(postings.textContent).toContain("+12345678901234.5678901 MUXUSD");
      expect(postings.textContent).toContain("-12345678901234.5678901 MUXUSD");
    });

    it("shows a reversal journal after the payment's, and says when a journal does not add up to zero", async () => {
      feedPayments = [payment({ status: "reversed" })];
      feedPostings = {
        paymentId: PAYMENT,
        journals: [
          {
            id: "j1",
            kind: "payment",
            createdAt: "2026-12-24T12:00:01.000Z",
            postings: [
              { id: "1", account: account("vault_holdings", { vaultId: VAULT_ID }), assetId: ASSET_ID, amount: "10" },
              { id: "2", account: account("customer", { customerId: CUSTOMER }), assetId: ASSET_ID, amount: "-10" },
            ],
          },
          {
            id: "j2",
            kind: "reversal",
            createdAt: "2026-12-24T13:00:00.000Z",
            postings: [
              { id: "3", account: account("customer", { customerId: CUSTOMER }), assetId: ASSET_ID, amount: "10" },
              { id: "4", account: account("reversal_payable", { vaultId: VAULT_ID }), assetId: ASSET_ID, amount: "-9" },
            ],
          },
        ],
      };
      stubFetch();
      renderApp(`/payments/${PAYMENT}`);
      await submitKey();

      const postings = await screen.findByRole("region", { name: "Ledger postings" });
      const journals = within(postings)
        .getAllByRole("listitem")
        .filter((item) => item.querySelector("time") !== null);
      expect(journals.map((item) => item.textContent?.match(/^(Payment|Reversal)/)?.[0])).toEqual(["Payment", "Reversal"]);
      expect(journals[0]?.textContent).toContain("balances to zero");
      expect(journals[1]?.textContent).toContain("does not balance: 1");
      expect(journals[1]?.textContent).toContain("Owed back (reversal)");
    });

    it("says there is no customer and no sender for an unattributed mint", async () => {
      feedPayments = [payment({ status: "unattributed", customerId: null, destinationId: null, from: null })];
      feedPostings = { paymentId: PAYMENT, journals: [] };
      stubFetch();
      renderApp(`/payments/${PAYMENT}`);
      await submitKey();

      const evidence = await screen.findByRole("region", { name: "Chain evidence" });
      expect(evidence.textContent).toContain("No customer yet");
      expect(evidence.textContent).toContain("No sender (a mint)");
      expect(screen.getByRole("region", { name: "Ledger postings" }).textContent).toContain("No journal for this payment.");
    });

    it("says when the payment does not exist for this key's tenant", async () => {
      stubFetch();
      renderApp("/payments/01890000-0000-7000-8000-00000000dead");
      await submitKey();

      expect((await screen.findByRole("alert")).textContent).toBe("No payment with this id for this key's tenant.");
    });

    it("puts the payment id in the path encoded, so an odd id cannot reach another route", async () => {
      const fetchMock = stubFetch();
      renderApp("/payments/a%2Fb%3Fc");
      await submitKey();

      await screen.findByRole("alert");
      const urls = fetchMock.mock.calls.map((call) => String(call[0]));
      expect(urls.some((url) => url.endsWith("/v1/payments/a%2Fb%3Fc"))).toBe(true);
      expect(urls.some((url) => url.includes("/v1/payments/a/b"))).toBe(false);
    });
  });
});
