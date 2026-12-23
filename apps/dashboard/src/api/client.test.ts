import { describe, expect, it, vi } from "vitest";
import { AuthenticationError, PermissionError } from "@muxpay/sdk";
import { createDashboardApi } from "./client.js";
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
      return Promise.resolve(jsonResponse({ data: [], nextCursor: null }));
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const api = createDashboardApi({ apiKey: KEY, baseUrl: BASE, fetch });
    await api.verifyReadAccess();

    expect(warn).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${BASE}/v1/customers?limit=1`);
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
});
