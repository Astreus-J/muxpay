import { describe, expect, it } from "vitest";
import { MuxPay } from "../client.js";
import type { FetchLike } from "../http.js";

const API_KEY = `mpk_0123456789ab_${"c".repeat(64)}`;
const BASE = "https://api.example.com";
const CUSTOMER_ID = "0192f1c0-0000-7000-8000-000000000001";
const VAULT_ID = "0192f1c0-0000-7000-8000-000000000002";
const ASSET_ID = "0192f1c0-0000-7000-8000-000000000003";
const DESTINATION_ID = "0192f1c0-0000-7000-8000-000000000004";
const ENDPOINT_ID = "0192f1c0-0000-7000-8000-000000000005";
const SAC_CONTRACT_ID = `C${"A".repeat(55)}`;
const VAULT_CONTRACT_ID = `C${"B".repeat(55)}`;

interface Call {
  url: URL;
  init: RequestInit;
  headers: Record<string, string>;
  body: unknown;
}

interface Reply {
  status?: number;
  body: unknown;
}

function scripted(...replies: Reply[]): { fetch: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  const fetch: FetchLike = (input, init) => {
    calls.push({
      url: new URL(input),
      init,
      headers: { ...(init.headers as Record<string, string>) },
      body: typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : undefined,
    });
    const reply = replies[Math.min(calls.length - 1, replies.length - 1)];
    if (reply === undefined) throw new Error("no reply scripted");
    return Promise.resolve(
      new Response(JSON.stringify(reply.body), {
        status: reply.status ?? 200,
        headers: { "content-type": "application/json" },
      }),
    );
  };
  return { fetch, calls };
}

function client(fetch: FetchLike): MuxPay {
  return new MuxPay({ apiKey: API_KEY, baseUrl: BASE, fetch });
}

const customer = {
  id: CUSTOMER_ID,
  externalId: "acme",
  name: "Acme",
  metadata: { tier: "gold" },
  createdAt: "2026-12-20T14:03:11.000Z",
};

const asset = {
  id: ASSET_ID,
  network: "testnet",
  sacContractId: SAC_CONTRACT_ID,
  code: "MUXUSD",
  issuer: null,
  decimals: 7,
};

const vault = {
  id: VAULT_ID,
  network: "testnet",
  contractId: VAULT_CONTRACT_ID,
  wasmHash: "a".repeat(64),
  status: "verified",
  registeredFromLedger: "6306900",
  createdAt: "2026-12-20T14:03:11.000Z",
  assets: [{ assetId: ASSET_ID, enabled: true }],
};

const destination = {
  id: DESTINATION_ID,
  customerId: CUSTOMER_ID,
  vaultId: VAULT_ID,
  muxId: "18446744073709551615",
  wAddress: "WAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  label: "Invoice 42",
  createdAt: "2026-12-20T14:03:11.000Z",
};

const endpoint = {
  id: ENDPOINT_ID,
  url: "https://receiver.example.com/hooks",
  events: ["payment.confirmed"],
  status: "active",
  createdAt: "2026-12-20T14:03:11.000Z",
  disabledAt: null,
};

