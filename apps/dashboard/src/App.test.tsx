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

/** What the API holds for the pages behind the gate; tests change it between polls. */
let feedPayments: unknown[] = [];
/** What the readiness probe answers; `null` makes it fail. */
let healthBody: unknown = { status: "ok", checks: {}, indexer: { health: "ok", lagLedgers: 3, lastLedger: 1200, latestLedger: 1203, reasons: [] } };

/** Answers by URL after the first call, so pages that poll get a fresh, readable body every time. */
function routed(url: string): Response {
  if (url.endsWith("/v1/api-keys/current")) return keyResponse();
  if (url.endsWith("/health/ready")) return healthBody === null ? new Response("down", { status: 500 }) : jsonResponse(healthBody);
  if (url.includes("/v1/payments")) {
    const data = url.includes("status=unattributed") ? feedPayments.filter((item) => (item as { status: string }).status === "unattributed") : feedPayments;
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
    expect(screen.getByText("Customer views placeholder")).toBeTruthy();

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
});
