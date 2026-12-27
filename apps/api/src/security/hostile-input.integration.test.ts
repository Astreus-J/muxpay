import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, shouldRunDatabaseTests, type TestDatabase } from "../database/test-database.js";
import { createTestApp, type TestApp } from "../testing/test-app.js";

/**
 * QA-09: what the API says to input nobody should send. Every answer is a problem document with a stable code, never a
 * 500, never a stack trace, SQL or a file path, and every answer, errors included, carries the security headers.
 */

let db: TestDatabase;
let api: TestApp;
let key = "";
let base = "";

beforeAll(async () => {
  if (!shouldRunDatabaseTests) return;
  db = await createTestDatabase();
  api = await createTestApp(db.url, db.prisma);
  key = (await api.tenantKey("hostile", ["read", "write", "admin"])).key;
  base = (await api.app.getUrl()).replace("[::1]", "127.0.0.1");
}, 60_000);
afterAll(async () => {
  if (api) await api.close();
  if (db) await db.drop();
});

interface Sent {
  status: number;
  type: string | null;
  headers: Headers;
  text: string;
}

/** A request with a body sent as it is (the test app's `call` would encode it as JSON). */
async function send(path: string, init: { method?: string; body?: string; contentType?: string | null; key?: string | null } = {}): Promise<Sent> {
  const token = init.key === undefined ? key : init.key;
  const contentType = init.contentType === undefined ? "application/json" : init.contentType;
  const res = await fetch(`${base}${path}`, {
    method: init.method ?? "GET",
    headers: {
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      ...(contentType === null || init.body === undefined ? {} : { "content-type": contentType }),
    },
    ...(init.body === undefined ? {} : { body: init.body }),
  });
  return { status: res.status, type: res.headers.get("content-type"), headers: res.headers, text: await res.text() };
}

const LEAKS = [/\bat \S+ \(/, /node_modules/, /\bSELECT\b/i, /prisma/i, /\.ts:\d+/, /\/home\//, /\/tmp\//, /stack/i, /postgres/i];

const CASES: { name: string; path: string; init?: Parameters<typeof send>[1]; status: number; code?: string }[] = [
  { name: "malformed JSON", path: "/v1/customers", init: { method: "POST", body: "{not json" }, status: 400 },
  { name: "an array where an object is expected", path: "/v1/customers", init: { method: "POST", body: "[]" }, status: 400 },
  {
    name: "a body over the size limit",
    path: "/v1/customers",
    init: { method: "POST", body: JSON.stringify({ externalId: "x".repeat(1_000_000) }) },
    status: 413,
    code: "payload_too_large",
  },
  { name: "a text body", path: "/v1/customers", init: { method: "POST", body: "externalId=x", contentType: "text/plain" }, status: 400 },
  { name: "no body on a POST that needs one", path: "/v1/customers", init: { method: "POST" }, status: 400 },
  { name: "a page size far above the cap", path: "/v1/customers?limit=100000", status: 400, code: "validation_failed" },
  { name: "a negative page size", path: "/v1/customers?limit=-1", status: 400, code: "validation_failed" },
  { name: "a page size that is not a number", path: "/v1/customers?limit=abc", status: 400, code: "validation_failed" },
  { name: "a cursor that is garbage", path: "/v1/customers?cursor=%00%00zzz", status: 400 },
  { name: "an id that is not a UUID", path: "/v1/customers/not-a-uuid", status: 400, code: "validation_failed" },
  { name: "an id that is SQL", path: "/v1/customers/1'%20OR%20'1'='1", status: 400, code: "validation_failed" },
  { name: "an id that is a NUL byte", path: "/v1/customers/%00", status: 400, code: "validation_failed" },
  { name: "a path that does not exist", path: "/v1/nope", status: 404, code: "not_found" },
  {
    name: "a method the route does not have",
    path: "/v1/customers/00000000-0000-0000-0000-000000000000",
    init: { method: "PUT", body: "{}" },
    status: 404,
    code: "not_found",
  },
  { name: "no key", path: "/v1/customers", init: { key: null }, status: 401, code: "unauthorized" },
];

describe.skipIf(!shouldRunDatabaseTests)("hostile input", { tags: ["integration"] }, () => {
  it.each(CASES.map((item) => [item.name, item] as const))("answers %s with a problem document and no internals", async (_name, item) => {
    const got = await send(item.path, item.init);
    expect(got.status, got.text).toBe(item.status);
    expect(got.type).toContain("application/problem+json");
    if (item.code !== undefined) expect(JSON.parse(got.text)).toMatchObject({ code: item.code });
    for (const leak of LEAKS) expect(got.text, String(leak)).not.toMatch(leak);
  });

  it.each([...CASES.map((item) => [item.name, item.path, item.init] as const), ["a good request", "/v1/customers", undefined] as const])(
    "puts nosniff and no-store on the answer to %s",
    async (_name, path, init) => {
      const got = await send(path, init);
      expect(got.headers.get("x-content-type-options")).toBe("nosniff");
      expect(got.headers.get("cache-control")).toBe("no-store");
    },
  );

  it("puts them on the health probes and on the answer that carries a webhook secret too", async () => {
    expect((await send("/health/live", { key: null })).headers.get("cache-control")).toBe("no-store");
    const created = await send("/v1/webhook-endpoints", {
      method: "POST",
      body: JSON.stringify({ url: "https://hooks.example.test/h", events: ["reconciliation.mismatch"] }),
    });
    expect(created.status, created.text).toBe(201);
    expect(created.text).toContain("whsec_");
    expect(created.headers.get("cache-control")).toBe("no-store");
  });

  it("does not disclose the framework", async () => {
    expect((await send("/v1/customers")).headers.get("x-powered-by")).toBeNull();
  });

  it("does not answer a cross-origin preflight with permissive CORS headers: the API is server to server", async () => {
    const res = await fetch(`${base}/v1/customers`, { method: "OPTIONS", headers: { origin: "https://evil.example", "access-control-request-method": "GET" } });
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    const plain = await send("/v1/customers");
    expect(plain.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("treats a __proto__ key in the body as data: the customer is made, and nothing becomes admin", async () => {
    const got = await send("/v1/customers", { method: "POST", body: '{"__proto__":{"admin":true},"externalId":"proto"}' });
    expect(got.status, got.text).toBe(201);
    expect(({} as Record<string, unknown>)["admin"]).toBeUndefined();
    const read = await api.tenantKey("proto-read", ["read"]);
    expect((await send("/v1/webhook-endpoints", { key: read.key })).status).toBe(403);
  });
});