describe("customers resource", () => {
  it("creates a customer with a POST body and Idempotency-Key", async () => {
    const { fetch, calls } = scripted({ status: 201, body: customer });
    const input = { externalId: "acme", name: "Acme", metadata: { tier: "gold" } };

    const result = await client(fetch).customers.create(input);

    expect(result).toEqual(customer);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url.toString()).toBe(`${BASE}/v1/customers`);
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.body).toEqual(input);
    expect(calls[0]?.headers.Authorization).toBe(`Bearer ${API_KEY}`);
    expect(calls[0]?.headers["Idempotency-Key"]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("passes a caller-supplied idempotency key through", async () => {
    const { fetch, calls } = scripted({ status: 201, body: customer });

    await client(fetch).customers.create({ name: "Acme" }, { idempotencyKey: "retry-key-1" });

    expect(calls[0]?.headers["Idempotency-Key"]).toBe("retry-key-1");
  });

  it("lists customers with cursor pagination and a page() escape hatch", async () => {
    const second = { ...customer, id: "0192f1c0-0000-7000-8000-000000000011" };
    const { fetch, calls } = scripted({ body: { data: [customer], nextCursor: "next-cursor" } }, { body: { data: [second], nextCursor: null } });
    const muxpay = client(fetch);

    const seen: string[] = [];
    for await (const item of muxpay.customers.list({ limit: 1 })) seen.push(item.id);

    expect(seen).toEqual([customer.id, second.id]);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.url.pathname).toBe("/v1/customers");
    expect(calls[0]?.url.searchParams.get("limit")).toBe("1");
    expect(calls[1]?.url.searchParams.get("cursor")).toBe("next-cursor");

    const page = await muxpay.customers.list().page({ limit: 5, cursor: "second-page" });
    expect(page).toEqual({ data: [second], nextCursor: null });
    expect(calls[2]?.url.searchParams.get("limit")).toBe("5");
    expect(calls[2]?.url.searchParams.get("cursor")).toBe("second-page");
  });

  it("gets one customer", async () => {
    const { fetch, calls } = scripted({ body: customer });

    const result = await client(fetch).customers.get(CUSTOMER_ID);

    expect(result).toEqual(customer);
    expect(calls[0]?.url.toString()).toBe(`${BASE}/v1/customers/${CUSTOMER_ID}`);
    expect(calls[0]?.init.method).toBe("GET");
  });

  it("updates a customer with a PATCH body", async () => {
    const updated = { ...customer, name: null };
    const { fetch, calls } = scripted({ body: updated });

    const result = await client(fetch).customers.update(CUSTOMER_ID, { name: null });

    expect(result).toEqual(updated);
    expect(calls[0]?.url.toString()).toBe(`${BASE}/v1/customers/${CUSTOMER_ID}`);
    expect(calls[0]?.init.method).toBe("PATCH");
    expect(calls[0]?.body).toEqual({ name: null });
    expect(calls[0]?.headers["Idempotency-Key"]).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("assets resource", () => {
  it("registers an asset", async () => {
    const { fetch, calls } = scripted({ status: 201, body: asset });
    const input = { network: "testnet" as const, sacContractId: SAC_CONTRACT_ID };

    const result = await client(fetch).assets.register(input);

    expect(result).toEqual(asset);
    expect(calls[0]?.url.toString()).toBe(`${BASE}/v1/assets`);
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.body).toEqual(input);
    expect(calls[0]?.headers["Idempotency-Key"]).toBeDefined();
  });

  it("lists registered assets", async () => {
    const { fetch, calls } = scripted({ body: { data: [asset], nextCursor: null } });

    const page = await client(fetch).assets.list({ limit: 20 }).page();

    expect(page).toEqual({ data: [asset], nextCursor: null });
    expect(calls[0]?.url.pathname).toBe("/v1/assets");
    expect(calls[0]?.url.searchParams.get("limit")).toBe("20");
    expect(calls[0]?.init.method).toBe("GET");
  });
});

describe("vaults resource", () => {
  it("registers a vault", async () => {
    const { fetch, calls } = scripted({ status: 201, body: vault });
    const input = { network: "testnet" as const, contractId: VAULT_CONTRACT_ID };

    const result = await client(fetch).vaults.register(input);

    expect(result).toEqual(vault);
    expect(calls[0]?.url.toString()).toBe(`${BASE}/v1/vaults`);
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.body).toEqual(input);
    expect(calls[0]?.headers["Idempotency-Key"]).toBeDefined();
  });

  it("lists vaults", async () => {
    const { fetch, calls } = scripted({ body: { data: [vault], nextCursor: "next-vault" } });

    const page = await client(fetch).vaults.list({ cursor: "first" }).page();

    expect(page).toEqual({ data: [vault], nextCursor: "next-vault" });
    expect(calls[0]?.url.pathname).toBe("/v1/vaults");
    expect(calls[0]?.url.searchParams.get("cursor")).toBe("first");
  });

  it("gets one vault", async () => {
    const { fetch, calls } = scripted({ body: vault });

    const result = await client(fetch).vaults.get(VAULT_ID);

    expect(result).toEqual(vault);
    expect(calls[0]?.url.toString()).toBe(`${BASE}/v1/vaults/${VAULT_ID}`);
    expect(calls[0]?.init.method).toBe("GET");
  });

  it("enables an asset on a vault from an object or an asset id", async () => {
    const enabled = { vaultId: VAULT_ID, assetId: ASSET_ID, enabled: true };
    const { fetch, calls } = scripted({ status: 201, body: enabled }, { body: enabled });
    const muxpay = client(fetch);

    const first = await muxpay.vaults.enableAsset(VAULT_ID, { assetId: ASSET_ID });
    const second = await muxpay.vaults.enableAsset(VAULT_ID, ASSET_ID);

    expect(first).toEqual(enabled);
    expect(second).toEqual(enabled);
    for (const call of calls) {
      expect(call.url.toString()).toBe(`${BASE}/v1/vaults/${VAULT_ID}/assets`);
      expect(call.init.method).toBe("POST");
      expect(call.body).toEqual({ assetId: ASSET_ID });
      expect(call.headers["Idempotency-Key"]).toBeDefined();
    }
  });
});

describe("destinations resource", () => {
  it("creates a destination and returns its W address", async () => {
    const { fetch, calls } = scripted({ status: 201, body: destination });
    const input = { customerId: CUSTOMER_ID, vaultId: VAULT_ID, label: "Invoice 42" };

    const result = await client(fetch).destinations.create(input);

    expect(result).toEqual(destination);
    expect(result.wAddress).toBe(destination.wAddress);
    expect(result.muxId).toBe("18446744073709551615");
    expect(typeof result.wAddress).toBe("string");
    expect(calls[0]?.url.toString()).toBe(`${BASE}/v1/destinations`);
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.body).toEqual(input);
    expect(calls[0]?.headers["Idempotency-Key"]).toBeDefined();
  });

  it("lists destinations and maps customerId and vaultId filters", async () => {
    const { fetch, calls } = scripted({ body: { data: [destination], nextCursor: "next-destination" } }, { body: { data: [], nextCursor: null } });
    const muxpay = client(fetch);

    const first = await muxpay.destinations.list({ customerId: CUSTOMER_ID, vaultId: VAULT_ID, limit: 2 }).page();
    expect(first).toEqual({ data: [destination], nextCursor: "next-destination" });
    expect(calls[0]?.url.pathname).toBe("/v1/destinations");
    expect(calls[0]?.url.searchParams.get("customerId")).toBe(CUSTOMER_ID);
    expect(calls[0]?.url.searchParams.get("vaultId")).toBe(VAULT_ID);
    expect(calls[0]?.url.searchParams.get("limit")).toBe("2");

    const second = await muxpay.destinations.list({ customerId: CUSTOMER_ID, vaultId: VAULT_ID }).page({ cursor: "next-destination" });
    expect(second).toEqual({ data: [], nextCursor: null });
    expect(calls[1]?.url.searchParams.get("customerId")).toBe(CUSTOMER_ID);
    expect(calls[1]?.url.searchParams.get("vaultId")).toBe(VAULT_ID);
    expect(calls[1]?.url.searchParams.get("cursor")).toBe("next-destination");
  });

  it("gets one destination", async () => {
    const { fetch, calls } = scripted({ body: destination });

    const result = await client(fetch).destinations.get(DESTINATION_ID);

    expect(result).toEqual(destination);
    expect(calls[0]?.url.toString()).toBe(`${BASE}/v1/destinations/${DESTINATION_ID}`);
    expect(calls[0]?.init.method).toBe("GET");
  });
});

describe("webhookEndpoints resource", () => {
  it("creates a webhook endpoint without Idempotency-Key and returns its secret", async () => {
    const created = { ...endpoint, secret: "shown-once-placeholder" };
    const { fetch, calls } = scripted({ status: 201, body: created });
    const input = { url: "https://receiver.example.com/hooks", events: ["payment.confirmed" as const] };

    const result = await client(fetch).webhookEndpoints.create(input);

    expect(result).toEqual(created);
    expect(result.secret).toBe("shown-once-placeholder");
    expect(calls[0]?.url.toString()).toBe(`${BASE}/v1/webhook-endpoints`);
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.body).toEqual(input);
    expect(calls[0]?.headers["Idempotency-Key"]).toBeUndefined();
  });

  it("lists webhook endpoints", async () => {
    const { fetch, calls } = scripted({ body: { data: [endpoint] } });

    const result = await client(fetch).webhookEndpoints.list();

    expect(result).toEqual({ data: [endpoint] });
    expect(calls[0]?.url.toString()).toBe(`${BASE}/v1/webhook-endpoints`);
    expect(calls[0]?.init.method).toBe("GET");
  });

  it("rotates a signing secret with POST and no Idempotency-Key, and returns the new secret once", async () => {
    const rotated = { ...endpoint, secret: "rotated-placeholder", previousSecretExpiresAt: "2026-12-22T10:00:00.000Z" };
    const { fetch, calls } = scripted({ body: rotated });

    const result = await client(fetch).webhookEndpoints.rotateSecret(ENDPOINT_ID);

    expect(result).toEqual(rotated);
    expect(calls[0]?.url.toString()).toBe(`${BASE}/v1/webhook-endpoints/${ENDPOINT_ID}/rotate-secret`);
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.headers["Idempotency-Key"]).toBeUndefined();
  });

  it("disables a webhook endpoint with DELETE", async () => {
    const disabled = { ...endpoint, status: "disabled", disabledAt: "2026-12-21T10:00:00.000Z" };
    const { fetch, calls } = scripted({ body: disabled });

    const result = await client(fetch).webhookEndpoints.disable(ENDPOINT_ID);

    expect(result).toEqual(disabled);
    expect(calls[0]?.url.toString()).toBe(`${BASE}/v1/webhook-endpoints/${ENDPOINT_ID}`);
    expect(calls[0]?.init.method).toBe("DELETE");
    expect(calls[0]?.headers["Idempotency-Key"]).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("apiKeys resource", () => {
  const KEY_ID = "0192f1c0-7b1a-7000-8000-0000000000e1";
  const key = {
    id: KEY_ID,
    prefix: "0123456789ab",
    scopes: ["read"],
    status: "active",
    createdAt: "2026-12-21T10:00:00.000Z",
    lastUsedAt: null,
    expiresAt: null,
    revokedAt: null,
  };

  it("reads the current key with GET", async () => {
    const { fetch, calls } = scripted({ body: { id: KEY_ID, scopes: ["read"] } });

    expect(await client(fetch).apiKeys.current()).toEqual({ id: KEY_ID, scopes: ["read"] });
    expect(calls[0]?.url.toString()).toBe(`${BASE}/v1/api-keys/current`);
    expect(calls[0]?.init.method).toBe("GET");
  });

  it("lists keys with GET", async () => {
    const { fetch, calls } = scripted({ body: { data: [key] } });

    expect(await client(fetch).apiKeys.list()).toEqual({ data: [key] });
    expect(calls[0]?.url.toString()).toBe(`${BASE}/v1/api-keys`);
    expect(calls[0]?.init.method).toBe("GET");
  });

  it("creates a key without Idempotency-Key and returns the key once", async () => {
    const created = { ...key, key: "shown-once-placeholder" };
    const { fetch, calls } = scripted({ status: 201, body: created });
    const input = { scopes: ["read" as const], expiresInDays: 30 };

    const result = await client(fetch).apiKeys.create(input);

    expect(result).toEqual(created);
    expect(calls[0]?.url.toString()).toBe(`${BASE}/v1/api-keys`);
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.body).toEqual(input);
    expect(calls[0]?.headers["Idempotency-Key"]).toBeUndefined();
  });

  it("revokes a key with DELETE", async () => {
    const revoked = { ...key, status: "revoked", revokedAt: "2026-12-22T10:00:00.000Z" };
    const { fetch, calls } = scripted({ body: revoked });

    expect(await client(fetch).apiKeys.revoke(KEY_ID)).toEqual(revoked);
    expect(calls[0]?.url.toString()).toBe(`${BASE}/v1/api-keys/${KEY_ID}`);
    expect(calls[0]?.init.method).toBe("DELETE");
    expect(calls[0]?.headers["Idempotency-Key"]).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("ids in paths", () => {
  // An id the caller took from user input must stay one path segment: it can neither climb out of the resource nor add a query.
  const HOSTILE = "a/../b?x=1#h";
  const ENCODED = "a%2F..%2Fb%3Fx%3D1%23h";

  it.each([
    ["customers.get", "/v1/customers", (m: MuxPay) => m.customers.get(HOSTILE)],
    ["customers.update", "/v1/customers", (m: MuxPay) => m.customers.update(HOSTILE, { name: "x" })],
    ["destinations.get", "/v1/destinations", (m: MuxPay) => m.destinations.get(HOSTILE)],
    ["vaults.get", "/v1/vaults", (m: MuxPay) => m.vaults.get(HOSTILE)],
    ["webhookEndpoints.disable", "/v1/webhook-endpoints", (m: MuxPay) => m.webhookEndpoints.disable(HOSTILE)],
    ["apiKeys.revoke", "/v1/api-keys", (m: MuxPay) => m.apiKeys.revoke(HOSTILE)],
  ])("%s encodes the id", async (_name, prefix, run) => {
    const { fetch, calls } = scripted({ body: {} });

    await run(client(fetch));

    expect(calls[0]?.url.pathname).toBe(`${prefix}/${ENCODED}`);
    expect(calls[0]?.url.search).toBe("");
    expect(calls[0]?.url.hash).toBe("");
  });

  it("webhookEndpoints.rotateSecret encodes the endpoint id", async () => {
    const { fetch, calls } = scripted({ body: {} });

    await client(fetch).webhookEndpoints.rotateSecret(HOSTILE);

    expect(calls[0]?.url.pathname).toBe(`/v1/webhook-endpoints/${ENCODED}/rotate-secret`);
    expect(calls[0]?.url.search).toBe("");
    expect(calls[0]?.url.hash).toBe("");
  });

  it("vaults.enableAsset encodes the vault id", async () => {
    const { fetch, calls } = scripted({ body: {} });

    await client(fetch).vaults.enableAsset(HOSTILE, ASSET_ID);

    expect(calls[0]?.url.pathname).toBe(`/v1/vaults/${ENCODED}/assets`);
    expect(calls[0]?.url.search).toBe("");
  });
});

describe("pagination options", () => {
  it("starts iterating at the cursor given to list()", async () => {
    const { fetch, calls } = scripted({ body: { data: [customer], nextCursor: null } });

    const seen: string[] = [];
    for await (const item of client(fetch).customers.list({ limit: 1, cursor: "start-here" })) seen.push(item.id);

    expect(seen).toEqual([customer.id]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url.searchParams.get("cursor")).toBe("start-here");
    expect(calls[0]?.url.searchParams.get("limit")).toBe("1");
  });

  it("reads one page with the list() options, and lets the page() options override them one by one", async () => {
    const { fetch, calls } = scripted({ body: { data: [], nextCursor: null } });
    const list = client(fetch).customers.list({ limit: 1, cursor: "from-list" });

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

  it("sends the list() cursor and limit of a destination list, with its filters", async () => {
    const { fetch, calls } = scripted({ body: { data: [], nextCursor: null } });
    const list = client(fetch).destinations.list({ customerId: CUSTOMER_ID, limit: 3, cursor: "dest-cursor" });

    await list.page();
    for await (const item of list) void item;

    for (const call of calls) {
      expect(call.url.searchParams.get("limit")).toBe("3");
      expect(call.url.searchParams.get("cursor")).toBe("dest-cursor");
      expect(call.url.searchParams.get("customerId")).toBe(CUSTOMER_ID);
    }
    expect(calls).toHaveLength(2);
  });
});
