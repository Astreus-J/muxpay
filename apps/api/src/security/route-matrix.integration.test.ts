import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, fakeStrkey, fakeWasmHash, shouldRunDatabaseTests, type TestDatabase } from "../database/test-database.js";
import { postPayment } from "../ledger/payment-posting.js";
import { insertPaymentRow } from "../testing/payment-rows.js";
import { createTestApp, type TestApp } from "../testing/test-app.js";

/**
 * QA-09: every tenant-facing route, attacked the same two ways, from the published OpenAPI document so a route added later
 * has to be classified here or the completeness test fails.
 *  - Cross-tenant: tenant B, with every scope, names tenant A's ids in the path, the body or a filter. Answer: 404 (never 403,
 *    never 200, never a message that says the id exists), and nothing of A changes.
 *  - Scopes: a key with `read` only, with `write` only, and with `read` and `write` but not `admin`.
 */

const OPENAPI = JSON.parse(readFileSync(new URL("../../../../docs/api/openapi.json", import.meta.url), "utf8")) as {
  paths: Record<string, Record<string, unknown>>;
};
const METHODS = ["get", "post", "put", "patch", "delete"];
const OPERATIONS = Object.entries(OPENAPI.paths)
  .filter(([path]) => path.startsWith("/v1/"))
  .flatMap(([path, item]) => METHODS.filter((method) => method in item).map((method) => `${method.toUpperCase()} ${path}`))
  .sort();

/** Operations that need `admin` on top of `write` (docs/security/api-security.md). */
const ADMIN = new Set([
  "POST /v1/assets",
  "POST /v1/vaults",
  "POST /v1/vaults/{id}/assets",
  "POST /v1/adjustments",
  "POST /v1/payments/{id}/assignment",
  "POST /v1/payments/{id}/reversal",
  "POST /v1/webhook-endpoints",
  "GET /v1/webhook-endpoints",
  "DELETE /v1/webhook-endpoints/{id}",
  "POST /v1/webhook-endpoints/{id}/rotate-secret",
  "GET /v1/api-keys",
  "POST /v1/api-keys",
  "DELETE /v1/api-keys/{id}",
]);

/** What tenant A owns, in every table the API reads. */
interface Owned {
  tenantId: string;
  key: string;
  keyId: string;
  vaultId: string;
  contractId: string;
  assetId: string;
  customerId: string;
  destinationId: string;
  paymentId: string;
  endpointId: string;
  deliveryId: string;
}

let db: TestDatabase;
let api: TestApp;
let seed = 70_000;
const next = (): number => ++seed;

beforeAll(async () => {
  if (!shouldRunDatabaseTests) return;
  db = await createTestDatabase();
  api = await createTestApp(db.url, db.prisma);
}, 60_000);
afterAll(async () => {
  if (api) await api.close();
  if (db) await db.drop();
});

async function own(name: string, assetId?: string): Promise<Owned> {
  const seeded = await api.tenantKey(name, ["read", "write", "admin"]);
  const tenantId = seeded.tenantId;
  const n = next();
  const contractId = fakeStrkey("C", n);
  const vault = await db.prisma.vault.create({ data: { tenantId, network: "testnet", contractId, wasmHash: fakeWasmHash(n), status: "verified" } });
  const asset =
    assetId ?? (await db.prisma.asset.create({ data: { network: "testnet", sacContractId: fakeStrkey("C", next()), code: "MUXUSD", decimals: 7 } })).id;
  await db.prisma.vaultAsset.create({ data: { vaultId: vault.id, assetId: asset } });
  const customer = await db.prisma.customer.create({ data: { tenantId, externalId: `${name}-customer` } });
  const destination = await db.prisma.destination.create({
    data: { tenantId, customerId: customer.id, vaultId: vault.id, muxId: "1", wAddress: fakeStrkey("W", n) },
  });
  const paymentId = await insertPaymentRow(db.pool, {
    tenantId,
    vaultId: vault.id,
    assetId: asset,
    customerId: customer.id,
    destinationId: destination.id,
    amount: "100",
  });
  await db.prisma.$transaction((tx) => postPayment(tx, { tenantId, paymentId, vaultId: vault.id, assetId: asset, amount: 100n, customerId: customer.id }));
  const endpoint = await db.prisma.webhookEndpoint.create({
    data: {
      tenantId,
      url: `https://hooks.example.test/${name}`,
      events: ["reconciliation.mismatch"],
      secretCiphertext: new Uint8Array(32).fill(7),
      secretKeyId: `k_${"0".repeat(16)}`,
    },
  });
  const eventId = `evt_${randomBytes(16).toString("hex")}`;
  await db.prisma.webhookEvent.create({
    data: { id: eventId, tenantId, type: "reconciliation.mismatch", dedupeKey: `k:${eventId}`, payload: { id: eventId } },
  });
  const delivery = await db.prisma.webhookDelivery.create({
    data: { tenantId, eventId, endpointId: endpoint.id, status: "failed", attemptCount: 1, nextAttemptAt: null },
  });
  return {
    tenantId,
    key: seeded.key,
    keyId: seeded.keyId,
    vaultId: vault.id,
    contractId,
    assetId: asset,
    customerId: customer.id,
    destinationId: destination.id,
    paymentId,
    endpointId: endpoint.id,
    deliveryId: delivery.id,
  };
}

