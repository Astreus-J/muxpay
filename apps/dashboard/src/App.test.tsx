import { fireEvent, render, screen, waitFor } from "@testing-library/react";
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
let feedCustomers: { id: string; externalId: string | null; name: string | null; metadata: object; createdAt: string }[] = [];
let feedBalances: { assetId: string; amount: string }[] = [];
const CUSTOMER_PAGE = 2;

/** Answers by URL after the first call, so pages that poll get a fresh, readable body every time. */
function routed(url: string): Response {
  if (url.endsWith("/v1/api-keys/current")) return keyResponse();
  if (url.endsWith("/health/ready")) {
    return jsonResponse({ status: "ok", checks: {}, indexer: { health: "ok", lagLedgers: 3, lastLedger: 1200, latestLedger: 1203, reasons: [] } });
  }
  const customer = /\/v1\/customers\/([0-9a-f-]{36})(\/balances)?$/.exec(url);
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
  feedCustomers = [];
  feedBalances = [];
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
    expect(screen.getByText("API connection verified")).toBeTruthy();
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

    fireEvent.click(screen.getByRole("link", { name: "Payments" }));
    await screen.findByRole("heading", { level: 1, name: "Payments" });
    expect(screen.getByRole("alert").textContent).toContain("Disconnect and use a read-only key.");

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
});
