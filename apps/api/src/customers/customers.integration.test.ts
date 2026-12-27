import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, shouldRunDatabaseTests, type TestDatabase } from "../database/test-database.js";
import { createTestApp, type TestApp } from "../testing/test-app.js";

let db: TestDatabase;
let api: TestApp;
let keyA: string;
let keyB: string;
let readOnlyA: string;

beforeAll(async () => {
  if (!shouldRunDatabaseTests) return;
  db = await createTestDatabase();
  api = await createTestApp(db.url, db.prisma);
  const a = await api.tenantKey("a");
  keyA = a.key;
  readOnlyA = (await api.tenantKey("a-reader", ["read"])).key;
  keyB = (await api.tenantKey("b")).key;
}, 60_000);

afterAll(async () => {
  if (api) await api.close();
  if (db) await db.drop();
});

/** The parts of a response these tests read: a customer, a page of them, a problem document, or the OpenAPI document. */
interface ResponseBody {
  id: string;
  data: { id: string }[];
  nextCursor: string | null;
  paths: Record<string, unknown>;
  [key: string]: unknown;
}

const createCustomer = async (key: string, body: unknown = {}) => {
  const res = await api.call("/v1/customers", { method: "POST", key, body });
  return { status: res.status, body: (await res.json()) as ResponseBody };
};
const readBody = async (res: Response) => (await res.json()) as ResponseBody;

