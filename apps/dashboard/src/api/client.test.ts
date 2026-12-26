import { describe, expect, it, vi } from "vitest";
import { AuthenticationError, MuxPayApiError, MuxPayConnectionError, MuxPayError, PermissionError, RateLimitError } from "@muxpay/sdk";
import { createDashboardApi, keyAccess } from "./client.js";
import { dashboardErrorMessage } from "./errors.js";

const KEY = `mpk_0123456789ab_${"a".repeat(64)}`;
const BASE = "https://api.example.test";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("DashboardApi", () => {
  it("verifies read access through the SDK with the bearer key and no browser warning", async () => {
    const fetch = vi.fn((input: string, init: RequestInit): Promise<Response> => {
      void input;
      void init;
      return Promise.resolve(jsonResponse({ id: "01890000-0000-7000-8000-0000000000aa", scopes: ["read"] }));
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const api = createDashboardApi({ apiKey: KEY, baseUrl: BASE, fetch });
    expect(await api.verifyReadAccess()).toEqual({ scopes: ["read"], canWrite: false, canManage: false });

    expect(warn).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${BASE}/v1/api-keys/current`);
    expect(init.method).toBe("GET");
    const headers = init.headers as Record<string, string>;
    expect(headers).toMatchObject({ Accept: "application/json", Authorization: `Bearer ${KEY}` });
    expect(headers["Idempotency-Key"]).toBeUndefined();
    expect(headers["Content-Type"]).toBeUndefined();
  });

  it("lists payments with typed query parameters through the SDK", async () => {
    const page = {
      data: [
        {
          id: "01890000-0000-7000-8000-000000000001",
          status: "confirmed",
          customerId: "01890000-0000-7000-8000-000000000002",
          destinationId: "01890000-0000-7000-8000-000000000003",
          vaultId: "01890000-0000-7000-8000-000000000004",
          assetId: "01890000-0000-7000-8000-000000000005",
          amount: "10000000",
          from: null,
          txHash: "aa".repeat(32),
          ledger: 42,
          eventId: "0000000042-0000",
          occurredAt: "2026-12-22T12:00:00.000Z",
        },
      ],
      nextCursor: "cursor-2",
    };
    const fetch = vi.fn((input: string, init: RequestInit): Promise<Response> => {
      void input;
      void init;
      return Promise.resolve(jsonResponse(page));
    });
    const api = createDashboardApi({ apiKey: KEY, baseUrl: BASE, fetch });

    const result = await api.listPayments({ limit: 10, status: "confirmed", customerId: "01890000-0000-7000-8000-000000000002" });

    expect(result).toEqual(page);
    expect(fetch.mock.calls[0]?.[0]).toBe(`${BASE}/v1/payments?limit=10&status=confirmed&customerId=01890000-0000-7000-8000-000000000002`);
  });

  it("maps an authentication failure to a message that never echoes the key", async () => {
    const fetch = vi.fn((input: string, init: RequestInit): Promise<Response> => {
      void input;
      void init;
      return Promise.resolve(jsonResponse({ type: "about:blank", title: "Unauthorized", status: 401, code: "unauthorized", requestId: "req_test" }, 401));
    });
    const api = createDashboardApi({ apiKey: KEY, baseUrl: BASE, fetch });

    const error: unknown = await api.verifyReadAccess().catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(AuthenticationError);
    const message = dashboardErrorMessage(error);
    expect(message).toBe("The API rejected this key. Check the key and try again.");
    expect(message).not.toContain(KEY);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("maps permission failures and missing input without exposing details", () => {
    expect(dashboardErrorMessage(new PermissionError({ status: 403 }))).toBe("This key is not allowed to read the dashboard data. Use a read-scoped key.");
    expect(dashboardErrorMessage(new Error(`secret ${KEY}`))).toBe("Something went wrong while connecting. Try again.");
  });
  it("lists customers with the page options as query parameters, and with none when there are none", async () => {
    const fetch = vi.fn((input: string, init: RequestInit): Promise<Response> => {
      void input;
      void init;
      return Promise.resolve(jsonResponse({ data: [], nextCursor: null }));
    });
    const api = createDashboardApi({ apiKey: KEY, baseUrl: BASE, fetch });

    await api.listCustomers({ limit: 5, cursor: "next-cursor" });
    await api.listCustomers();

    expect(fetch.mock.calls[0]?.[0]).toBe(`${BASE}/v1/customers?limit=5&cursor=next-cursor`);
    expect(fetch.mock.calls[1]?.[0]).toBe(`${BASE}/v1/customers`);
    expect((fetch.mock.calls[0]?.[1] as RequestInit).method).toBe("GET");
  });

  it.each([
    ["a rate limit", new RateLimitError({ status: 429 }), "The API is rate limiting requests. Wait a moment and try again."],
    ["a timeout", new MuxPayConnectionError("timed out", { timedOut: true }), "The API did not answer in time. Check that it is running and try again."],
    ["an unreachable API", new MuxPayConnectionError("refused"), "Could not reach the API. Check that it is running and try again."],
    [
      "an API problem with a detail",
      new MuxPayApiError({
        status: 500,
        problem: { type: "about:blank", title: "Server error", status: 500, code: "internal_error", detail: "The vault is busy.", requestId: "req_1" },
      }),
      "The vault is busy.",
    ],
    ["an API answer with no problem body", new MuxPayApiError({ status: 502 }), "The API answered with status 502."],
    ["a plain SDK error", new MuxPayError("Paste a read-scoped API key to continue."), "Paste a read-scoped API key to continue."],
  ])("explains %s without the key", (_name, error, expected) => {
    expect(dashboardErrorMessage(error)).toBe(expected);
    expect(dashboardErrorMessage(error)).not.toContain(KEY);
  });
});

describe("keyAccess", () => {
  it.each([
    [["read"], false, false],
    [["read", "write"], true, false],
    [["read", "admin"], true, false],
    [["write"], true, false],
    [["write", "admin", "read"], true, true],
    [[], false, false],
  ] as const)("scopes %j can write: %s, can manage: %s", (scopes, canWrite, canManage) => {
    expect(keyAccess(scopes)).toEqual({ scopes, canWrite, canManage });
  });

  it("copies the scopes, so the session never shares the response's array", () => {
    const scopes = ["read"] as const;
    expect(keyAccess(scopes).scopes).not.toBe(scopes);
  });
});

describe("DashboardApi.verifyReadAccess", () => {
  it("fails when the answer carries no scopes, instead of treating the key as read-only", async () => {
    const fetch = vi.fn((): Promise<Response> => Promise.resolve(jsonResponse({ id: "01890000-0000-7000-8000-0000000000aa" })));
    const api = createDashboardApi({ apiKey: KEY, baseUrl: BASE, fetch });

    const error: unknown = await api.verifyReadAccess().catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(MuxPayError);
    expect(dashboardErrorMessage(error)).toBe("The API did not say what this key may do.");
  });
});

describe("DashboardApi lookups and health", () => {
  const empty = (): Promise<Response> => Promise.resolve(jsonResponse({ data: [], nextCursor: null }));

  it("reads assets and vaults through the SDK, one page of 100 each", async () => {
    const fetch = vi.fn((input: string, init: RequestInit): Promise<Response> => {
      void input;
      void init;
      return empty();
    });
    const api = createDashboardApi({ apiKey: KEY, baseUrl: BASE, fetch });

    await api.listAssets();
    await api.listVaults();

    expect(fetch.mock.calls.map((call) => call[0])).toEqual([`${BASE}/v1/assets?limit=100`, `${BASE}/v1/vaults?limit=100`]);
    expect((fetch.mock.calls[0]?.[1]?.headers as Record<string, string>)["Authorization"]).toBe(`Bearer ${KEY}`);
  });

  it("reads a customer, its balances and every page of its destinations through the SDK (D-04)", async () => {
    const fetch = vi.fn((input: string, init: RequestInit): Promise<Response> => {
      void init;
      if (input.includes("/v1/destinations")) {
        const second = input.includes("cursor=d2");
        return Promise.resolve(jsonResponse({ data: [{ id: second ? "d2" : "d1" }], nextCursor: second ? null : "d2" }));
      }
      if (input.endsWith("/balances")) return Promise.resolve(jsonResponse({ customerId: "c 1", balances: [{ assetId: "a", amount: "9007199254740993" }] }));
      return Promise.resolve(jsonResponse({ id: "c 1" }));
    });
    const api = createDashboardApi({ apiKey: KEY, baseUrl: BASE, fetch });

    expect(await api.getCustomer("c 1")).toEqual({ id: "c 1" });
    expect((await api.getCustomerBalances("c 1")).balances[0]?.amount).toBe("9007199254740993");
    expect((await api.listCustomerDestinations("c 1")).map((destination) => destination.id)).toEqual(["d1", "d2"]);

    expect(fetch.mock.calls.map((call) => call[0])).toEqual([
      `${BASE}/v1/customers/c%201`,
      `${BASE}/v1/customers/c%201/balances`,
      `${BASE}/v1/destinations?customerId=c+1&limit=100`,
      `${BASE}/v1/destinations?customerId=c+1&limit=100&cursor=d2`,
    ]);
  });

  it("walks every page of a customer's payments and keeps the newest, newest first, with the total (D-04)", async () => {
    const pages: Record<string, { data: { id: string }[]; nextCursor: string | null }> = {
      start: { data: [{ id: "p1" }, { id: "p2" }], nextCursor: "c2" },
      c2: { data: [{ id: "p3" }, { id: "p4" }], nextCursor: "c3" },
      c3: { data: [{ id: "p5" }], nextCursor: null },
    };
    const fetch = vi.fn((input: string, init: RequestInit): Promise<Response> => {
      void init;
      return Promise.resolve(jsonResponse(pages[new URL(input).searchParams.get("cursor") ?? "start"]));
    });
    const api = createDashboardApi({ apiKey: KEY, baseUrl: BASE, fetch });

    const all = await api.listCustomerPayments("c1");
    expect(all.payments.map((payment) => payment.id)).toEqual(["p5", "p4", "p3", "p2", "p1"]);
    expect(all.total).toBe(5);

    const newest = await api.listCustomerPayments("c1", 3);
    expect(newest.payments.map((payment) => payment.id)).toEqual(["p5", "p4", "p3"]);
    expect(newest.total).toBe(5);
    expect(new URL(fetch.mock.calls[0]?.[0] ?? "").searchParams.get("customerId")).toBe("c1");
  });

  it.each([200, 503])("reads the unversioned readiness probe without the key, and its body on %i", async (status) => {
    const body = {
      status: status === 200 ? "ok" : "unavailable",
      checks: {},
      indexer: { health: "ok", lagLedgers: 2, lastLedger: 100, latestLedger: 102, reasons: [] },
    };
    const fetch = vi.fn((input: string, init: RequestInit): Promise<Response> => {
      void input;
      void init;
      return Promise.resolve(jsonResponse(body, status));
    });
    const api = createDashboardApi({ apiKey: KEY, baseUrl: `${BASE}/`, fetch });

    expect(await api.readHealth()).toEqual(body);
    const [url, init] = fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${BASE}/health/ready`);
    expect(init.method).toBe("GET");
    expect(JSON.stringify(init.headers)).not.toContain(KEY);
  });

  it("fails on any other status of the probe", async () => {
    const fetch = vi.fn((): Promise<Response> => Promise.resolve(new Response("nope", { status: 404 })));
    const api = createDashboardApi({ apiKey: KEY, baseUrl: BASE, fetch });

    await expect(api.readHealth()).rejects.toThrow("The health probe answered with status 404.");
  });
});
