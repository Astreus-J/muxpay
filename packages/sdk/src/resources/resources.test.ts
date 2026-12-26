import { describe, expect, it } from "vitest";
import { MuxPay } from "../client.js";
import type { FetchLike } from "../http.js";

const API_KEY = `mpk_0123456789ab_${"c".repeat(64)}`;
const BASE = "https://api.example.com";
const PAYMENT_ID = "0192f1c0-0000-7000-8000-000000000001";
const CUSTOMER_ID = "0192f1c0-0000-7000-8000-000000000002";
const ASSET_ID = "0192f1c0-0000-7000-8000-000000000003";
const VAULT_ID = "0192f1c0-0000-7000-8000-000000000004";
const DESTINATION_ID = "0192f1c0-0000-7000-8000-000000000005";

interface Call {
  url: URL;
  init: RequestInit;
  headers: Record<string, string>;
}

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function scripted(...bodies: unknown[]): { fetch: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  const fetch: FetchLike = (input, init) => {
    calls.push({ url: new URL(input), init, headers: { ...(init.headers as Record<string, string>) } });
    const body = bodies[Math.min(calls.length - 1, bodies.length - 1)];
    if (body === undefined) throw new Error("no reply scripted");
    return Promise.resolve(json(body));
  };
  return { fetch, calls };
}

function payment(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    status: "confirmed",
    customerId: CUSTOMER_ID,
    destinationId: DESTINATION_ID,
    vaultId: VAULT_ID,
    assetId: ASSET_ID,
    amount: "250000000",
    from: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    txHash: "a".repeat(64),
    ledger: 6306900,
    eventId: "0027088000000000-0000000001",
    occurredAt: "2026-12-20T14:03:11.000Z",
    ...overrides,
  };
}

function client(fetch: FetchLike): MuxPay {
  return new MuxPay({ apiKey: API_KEY, baseUrl: BASE, fetch });
}