describe.skipIf(!shouldRunDatabaseTests)("customers API", { tags: ["integration"] }, () => {
  describe("create", () => {
    it("returns 201 with the customer and never shows the tenant", async () => {
      const { status, body } = await createCustomer(keyA, { externalId: "cus-create", name: "Ada", metadata: { plan: "pro", seats: 3 } });
      expect(status).toBe(201);
      expect(body).toEqual({
        id: expect.any(String) as string,
        externalId: "cus-create",
        name: "Ada",
        metadata: { plan: "pro", seats: 3 },
        createdAt: expect.any(String) as string,
      });
    });

    it("accepts an empty body: every field is optional", async () => {
      const { status, body } = await createCustomer(keyA);
      expect(status).toBe(201);
      expect(body).toMatchObject({ externalId: null, name: null, metadata: {} });
    });

    it("answers 409 with the stable code `conflict` for a repeated externalId", async () => {
      await createCustomer(keyA, { externalId: "cus-dup" });
      const { status, body } = await createCustomer(keyA, { externalId: "cus-dup" });
      expect(status).toBe(409);
      expect(body).toMatchObject({ code: "conflict", detail: "A customer with this externalId already exists." });
    });

    it("accepts an externalId and a name of exactly 255 characters", async () => {
      const { status } = await createCustomer(keyA, { externalId: "e".repeat(255), name: "n".repeat(255) });
      expect(status).toBe(201);
    });

    it("lets two tenants use the same externalId", async () => {
      expect((await createCustomer(keyA, { externalId: "cus-shared" })).status).toBe(201);
      expect((await createCustomer(keyB, { externalId: "cus-shared" })).status).toBe(201);
    });

    it("ignores a tenantId smuggled into the body", async () => {
      const { body } = await createCustomer(keyA, { name: "smuggler", tenantId: "00000000-0000-7000-8000-000000000000" });
      expect(body).not.toHaveProperty("tenantId");
      const own = await api.prisma.customer.findUniqueOrThrow({ where: { id: body["id"] } });
      expect(own.tenantId).not.toBe("00000000-0000-7000-8000-000000000000");
    });

    it.each([
      ["an empty externalId", { externalId: "" }],
      ["an empty name", { name: "" }],
      ["a name that is not a string", { name: 5 }],
      ["an externalId over 255 characters", { externalId: "e".repeat(256) }],
      ["a name over 255 characters", { name: "n".repeat(256) }],
      ["metadata that is not an object", { metadata: "x" }],
      ["a NUL character in the externalId", { externalId: "a\u0000b" }],
      ["a NUL character in the name", { name: "a\u0000b" }],
      ["a NUL character in a metadata value", { metadata: { k: ["ok", { deep: "a\u0000b" }] } }],
      ["a NUL character in a metadata key", { metadata: { "a\u0000b": 1 } }],
    ])("rejects %s with validation_failed", async (_label, input) => {
      const { status, body } = await createCustomer(keyA, input);
      expect(status).toBe(400);
      expect(body).toMatchObject({ code: "validation_failed" });
    });
  });

  describe("read", () => {
    it("returns the customer", async () => {
      const { body: created } = await createCustomer(keyA, { name: "Grace" });
      const res = await api.call(`/v1/customers/${created["id"]}`, { key: keyA });
      expect(res.status).toBe(200);
      expect(await readBody(res)).toEqual(created);
    });

    it("answers 404 for another tenant's customer, exactly as for one that does not exist", async () => {
      const { body: created } = await createCustomer(keyA, { name: "private" });
      const foreign = await api.call(`/v1/customers/${created["id"]}`, { key: keyB });
      const missing = await api.call("/v1/customers/0192f1c0-7b1a-7000-8000-00000000dead", { key: keyB });
      expect(foreign.status).toBe(404);
      const [foreignBody, missingBody] = [await readBody(foreign), await readBody(missing)];
      expect(foreignBody).toMatchObject({ code: "not_found" });
      expect({ ...foreignBody, requestId: undefined }).toEqual({ ...missingBody, requestId: undefined });
    });

    it("answers 400 for an id that is not a UUID", async () => {
      const res = await api.call("/v1/customers/not-a-uuid", { key: keyA });
      expect(res.status).toBe(400);
      expect(await readBody(res)).toMatchObject({ code: "validation_failed" });
    });
  });

  describe("update", () => {
    it("changes the named fields and leaves the others", async () => {
      const { body: created } = await createCustomer(keyA, { externalId: "cus-patch", name: "Before", metadata: { a: 1 } });
      const res = await api.call(`/v1/customers/${created["id"]}`, { method: "PATCH", key: keyA, body: { name: "After" } });
      expect(res.status).toBe(200);
      expect(await readBody(res)).toEqual({ ...created, name: "After" });
    });

    it("clears externalId and name with null and replaces metadata as a whole", async () => {
      const { body: created } = await createCustomer(keyA, { externalId: "cus-clear", name: "Gone", metadata: { a: 1, b: 2 } });
      const res = await api.call(`/v1/customers/${created["id"]}`, { method: "PATCH", key: keyA, body: { externalId: null, name: null, metadata: { c: 3 } } });
      expect(await readBody(res)).toMatchObject({ externalId: null, name: null, metadata: { c: 3 } });
    });

    it("answers 409 when the new externalId belongs to another customer of the tenant", async () => {
      await createCustomer(keyA, { externalId: "cus-taken" });
      const { body: other } = await createCustomer(keyA, { externalId: "cus-free" });
      const res = await api.call(`/v1/customers/${other["id"]}`, { method: "PATCH", key: keyA, body: { externalId: "cus-taken" } });
      expect(res.status).toBe(409);
      expect(await readBody(res)).toMatchObject({ code: "conflict", detail: "A customer with this externalId already exists." });
    });

    it("answers 404 for another tenant's customer and leaves it untouched", async () => {
      const { body: created } = await createCustomer(keyA, { name: "mine" });
      const res = await api.call(`/v1/customers/${created["id"]}`, { method: "PATCH", key: keyB, body: { name: "hijacked" } });
      expect(res.status).toBe(404);
      expect((await api.prisma.customer.findUniqueOrThrow({ where: { id: created["id"] } })).name).toBe("mine");
    });

    it.each([
      ["a NUL character in the name", { name: "a\u0000b" }],
      ["a NUL character in the metadata", { metadata: { k: "\u0000" } }],
    ])("rejects %s with validation_failed", async (_label, input) => {
      const { body: created } = await createCustomer(keyA);
      const res = await api.call(`/v1/customers/${created["id"]}`, { method: "PATCH", key: keyA, body: input });
      expect(res.status).toBe(400);
      expect(await readBody(res)).toMatchObject({ code: "validation_failed" });
    });

    it("refuses a read-only key and leaves the customer untouched", async () => {
      const { body: created } = await createCustomer(keyA, { name: "before" });
      const res = await api.call(`/v1/customers/${created["id"]}`, { method: "PATCH", key: readOnlyA, body: { name: "after" } });
      expect(res.status).toBe(403);
      expect((await api.prisma.customer.findUniqueOrThrow({ where: { id: created["id"] } })).name).toBe("before");
    });

    it("rejects an empty body", async () => {
      const { body: created } = await createCustomer(keyA);
      const res = await api.call(`/v1/customers/${created["id"]}`, { method: "PATCH", key: keyA, body: {} });
      expect(res.status).toBe(400);
    });
  });

  describe("list", () => {
    it("walks every customer of the tenant exactly once, in creation order, page by page", async () => {
      const tenant = await api.tenantKey("pager");
      const created: string[] = [];
      for (let i = 0; i < 5; i++) created.push((await createCustomer(tenant.key, { name: `c${i}` })).body["id"]);

      const seen: string[] = [];
      const sizes: number[] = [];
      let cursor: string | null = null;
      do {
        const res = await api.call(`/v1/customers?limit=2${cursor === null ? "" : `&cursor=${cursor}`}`, { key: tenant.key });
        const page = await readBody(res);
        sizes.push(page["data"].length);
        seen.push(...page["data"].map((c: { id: string }) => c.id));
        cursor = page["nextCursor"];
      } while (cursor !== null);

      expect(sizes).toEqual([2, 2, 1]);
      expect(seen).toEqual(created);
    });

    it("never lists another tenant's customers", async () => {
      const tenant = await api.tenantKey("lonely");
      expect(await readBody(await api.call("/v1/customers", { key: tenant.key }))).toEqual({ data: [], nextCursor: null });
    });

    it.each(["limit=0", "limit=101", "limit=abc", "cursor=garbage"])("answers 400 for ?%s", async (query) => {
      const res = await api.call(`/v1/customers?${query}`, { key: keyA });
      expect(res.status).toBe(400);
    });
  });

  describe("authorization", () => {
    it("requires a key", async () => {
      expect((await api.call("/v1/customers")).status).toBe(401);
    });

    it("lets a read-only key read but not write", async () => {
      expect((await api.call("/v1/customers", { key: readOnlyA })).status).toBe(200);
      const res = await api.call("/v1/customers", { method: "POST", key: readOnlyA, body: { name: "nope" } });
      expect(res.status).toBe(403);
    });
  });

  it("documents the endpoints in the OpenAPI document", async () => {
    const doc = await readBody(await api.call("/v1/openapi.json"));
    expect(
      Object.keys(doc["paths"])
        .filter((path) => path.startsWith("/v1/customers"))
        .sort(),
    ).toEqual(["/v1/customers", "/v1/customers/{id}", "/v1/customers/{id}/balances"]);
  });
});
