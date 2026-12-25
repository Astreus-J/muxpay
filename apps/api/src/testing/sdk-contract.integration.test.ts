import { randomBytes } from "node:crypto";
import { StrKey } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  AuthenticationError,
  ConflictError,
  MuxPay,
  NotFoundError,
  PermissionError,
  ValidationError,
  type Asset,
  type Customer,
  type Destination,
  type Payment,
  type Vault,
} from "@muxpay/sdk";
import {
  apiKeyListSchema,
  assetSchema,
  balancesSchema,
  createdApiKeySchema,
  createdWebhookEndpointSchema,
  customerSchema,
  destinationSchema,
  paymentPostingsSchema,
  paymentSchema,
  rotatedWebhookEndpointSchema,
  vaultSchema,
} from "@muxpay/shared";
import { postPayment } from "../ledger/payment-posting.js";
import { createTestDatabase, fakeWasmHash, shouldRunDatabaseTests, type TestDatabase } from "../database/test-database.js";
import { differences, loadSpec, responseSchema } from "./openapi-conformance.js";
import { insertPaymentRow } from "./payment-rows.js";
import { createTestApp, type TestApp } from "./test-app.js";

/**
 * The contract between the SDK and the API (issue K-05): the real SDK, against the real HTTP application on a test
 * database, and every response it hands back checked against the OpenAPI document the repository publishes. A field
 * renamed, dropped or retyped in the API fails here, in the SDK's own terms, before a customer's code does.
 */
const spec = loadSpec();

/** Parses with the schema of `@muxpay/shared` (the one the SDK's types come from), refusing a field it does not name. */
function parsesStrictly(schema: { strict(): { parse(value: unknown): unknown } }, value: unknown): void {
  expect(() => schema.strict().parse(value)).not.toThrow();
}

/** What the spec says about the response of an operation: the lines that differ from what the SDK returned (none when it conforms). */
function conforms(path: string, method: string, status: number, value: unknown): string[] {
  return differences(spec, responseSchema(spec, path, method, status), value);
}