/** Everything about A that an attack could change, read straight from the database. */
async function snapshot(a: Owned): Promise<unknown> {
  const [customer, vault, vaultAssets, destinations, payment, endpoint, delivery, journals, postings, audits, events, apiKeys] = await Promise.all([
    db.prisma.customer.findUnique({ where: { id: a.customerId } }),
    db.prisma.vault.findUnique({ where: { id: a.vaultId } }),
    db.prisma.vaultAsset.findMany({ where: { vaultId: a.vaultId } }),
    db.prisma.destination.findMany({ where: { tenantId: a.tenantId } }),
    db.prisma.payment.findUnique({ where: { id: a.paymentId } }),
    db.prisma.webhookEndpoint.findUnique({ where: { id: a.endpointId } }),
    db.prisma.webhookDelivery.findUnique({ where: { id: a.deliveryId } }),
    db.prisma.journal.count({ where: { tenantId: a.tenantId } }),
    db.prisma.posting.count({ where: { tenantId: a.tenantId } }),
    db.prisma.auditLog.count({ where: { tenantId: a.tenantId } }),
    db.prisma.webhookEvent.count({ where: { tenantId: a.tenantId } }),
    db.prisma.apiKey.findMany({ where: { tenantId: a.tenantId }, select: { id: true, scopes: true, revokedAt: true, expiresAt: true } }),
  ]);
  return JSON.parse(
    JSON.stringify(
      { customer, vault, vaultAssets, destinations, payment, endpoint, delivery, journals, postings, audits, events, apiKeys },
      (_k, v: unknown) => (v instanceof Uint8Array ? Buffer.from(v).toString("hex") : typeof v === "bigint" ? v.toString() : v),
    ),
  );
}

interface Attack {
  /** `METHOD /v1/path` as the OpenAPI document spells it. */
  operation: string;
  /** What the request looks like, with A's ids where B must not be able to use them. */
  request: (a: Owned, b: Owned) => { path: string; body?: unknown };
  /** What B must get. A list answers 200 with none of A's rows; an id of A's answers 404; "other" is not about A's data. */
  answer: 404 | "list" | "other";
}