describe("payments resource", () => {
  it("iterates every page lazily and stops when nextCursor is null", async () => {
    const first = payment("0192f1c0-0000-7000-8000-000000000010");
    const second = payment("0192f1c0-0000-7000-8000-000000000011");
    const third = payment("0192f1c0-0000-7000-8000-000000000012");
    const { fetch, calls } = scripted({ data: [first], nextCursor: "cursor-2" }, { data: [second, third], nextCursor: null });
    const muxpay = client(fetch);

    const list = muxpay.payments.list({ customerId: CUSTOMER_ID, status: "confirmed", limit: 1 });
    expect(calls).toHaveLength(0);

    const seen: string[] = [];
    for await (const item of list) seen.push(item.id);

    expect(seen).toEqual([first.id, second.id, third.id]);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.url.pathname).toBe("/v1/payments");
    expect(calls[0]?.init.method).toBe("GET");
    expect(calls[0]?.url.searchParams.get("customerId")).toBe(CUSTOMER_ID);
    expect(calls[0]?.url.searchParams.get("status")).toBe("confirmed");
    expect(calls[0]?.url.searchParams.get("limit")).toBe("1");
    expect(calls[0]?.url.searchParams.has("cursor")).toBe(false);
    expect(calls[1]?.url.searchParams.get("cursor")).toBe("cursor-2");
    expect(calls[1]?.url.searchParams.get("customerId")).toBe(CUSTOMER_ID);
    expect(calls[1]?.url.searchParams.get("status")).toBe("confirmed");
    expect(calls[1]?.url.searchParams.get("limit")).toBe("1");
  });

  it("maps every payment filter to its query parameter", async () => {
    const { fetch, calls } = scripted({ data: [], nextCursor: null });
    const filters = {
      customerId: CUSTOMER_ID,
      status: "unattributed" as const,
      assetId: ASSET_ID,
      vaultId: VAULT_ID,
      from: "2026-12-01T00:00:00.000Z",
      to: "2026-12-21T00:00:00.000Z",
    };

    const result = await client(fetch).payments.list(filters).page();

    expect(result).toEqual({ data: [], nextCursor: null });
    expect(calls).toHaveLength(1);
    const params = calls[0]?.url.searchParams;
    expect(params?.get("customerId")).toBe(CUSTOMER_ID);
    expect(params?.get("status")).toBe("unattributed");
    expect(params?.get("assetId")).toBe(ASSET_ID);
    expect(params?.get("vaultId")).toBe(VAULT_ID);
    expect(params?.get("from")).toBe(filters.from);
    expect(params?.get("to")).toBe(filters.to);
    expect([...(params?.keys() ?? [])].sort()).toEqual(["assetId", "customerId", "from", "status", "to", "vaultId"]);
  });

  it("offers page() to read one page with cursor and limit overrides", async () => {
    const item = payment("0192f1c0-0000-7000-8000-000000000020");
    const { fetch, calls } = scripted({ data: [item], nextCursor: "next-page" }, { data: [], nextCursor: null });
    const muxpay = client(fetch);

    const first = await muxpay.payments.list({ vaultId: VAULT_ID }).page();
    expect(first).toEqual({ data: [item], nextCursor: "next-page" });
    expect(calls).toHaveLength(1);

    const second = await muxpay.payments.list({ vaultId: VAULT_ID }).page({ cursor: "next-page", limit: 5 });
    expect(second).toEqual({ data: [], nextCursor: null });
    expect(calls[1]?.url.searchParams.get("vaultId")).toBe(VAULT_ID);
    expect(calls[1]?.url.searchParams.get("cursor")).toBe("next-page");
    expect(calls[1]?.url.searchParams.get("limit")).toBe("5");
  });

  it("starts iteration at the cursor and limit passed to list()", async () => {
    const { fetch, calls } = scripted({ data: [], nextCursor: null });
    const list = client(fetch).payments.list({ limit: 10, cursor: "first-cursor" });
    await list.page();
    expect(calls[0]?.url.searchParams.get("limit")).toBe("10");
    expect(calls[0]?.url.searchParams.get("cursor")).toBe("first-cursor");

    const iterated = client(fetch).payments.list({ limit: 10, cursor: "first-cursor" });
    for await (const item of iterated) expect(item).toBeDefined();
    expect(calls).toHaveLength(2);
    expect(calls[1]?.url.searchParams.get("limit")).toBe("10");
    expect(calls[1]?.url.searchParams.get("cursor")).toBe("first-cursor");
  });

  it("lets the page() options override the list() options one by one", async () => {
    const { fetch, calls } = scripted({ data: [], nextCursor: null });
    const list = client(fetch).payments.list({ limit: 1, cursor: "from-list" });

    await list.page();
    await list.page({ limit: 5 });
    await list.page({ cursor: "from-page" });
    await list.page({ limit: 7, cursor: "both" });

    const seen = calls.map((call) => [call.url.searchParams.get("limit"), call.url.searchParams.get("cursor")]);
    expect(seen).toEqual([
      ["1", "from-list"],
      ["5", "from-list"],
      ["1", "from-page"],
      ["7", "both"],
    ]);
  });

  it("follows the cursor of each page while iterating, and keeps the filters and the limit on every request", async () => {
    const { fetch, calls } = scripted(
      { data: [payment("0192f1c0-0000-7000-8000-000000000040")], nextCursor: "page-2" },
      { data: [payment("0192f1c0-0000-7000-8000-000000000041")], nextCursor: "page-3" },
      { data: [], nextCursor: null },
    );

    for await (const item of client(fetch).payments.list({ status: "reversed", limit: 1 })) void item;

    expect(calls.map((call) => call.url.searchParams.get("cursor"))).toEqual([null, "page-2", "page-3"]);
    for (const call of calls) {
      expect(call.url.searchParams.get("status")).toBe("reversed");
      expect(call.url.searchParams.get("limit")).toBe("1");
    }
  });

  it("does not fetch the next page until the previous page is exhausted", async () => {
    const item = payment("0192f1c0-0000-7000-8000-000000000030");
    const { fetch, calls } = scripted({ data: [item], nextCursor: "more" }, { data: [payment("0192f1c0-0000-7000-8000-000000000031")], nextCursor: null });

    for await (const first of client(fetch).payments.list()) {
      expect(first.id).toBe(item.id);
      expect(calls).toHaveLength(1);
      break;
    }
    expect(calls).toHaveLength(1);
  });

  it("gets one payment by id", async () => {
    const expected = payment(PAYMENT_ID);
    const { fetch, calls } = scripted(expected);

    const result = await client(fetch).payments.get(PAYMENT_ID);

    expect(result).toEqual(expected);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url.toString()).toBe(`${BASE}/v1/payments/${PAYMENT_ID}`);
    expect(calls[0]?.init.method).toBe("GET");
    expect(calls[0]?.headers.Authorization).toBe(`Bearer ${API_KEY}`);
    expect(calls[0]?.headers["Idempotency-Key"]).toBeUndefined();
  });

  it("reads the postings of a payment with a GET and no idempotency key", async () => {
    const expected = { paymentId: PAYMENT_ID, journals: [] };
    const { fetch, calls } = scripted(expected);

    const result = await client(fetch).payments.postings(PAYMENT_ID);

    expect(result).toEqual(expected);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url.toString()).toBe(`${BASE}/v1/payments/${PAYMENT_ID}/postings`);
    expect(calls[0]?.init.method).toBe("GET");
    expect(calls[0]?.headers["Idempotency-Key"]).toBeUndefined();
  });
});

describe("ids in paths", () => {
  // An id the caller took from user input must stay one path segment: it can neither climb out of the resource nor add a query.
  const HOSTILE = "a/../b?x=1#h";
  const ENCODED = "a%2F..%2Fb%3Fx%3D1%23h";

  it.each([
    ["payments.get", `/v1/payments/${ENCODED}`, (m: MuxPay) => m.payments.get(HOSTILE)],
    ["payments.postings", `/v1/payments/${ENCODED}/postings`, (m: MuxPay) => m.payments.postings(HOSTILE)],
    ["customers.balances", `/v1/customers/${ENCODED}/balances`, (m: MuxPay) => m.customers.balances(HOSTILE)],
  ])("%s encodes the id", async (_name, pathname, run) => {
    const { fetch, calls } = scripted({});

    await run(client(fetch));

    expect(calls[0]?.url.pathname).toBe(pathname);
    expect(calls[0]?.url.search).toBe("");
    expect(calls[0]?.url.hash).toBe("");
  });
});

describe("customers resource", () => {
  it("reads a customer's attributed balances with amounts as strings", async () => {
    const expected = {
      customerId: CUSTOMER_ID,
      balances: [{ assetId: ASSET_ID, amount: "350" }],
    };
    const { fetch, calls } = scripted(expected);

    const result = await client(fetch).customers.balances(CUSTOMER_ID);

    expect(result).toEqual(expected);
    expect(typeof result.balances[0]?.amount).toBe("string");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url.toString()).toBe(`${BASE}/v1/customers/${CUSTOMER_ID}/balances`);
    expect(calls[0]?.init.method).toBe("GET");
    expect(calls[0]?.headers.Authorization).toBe(`Bearer ${API_KEY}`);
  });
});