describe.skipIf(!shouldRunDatabaseTests)("SDK against the API", { tags: ["integration"] }, () => {
  let db: TestDatabase;
  let api: TestApp;
  let mux: MuxPay;
  let readOnly: MuxPay;
  let tenantId: string;
  let vault: Vault;
  let asset: Asset;
  let customer: Customer;
  let destination: Destination;
  let paymentId: string;

  const client = (key: string): MuxPay => new MuxPay({ baseUrl: api.baseUrl, apiKey: key, maxRetries: 0 });

  beforeAll(async () => {
    db = await createTestDatabase();
    api = await createTestApp(db.url, db.prisma);
    const admin = await api.tenantKey("contract", ["read", "write", "admin"]);
    tenantId = admin.tenantId;
    mux = client(admin.key);
    readOnly = client((await api.tenantKey("contract-reader", ["read"])).key);

    const vaultRow = await db.prisma.vault.create({
      data: { tenantId, network: "testnet", contractId: StrKey.encodeContract(randomBytes(32)), wasmHash: fakeWasmHash(1), status: "verified" },
    });
    const assetRow = await db.prisma.asset.create({
      data: {
        network: "testnet",
        sacContractId: StrKey.encodeContract(randomBytes(32)),
        code: "MUXUSD",
        issuer: "GB5FCYPSK4ET44OVBXLJHWFW5LNG3ZLPUFSJTJBCGIM43JIU4RGYRLCH",
        decimals: 7,
      },
    });
    // The registry routes need the chain to answer; the reads below do not, so the vault and the asset are rows.
    vault = await mux.vaults.get(vaultRow.id);
    asset = await firstOf(mux.assets.list());
    expect(asset.id).toBe(assetRow.id);
    await mux.vaults.enableAsset(vault.id, asset.id);
    customer = await mux.customers.create({ externalId: "alice", name: "Alice", metadata: { plan: "pro" } });
    destination = await mux.destinations.create({ customerId: customer.id, vaultId: vault.id, label: "main" });

    paymentId = await insertPaymentRow(db.pool, {
      tenantId,
      vaultId: vault.id,
      assetId: asset.id,
      customerId: customer.id,
      destinationId: destination.id,
      amount: "250000000",
      fromAddress: "GB5FCYPSK4ET44OVBXLJHWFW5LNG3ZLPUFSJTJBCGIM43JIU4RGYRLCH",
    });
    await db.prisma.$transaction((tx) =>
      postPayment(tx, { tenantId, paymentId, vaultId: vault.id, assetId: asset.id, amount: 250000000n, customerId: customer.id }),
    );
  }, 60_000);

  afterAll(async () => {
    await api?.close();
    await db?.drop();
  });

  async function firstOf<T>(items: AsyncIterable<T>): Promise<T> {
    for await (const item of items) return item;
    throw new Error("The list is empty.");
  }

  describe("what each resource returns is what the spec publishes", () => {
    it("customers: create, read, update and list", async () => {
      const created = await mux.customers.create({ externalId: "bob", name: "Bob" });
      expect(conforms("/v1/customers", "post", 201, created)).toEqual([]);
      parsesStrictly(customerSchema, created);
      expect(conforms("/v1/customers/{id}", "get", 200, await mux.customers.get(created.id))).toEqual([]);
      const updated = await mux.customers.update(created.id, { name: "Robert" });
      expect(conforms("/v1/customers/{id}", "patch", 200, updated)).toEqual([]);
      expect(updated.name).toBe("Robert");
      expect(conforms("/v1/customers", "get", 200, await mux.customers.list({ limit: 2 }).page())).toEqual([]);
    });

    it("customer balances: the ledger's view of what the customer was credited", async () => {
      const balances = await mux.customers.balances(customer.id);
      expect(conforms("/v1/customers/{id}/balances", "get", 200, balances)).toEqual([]);
      parsesStrictly(balancesSchema, balances);
      expect(balances).toEqual({ customerId: customer.id, balances: [{ assetId: asset.id, amount: "250000000" }] });
    });

    it("destinations: allocate, read and list", async () => {
      expect(conforms("/v1/destinations", "post", 201, destination)).toEqual([]);
      expect(conforms("/v1/destinations/{id}", "get", 200, await mux.destinations.get(destination.id))).toEqual([]);
      expect(conforms("/v1/destinations", "get", 200, await mux.destinations.list({ customerId: customer.id }).page())).toEqual([]);
      parsesStrictly(destinationSchema, destination);
      expect(destination.wAddress.startsWith("W")).toBe(true);
    });

    it("payments: read one and list, with the chain evidence", async () => {
      const payment: Payment = await mux.payments.get(paymentId);
      expect(conforms("/v1/payments/{id}", "get", 200, payment)).toEqual([]);
      parsesStrictly(paymentSchema, payment);
      expect(payment).toMatchObject({ id: paymentId, status: "confirmed", customerId: customer.id, destinationId: destination.id, amount: "250000000" });
      expect(conforms("/v1/payments", "get", 200, await mux.payments.list().page())).toEqual([]);
      const postings = await mux.payments.postings(paymentId);
      expect(conforms("/v1/payments/{id}/postings", "get", 200, postings)).toEqual([]);
      parsesStrictly(paymentPostingsSchema, postings);
      expect(postings.journals.map((journal) => journal.kind)).toEqual(["payment"]);
    });

    it("vaults and assets: read, list and enable an asset", async () => {
      expect(conforms("/v1/vaults/{id}", "get", 200, await mux.vaults.get(vault.id))).toEqual([]);
      parsesStrictly(vaultSchema, await mux.vaults.get(vault.id));
      parsesStrictly(assetSchema, asset);
      expect(conforms("/v1/vaults", "get", 200, await mux.vaults.list().page())).toEqual([]);
      expect(conforms("/v1/assets", "get", 200, await mux.assets.list().page())).toEqual([]);
      expect(conforms("/v1/vaults/{id}/assets", "post", 201, await mux.vaults.enableAsset(vault.id, asset.id))).toEqual([]);
    });

    it("webhook endpoints: register (the secret comes once), list and disable", async () => {
      const created = await mux.webhookEndpoints.create({ url: "https://hooks.example.com/muxpay", events: ["payment.confirmed"] });
      expect(conforms("/v1/webhook-endpoints", "post", 201, created)).toEqual([]);
      parsesStrictly(createdWebhookEndpointSchema, created);
      expect(created.secret).toMatch(/^whsec_/);
      const listed = await mux.webhookEndpoints.list();
      expect(conforms("/v1/webhook-endpoints", "get", 200, listed)).toEqual([]);
      expect(JSON.stringify(listed)).not.toContain(created.secret);
      const rotated = await mux.webhookEndpoints.rotateSecret(created.id);
      expect(conforms("/v1/webhook-endpoints/{id}/rotate-secret", "post", 200, rotated)).toEqual([]);
      parsesStrictly(rotatedWebhookEndpointSchema, rotated);
      expect(rotated.secret).not.toBe(created.secret);
      const disabled = await mux.webhookEndpoints.disable(created.id);
      expect(conforms("/v1/webhook-endpoints/{id}", "delete", 200, disabled)).toEqual([]);
      expect(disabled.status).toBe("disabled");
    });

    it("api keys: the current key, create (the key comes once), list and revoke", async () => {
      const current = await mux.apiKeys.current();
      expect(conforms("/v1/api-keys/current", "get", 200, current)).toEqual([]);
      const created = await mux.apiKeys.create({ scopes: ["read"], expiresInDays: 7 });
      expect(conforms("/v1/api-keys", "post", 201, created)).toEqual([]);
      parsesStrictly(createdApiKeySchema, created);
      expect(created.key).toMatch(/^mpk_/);
      const listed = await mux.apiKeys.list();
      expect(conforms("/v1/api-keys", "get", 200, listed)).toEqual([]);
      parsesStrictly(apiKeyListSchema, listed);
      expect(listed.data.find((item) => item.id === created.id)).toMatchObject({ scopes: ["read"], status: "active" });
      expect(JSON.stringify(listed)).not.toContain(created.key);
      const revoked = await mux.apiKeys.revoke(created.id);
      expect(conforms("/v1/api-keys/{id}", "delete", 200, revoked)).toEqual([]);
      expect(revoked.status).toBe("revoked");
      await expect(client(created.key).apiKeys.current()).rejects.toBeInstanceOf(AuthenticationError);
      await expect(mux.apiKeys.revoke(current.id)).rejects.toBeInstanceOf(ConflictError);
    });
  });

  describe("pagination", () => {
    it("walks every page in order, with the cursor the API gives, and stops at the end", async () => {
      for (const n of [1, 2, 3, 4, 5]) await mux.customers.create({ externalId: `page-${n}`, name: `Page ${n}` });
      const first = await mux.customers.list({ limit: 2 }).page();
      expect(first.data).toHaveLength(2);
      expect(first.nextCursor).not.toBeNull();

      const walked: string[] = [];
      for await (const item of mux.customers.list({ limit: 2 })) walked.push(item.externalId ?? "");
      const pages = walked.filter((id) => id.startsWith("page-"));
      expect(pages).toEqual(["page-1", "page-2", "page-3", "page-4", "page-5"]);
      expect(new Set(walked).size).toBe(walked.length);
    });

    it("sends filters on every page", async () => {
      await insertPaymentRow(db.pool, { tenantId, vaultId: vault.id, assetId: asset.id, customerId: null, amount: "1" });
      const unattributed: Payment[] = [];
      for await (const payment of mux.payments.list({ status: "unattributed", limit: 1 })) unattributed.push(payment);
      expect(unattributed).toHaveLength(1);
      expect(unattributed[0]?.customerId).toBeNull();
    });
  });

  describe("errors are typed, with the API's code", () => {
    it("a record that is not there is a NotFoundError", async () => {
      const error = await mux.customers.get("0198f2c4-7b1a-7c3e-8d2f-5a6b7c8d9e0f").catch((e: unknown) => e);
      expect(error).toBeInstanceOf(NotFoundError);
      expect(error).toMatchObject({ status: 404, code: "not_found" });
    });

    it("a wrong key is an AuthenticationError and a key without the scope a PermissionError", async () => {
      const wrong = await client("mpk_aaaaaaaa_not-a-real-secret")
        .customers.list()
        .page()
        .catch((e: unknown) => e);
      expect(wrong).toBeInstanceOf(AuthenticationError);
      expect(wrong).toMatchObject({ status: 401 });
      const forbidden = await readOnly.customers.create({ externalId: "nope" }).catch((e: unknown) => e);
      expect(forbidden).toBeInstanceOf(PermissionError);
      expect(forbidden).toMatchObject({ status: 403 });
    });

    it("a body the API refuses is a ValidationError, and a second customer with the same external id a ConflictError", async () => {
      const invalid = await mux.customers.create({ externalId: "" }).catch((e: unknown) => e);
      expect(invalid).toBeInstanceOf(ValidationError);
      const duplicate = await mux.customers.create({ externalId: "alice" }).catch((e: unknown) => e);
      expect(duplicate).toBeInstanceOf(ConflictError);
      expect(duplicate).toMatchObject({ status: 409, code: "conflict" });
    });
  });

  describe("idempotency", () => {
    it("repeats a create with the same key and gets the same customer, once", async () => {
      const first = await mux.customers.create({ externalId: "idem", name: "Idem" }, { idempotencyKey: "contract-idem-1" });
      const again = await mux.customers.create({ externalId: "idem", name: "Idem" }, { idempotencyKey: "contract-idem-1" });
      expect(again).toEqual(first);
      let count = 0;
      for await (const item of mux.customers.list({ limit: 100 })) if (item.externalId === "idem") count += 1;
      expect(count).toBe(1);
    });

    it("refuses the same key with another body", async () => {
      await mux.customers.create({ externalId: "idem-2" }, { idempotencyKey: "contract-idem-2" });
      const error = await mux.customers.create({ externalId: "idem-3" }, { idempotencyKey: "contract-idem-2" }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ValidationError);
      expect(error).toMatchObject({ status: 422, code: "idempotency_key_reuse" });
    });
  });

  it("another tenant's key sees none of this tenant's records", async () => {
    const other = client((await api.tenantKey("someone-else", ["read", "write", "admin"])).key);
    expect((await other.customers.list().page()).data).toEqual([]);
    expect(await other.payments.get(paymentId).catch((e: unknown) => e)).toBeInstanceOf(NotFoundError);
  });
});