const ATTACKS: Attack[] = [
  { operation: "GET /v1/customers/{id}", request: (a) => ({ path: `/v1/customers/${a.customerId}` }), answer: 404 },
  { operation: "PATCH /v1/customers/{id}", request: (a) => ({ path: `/v1/customers/${a.customerId}`, body: { name: "taken over" } }), answer: 404 },
  { operation: "GET /v1/customers/{id}/balances", request: (a) => ({ path: `/v1/customers/${a.customerId}/balances` }), answer: 404 },
  { operation: "GET /v1/destinations/{id}", request: (a) => ({ path: `/v1/destinations/${a.destinationId}` }), answer: 404 },
  { operation: "GET /v1/payments/{id}", request: (a) => ({ path: `/v1/payments/${a.paymentId}` }), answer: 404 },
  { operation: "GET /v1/payments/{id}/postings", request: (a) => ({ path: `/v1/payments/${a.paymentId}/postings` }), answer: 404 },
  {
    operation: "POST /v1/payments/{id}/assignment",
    request: (a, b) => ({ path: `/v1/payments/${a.paymentId}/assignment`, body: { customerId: b.customerId, reason: "attack" } }),
    answer: 404,
  },
  { operation: "POST /v1/payments/{id}/reversal", request: (a) => ({ path: `/v1/payments/${a.paymentId}/reversal`, body: { reason: "attack" } }), answer: 404 },
  { operation: "GET /v1/vaults/{id}", request: (a) => ({ path: `/v1/vaults/${a.vaultId}` }), answer: 404 },
  { operation: "GET /v1/vaults/{id}/balances", request: (a) => ({ path: `/v1/vaults/${a.vaultId}/balances` }), answer: 404 },
  { operation: "POST /v1/vaults/{id}/assets", request: (a, b) => ({ path: `/v1/vaults/${a.vaultId}/assets`, body: { assetId: b.assetId } }), answer: 404 },
  { operation: "DELETE /v1/webhook-endpoints/{id}", request: (a) => ({ path: `/v1/webhook-endpoints/${a.endpointId}` }), answer: 404 },
  {
    operation: "POST /v1/webhook-endpoints/{id}/rotate-secret",
    request: (a) => ({ path: `/v1/webhook-endpoints/${a.endpointId}/rotate-secret` }),
    answer: 404,
  },
  { operation: "POST /v1/webhook-deliveries/{id}/redeliver", request: (a) => ({ path: `/v1/webhook-deliveries/${a.deliveryId}/redeliver` }), answer: 404 },
  // A's id inside the body, next to B's own.
  {
    operation: "POST /v1/destinations",
    request: (a, b) => ({ path: "/v1/destinations", body: { customerId: a.customerId, vaultId: b.vaultId } }),
    answer: 404,
  },
  {
    operation: "POST /v1/destinations",
    request: (a, b) => ({ path: "/v1/destinations", body: { customerId: b.customerId, vaultId: a.vaultId } }),
    answer: 404,
  },
  {
    operation: "POST /v1/payments/{id}/assignment",
    request: (a, b) => ({ path: `/v1/payments/${b.paymentId}/assignment`, body: { customerId: a.customerId, reason: "attack" } }),
    answer: 404,
  },
  {
    operation: "POST /v1/adjustments",
    request: (a, b) => ({
      path: "/v1/adjustments",
      body: { vaultId: b.vaultId, assetId: b.assetId, customerId: a.customerId, amount: "1", direction: "credit_customer", reason: "attack" },
    }),
    answer: 404,
  },
  {
    operation: "POST /v1/adjustments",
    request: (a, b) => ({
      path: "/v1/adjustments",
      body: { vaultId: a.vaultId, assetId: a.assetId, customerId: b.customerId, amount: "1", direction: "debit_customer", reason: "attack" },
    }),
    answer: 404,
  },
  { operation: "POST /v1/reconciliations", request: (a) => ({ path: "/v1/reconciliations", body: { vaultId: a.vaultId, assetId: a.assetId } }), answer: 404 },
  // Lists, with and without a filter that names A's ids: B sees none of A's rows.
  { operation: "GET /v1/customers", request: () => ({ path: "/v1/customers?limit=100" }), answer: "list" },
  {
    operation: "GET /v1/destinations",
    request: (a) => ({ path: `/v1/destinations?limit=100&customerId=${a.customerId}&vaultId=${a.vaultId}` }),
    answer: "list",
  },
  {
    operation: "GET /v1/payments",
    request: (a) => ({ path: `/v1/payments?limit=100&customerId=${a.customerId}&vaultId=${a.vaultId}&assetId=${a.assetId}` }),
    answer: "list",
  },
  { operation: "GET /v1/vaults", request: () => ({ path: "/v1/vaults?limit=100" }), answer: "list" },
  { operation: "GET /v1/webhook-endpoints", request: () => ({ path: "/v1/webhook-endpoints?limit=100" }), answer: "list" },
  { operation: "GET /v1/webhook-deliveries", request: (a) => ({ path: `/v1/webhook-deliveries?limit=100&endpointId=${a.endpointId}` }), answer: "list" },
  // Tenant-less by design, or whose answer is about B's own data.
  { operation: "POST /v1/customers", request: () => ({ path: "/v1/customers", body: { externalId: "b-new" } }), answer: "other" },
  {
    operation: "POST /v1/webhook-endpoints",
    request: () => ({ path: "/v1/webhook-endpoints", body: { url: "http://127.0.0.1/", events: ["payment.confirmed"] } }),
    answer: "other",
  },
  { operation: "POST /v1/assets", request: () => ({ path: "/v1/assets", body: { network: "testnet", sacContractId: fakeStrkey("C", 1) } }), answer: "other" },
  { operation: "GET /v1/assets", request: () => ({ path: "/v1/assets?limit=100" }), answer: "other" },
  { operation: "GET /v1/api-keys/current", request: () => ({ path: "/v1/api-keys/current" }), answer: "other" },
  { operation: "GET /v1/api-keys", request: () => ({ path: "/v1/api-keys" }), answer: "list" },
  { operation: "POST /v1/api-keys", request: () => ({ path: "/v1/api-keys", body: { scopes: ["read"] } }), answer: "other" },
  { operation: "DELETE /v1/api-keys/{id}", request: (a) => ({ path: `/v1/api-keys/${a.keyId}` }), answer: 404 },
  { operation: "POST /v1/vaults", request: (a) => ({ path: "/v1/vaults", body: { network: "testnet", contractId: a.contractId } }), answer: "other" },
];

const METHOD_OF = (operation: string): string => operation.split(" ")[0] ?? "GET";

describe.skipIf(!shouldRunDatabaseTests)("every tenant-facing route", { tags: ["integration"] }, () => {
  it("is classified: each operation of the published OpenAPI document has an attack below, so a new route cannot skip the review", () => {
    const attacked = new Set(ATTACKS.map((attack) => attack.operation));
    expect(OPERATIONS.filter((operation) => !attacked.has(operation))).toEqual([]);
    expect([...attacked].filter((operation) => !OPERATIONS.includes(operation))).toEqual([]);
    expect([...ADMIN].filter((operation) => !OPERATIONS.includes(operation))).toEqual([]);
  });

  describe("cross-tenant", () => {
    let a: Owned;
    let b: Owned;
    let before: unknown;
    const answers: Record<string, { status: number; text: string }> = {};

    beforeAll(async () => {
      a = await own("tenant-a");
      b = await own("tenant-b", a.assetId);
      before = await snapshot(a);
      for (const [index, attack] of ATTACKS.entries()) {
        const { path, body } = attack.request(a, b);
        const res = await api.call(path, { method: METHOD_OF(attack.operation), key: b.key, ...(body === undefined ? {} : { body }) });
        answers[`${index} ${attack.operation}`] = { status: res.status, text: await res.text() };
      }
    }, 120_000);

    it.each(ATTACKS.map((attack, index) => [`${index} ${attack.operation}`, attack] as const))("%s", (key, attack) => {
      const got = answers[key];
      if (got === undefined) throw new Error("no answer recorded");
      if (attack.answer === 404) {
        expect(got.status, got.text).toBe(404);
        expect(JSON.parse(got.text)).toMatchObject({ code: "not_found" });
      } else if (attack.answer === "list") {
        expect(got.status, got.text).toBe(200);
        // B has rows of its own, so the list is not empty: what matters is that none of A's ids is in it.

        for (const owned of [a.customerId, a.destinationId, a.paymentId, a.vaultId, a.endpointId, a.deliveryId, a.keyId]) expect(got.text).not.toContain(owned);
      }
    });

    it("never writes in answer to an attack: tenant A's rows, books, events and audit entries are exactly as they were", async () => {
      expect(await snapshot(a)).toEqual(before);
    });

    it("never tells B who owns what: no tenant id and no secret field in any answer", () => {
      for (const [key, got] of Object.entries(answers)) {
        for (const forbidden of [a.tenantId, "secretCiphertext", "secret_ciphertext"]) expect(got.text, key).not.toContain(forbidden);
      }
    });

    it("answers a vault registered by another tenant without saying whose it is", () => {
      const got = answers[`${ATTACKS.findIndex((attack) => attack.operation === "POST /v1/vaults")} POST /v1/vaults`];
      expect(got).toBeDefined();
      expect([409, 422]).toContain(got?.status);
      expect(got?.text).not.toContain(a.tenantId);
    });

    it("keeps B's own data reachable: the same requests with B's ids answer 200", async () => {
      for (const path of [`/v1/customers/${b.customerId}`, `/v1/destinations/${b.destinationId}`, `/v1/payments/${b.paymentId}`, `/v1/vaults/${b.vaultId}`]) {
        expect((await api.call(path, { key: b.key })).status, path).toBe(200);
      }
    });
  });

  describe("scopes", () => {
    let keys: { read: string; write: string; readWrite: string; admin: string };
    let a: Owned;

    beforeAll(async () => {
      a = await own("scopes-owner");
      keys = {
        read: (await api.tenantKey("scopes-read", ["read"])).key,
        write: (await api.tenantKey("scopes-write", ["write"])).key,
        readWrite: (await api.tenantKey("scopes-rw", ["read", "write"])).key,
        admin: (await api.tenantKey("scopes-admin", ["admin"])).key,
      };
    }, 60_000);

    const status = async (operation: string, key: string): Promise<number> => {
      const [method = "GET", template = ""] = operation.split(" ");
      const path = template.replace("{id}", a.customerId);
      return (await api.call(path, { method, key, ...(method === "GET" || method === "DELETE" ? {} : { body: {} }) })).status;
    };

    it("refuses a read-only key on every operation that is not a GET, before the request is looked at", async () => {
      for (const operation of OPERATIONS.filter((op) => METHOD_OF(op) !== "GET")) expect(await status(operation, keys.read), operation).toBe(403);
    });

    it("refuses a key without `read` on every GET", async () => {
      for (const operation of OPERATIONS.filter((op) => METHOD_OF(op) === "GET")) expect(await status(operation, keys.write), operation).toBe(403);
    });

    it("refuses a key with read and write but not admin on exactly the admin operations", async () => {
      for (const operation of OPERATIONS) {
        const got = await status(operation, keys.readWrite);
        if (ADMIN.has(operation)) expect(got, operation).toBe(403);
        else expect(got, operation).not.toBe(403);
      }
    });

    it("does not let `admin` alone stand in for `read` or `write`", async () => {
      for (const operation of OPERATIONS) expect(await status(operation, keys.admin), operation).toBe(403);
    });
  });
});
