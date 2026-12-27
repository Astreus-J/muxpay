import "reflect-metadata";
import type { AddressInfo } from "node:net";
import { Writable } from "node:stream";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AppModule } from "../app.module.js";
import { configureApp } from "../bootstrap.js";
import { createLogger } from "../common/logging.js";
import { testConfig } from "../common/test-config.js";
import { APP_CONFIG, LOGGER, PG_POOL, REDIS_CLIENT } from "../common/tokens.js";
import { createTestDatabase, shouldRunDatabaseTests, type TestDatabase } from "../database/test-database.js";
import { RATE_LIMIT_STORE } from "../rate-limit/rate-limit.js";
import type { RateLimitHit, RateLimitStore } from "../rate-limit/rate-limit.store.js";
import { createTenantKey, type SeededKey } from "./seed.js";

/**
 * D-06: key management over HTTP. The secret of a new key is shown once and nowhere else; only admin keys manage keys, with the
 * strict rate limit; another tenant's keys are invisible; every change is in the audit trail with the key that made it.
 */

const PEPPER = "api-keys-management-test-pepper-0123456789";
const KEY_PATTERN = /^mpk_([a-f0-9]{12})_[a-f0-9]{64}$/;

class MemoryRateLimitStore implements RateLimitStore {
  readonly counts = new Map<string, number>();
  hit(bucket: string, windowMs: number): Promise<RateLimitHit> {
    const count = (this.counts.get(bucket) ?? 0) + 1;
    this.counts.set(bucket, count);
    return Promise.resolve({ count, resetMs: windowMs });
  }
}
const rateLimits = new MemoryRateLimitStore();

interface KeyBody {
  id: string;
  prefix: string;
  scopes: string[];
  status: string;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  key?: string;
}

let db: TestDatabase;
let app: INestApplication;
let base: string;
const logLines: string[] = [];
const keys: Record<string, SeededKey> = {};
const minted: string[] = [];

const secretOf = (name: string): string => {
  const found = keys[name];
  if (found === undefined) throw new Error(`no key ${name}`);
  return found.key;
};

const call = (path: string, init: { method?: string; key?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
  fetch(`${base}/v1/api-keys${path}`, {
    method: init.method ?? "GET",
    headers: {
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      ...(init.key === undefined ? {} : { authorization: `Bearer ${init.key}` }),
      ...init.headers,
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });

async function mint(as: string, body: unknown = { scopes: ["read"] }): Promise<KeyBody & { key: string }> {
  const res = await call("", { method: "POST", key: secretOf(as), body });
  expect(res.status).toBe(201);
  const json = (await res.json()) as KeyBody & { key: string };
  minted.push(json.key);
  return json;
}

beforeAll(async () => {
  if (!shouldRunDatabaseTests) return;
  db = await createTestDatabase();
  const config = testConfig({ PORT: 0, LOG_LEVEL: "debug", DATABASE_URL: db.url, API_KEY_PEPPER: PEPPER });
  const stream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      logLines.push(chunk.toString());
      done();
    },
  });
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(APP_CONFIG)
    .useValue(config)
    .overrideProvider(LOGGER)
    .useValue(createLogger("debug", stream))
    .overrideProvider(PG_POOL)
    .useValue({ query: vi.fn().mockResolvedValue({}), end: vi.fn() })
    .overrideProvider(REDIS_CLIENT)
    .useValue({ ping: vi.fn().mockResolvedValue("PONG"), quit: vi.fn() })
    .overrideProvider(RATE_LIMIT_STORE)
    .useValue(rateLimits)
    .compile();
  app = moduleRef.createNestApplication();
  configureApp(app);
  await app.listen(0, "127.0.0.1");
  base = `http://127.0.0.1:${(app.getHttpServer() as { address(): AddressInfo }).address().port}`;

  keys["a"] = await createTenantKey(db.prisma, PEPPER, { name: "tenant-a", scopes: ["read", "write", "admin"] });
  keys["a2"] = await createTenantKey(db.prisma, PEPPER, { tenantId: keys["a"].tenantId, scopes: ["read", "write", "admin"] });
  keys["aWrite"] = await createTenantKey(db.prisma, PEPPER, { tenantId: keys["a"].tenantId, scopes: ["read", "write"] });
  keys["aAdminRead"] = await createTenantKey(db.prisma, PEPPER, { tenantId: keys["a"].tenantId, scopes: ["read", "admin"] });
  keys["b"] = await createTenantKey(db.prisma, PEPPER, { name: "tenant-b", scopes: ["read", "write", "admin"] });
}, 60_000);

beforeEach(() => {
  rateLimits.counts.clear();
});

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.drop();
});

describe.skipIf(!shouldRunDatabaseTests)("who may manage keys", { tags: ["integration"] }, () => {
  it("needs a key: 401 without one", async () => {
    expect((await call("")).status).toBe(401);
    expect((await call("", { method: "POST", body: { scopes: ["read"] } })).status).toBe(401);
  });

  it("needs admin on top of read or write: 403 for a read+write key on every route", async () => {
    for (const [method, path, body] of [
      ["GET", "", undefined],
      ["POST", "", { scopes: ["read"] }],
      ["DELETE", "/00000000-0000-7000-8000-000000000000", undefined],
    ] as const) {
      const res = await call(path, { method, key: secretOf("aWrite"), ...(body === undefined ? {} : { body }) });
      expect(res.status, `${method} ${path}`).toBe(403);
    }
  });

  it("needs write to create or revoke: 403 for a read+admin key, which can still list", async () => {
    expect((await call("", { method: "POST", key: secretOf("aAdminRead"), body: { scopes: ["read"] } })).status).toBe(403);
    expect((await call(`/${keys["a2"]?.keyId}`, { method: "DELETE", key: secretOf("aAdminRead") })).status).toBe(403);
    expect((await call("", { key: secretOf("aAdminRead") })).status).toBe(200);
  });

  it("leaves GET /current open to any key with read, as before", async () => {
    const res = await call("/current", { key: secretOf("aWrite") });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: keys["aWrite"]?.keyId, scopes: ["read", "write"] });
  });

  it("allows 10 management calls per key per minute and answers the 11th with 429, but not /current", async () => {
    for (let i = 0; i < 10; i++) expect((await call("", { key: secretOf("a") })).status).toBe(200);
    const res = await call("", { key: secretOf("a") });
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    expect((await call("/current", { key: secretOf("a") })).status).toBe(200);
  });
});

describe.skipIf(!shouldRunDatabaseTests)("POST /v1/api-keys", { tags: ["integration"] }, () => {
  it("returns a key in the mpk_ format once, with its scopes, and tells caches not to keep it", async () => {
    const res = await call("", { method: "POST", key: secretOf("a"), body: { scopes: ["read", "write"] } });
    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as KeyBody & { key: string };
    minted.push(body.key);
    expect(body.key).toMatch(KEY_PATTERN);
    expect(body.prefix).toBe(KEY_PATTERN.exec(body.key)?.[1]);
    expect(body).toMatchObject({ scopes: ["read", "write"], status: "active", lastUsedAt: null, expiresAt: null, revokedAt: null });
    expect(Object.keys(body).sort()).toEqual(["createdAt", "expiresAt", "id", "key", "lastUsedAt", "prefix", "revokedAt", "scopes", "status"]);
  });

  it("makes a key that works, with exactly the scopes asked for, in the caller's tenant", async () => {
    const created = await mint("a", { scopes: ["read"] });
    const current = await call("/current", { key: created.key });
    expect(current.status).toBe(200);
    expect(await current.json()).toEqual({ id: created.id, scopes: ["read"] });
    // read only: a write is refused, and management is refused
    expect((await call("", { method: "POST", key: created.key, body: { scopes: ["read"] } })).status).toBe(403);
    const row = await db.prisma.apiKey.findUniqueOrThrow({ where: { id: created.id } });
    expect(row.tenantId).toBe(keys["a"]?.tenantId);
  });

  it("stores only the HMAC of the key, never the key", async () => {
    const created = await mint("a");
    const row = await db.prisma.apiKey.findUniqueOrThrow({ where: { id: created.id } });
    expect(Buffer.from(row.keyHash)).toHaveLength(32);
    expect(Buffer.from(row.keyHash).toString("latin1")).not.toContain(created.key.split("_")[2]);
    expect(row.prefix).toBe(created.prefix);
  });

  it("sets the end date from expiresInDays", async () => {
    const before = Date.now();
    const created = await mint("a", { scopes: ["read"], expiresInDays: 30 });
    const expires = Date.parse(created.expiresAt ?? "");
    expect(expires).toBeGreaterThanOrEqual(before + 30 * 86_400_000 - 1000);
    expect(expires).toBeLessThanOrEqual(Date.now() + 30 * 86_400_000 + 1000);
  });

  it("refuses what it cannot make: no scopes, an unknown scope, a repeated scope, a lifetime of 0, 366 or 1.5 days", async () => {
    const before = await db.prisma.apiKey.count();
    for (const body of [
      {},
      { scopes: [] },
      { scopes: ["superuser"] },
      { scopes: ["read", "read"] },
      { scopes: ["read"], expiresInDays: 0 },
      { scopes: ["read"], expiresInDays: 366 },
      { scopes: ["read"], expiresInDays: 1.5 },
    ]) {
      const res = await call("", { method: "POST", key: secretOf("a"), body });
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(await db.prisma.apiKey.count()).toBe(before);
  });

  it("takes the tenant from the key that asks, whatever the body says", async () => {
    const created = await mint("a", { scopes: ["read"], tenantId: keys["b"]?.tenantId });
    const row = await db.prisma.apiKey.findUniqueOrThrow({ where: { id: created.id } });
    expect(row.tenantId).toBe(keys["a"]?.tenantId);
  });

  it("is refused when Idempotency-Key is sent, so the key never reaches the idempotency table", async () => {
    const before = await db.prisma.apiKey.count();
    const res = await call("", { method: "POST", key: secretOf("a"), body: { scopes: ["read"] }, headers: { "idempotency-key": "api-key-create" } });
    expect(res.status).toBe(400);
    expect(await db.prisma.apiKey.count()).toBe(before);
    expect(await db.prisma.idempotencyKey.count({ where: { key: "api-key-create" } })).toBe(0);
  });
});

describe.skipIf(!shouldRunDatabaseTests)("GET /v1/api-keys", { tags: ["integration"] }, () => {
  it("lists the tenant's keys oldest first with their status, and never the key or its hash", async () => {
    const created = await mint("a", { scopes: ["read"] });
    const res = await call("", { key: secretOf("a") });
    expect(res.status).toBe(200);
    const text = await res.text();
    const body = JSON.parse(text) as { data: KeyBody[] };
    expect(body.data.map((k) => k.id)).toContain(created.id);
    expect(body.data.map((k) => k.createdAt)).toEqual([...body.data.map((k) => k.createdAt)].sort());
    for (const item of body.data) {
      expect(Object.keys(item).sort()).toEqual(["createdAt", "expiresAt", "id", "lastUsedAt", "prefix", "revokedAt", "scopes", "status"]);
    }
    for (const secret of [...minted, ...Object.values(keys).map((k) => k.key)]) expect(text).not.toContain(secret);
    expect(text).not.toContain("keyHash");
  });

  it("does not show another tenant's keys", async () => {
    const body = (await (await call("", { key: secretOf("b") })).json()) as { data: KeyBody[] };
    expect(body.data).toHaveLength(1);
    expect(body.data[0]?.id).toBe(keys["b"]?.keyId);
  });

  it("says a key has expired, and that key no longer works", async () => {
    const created = await mint("a", { scopes: ["read"], expiresInDays: 1 });
    await db.prisma.apiKey.update({ where: { id: created.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const body = (await (await call("", { key: secretOf("a") })).json()) as { data: KeyBody[] };
    expect(body.data.find((k) => k.id === created.id)?.status).toBe("expired");
    expect((await call("/current", { key: created.key })).status).toBe(401);
  });
});

describe.skipIf(!shouldRunDatabaseTests)("DELETE /v1/api-keys/{id}", { tags: ["integration"] }, () => {
  it("revokes the key at once, keeps the row, and is idempotent", async () => {
    const created = await mint("a");
    expect((await call("/current", { key: created.key })).status).toBe(200);

    const res = await call(`/${created.id}`, { method: "DELETE", key: secretOf("a") });
    expect(res.status).toBe(200);
    const body = (await res.json()) as KeyBody;
    expect(body).toMatchObject({ id: created.id, status: "revoked" });
    expect(body.revokedAt).not.toBeNull();
    expect((await call("/current", { key: created.key })).status).toBe(401);

    const again = await call(`/${created.id}`, { method: "DELETE", key: secretOf("a") });
    expect(again.status).toBe(200);
    expect(((await again.json()) as KeyBody).revokedAt).toBe(body.revokedAt);
    expect(await db.prisma.apiKey.count({ where: { id: created.id } })).toBe(1);
  });

  it("refuses to revoke the key that makes the request, and leaves it working", async () => {
    const res = await call(`/${keys["a"]?.keyId}`, { method: "DELETE", key: secretOf("a") });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe("conflict");
    expect((await call("/current", { key: secretOf("a") })).status).toBe(200);
  });

  it("lets another admin key revoke it", async () => {
    expect((await call(`/${keys["a2"]?.keyId}`, { method: "DELETE", key: secretOf("a") })).status).toBe(200);
    expect((await call("/current", { key: secretOf("a2") })).status).toBe(401);
  });

  it("answers 404 for another tenant's key, the same as for one that does not exist, and leaves it alone", async () => {
    const foreign = await call(`/${keys["b"]?.keyId}`, { method: "DELETE", key: secretOf("a") });
    const missing = await call("/0192f1c0-7b1a-7000-8000-00000000dead", { method: "DELETE", key: secretOf("a") });
    const bad = await call("/nope", { method: "DELETE", key: secretOf("a") });
    expect(foreign.status).toBe(404);
    const [foreignBody, missingBody] = [(await foreign.json()) as object, (await missing.json()) as object];
    expect({ ...foreignBody, requestId: undefined }).toEqual({ ...missingBody, requestId: undefined });
    expect(bad.status).toBe(404);
    expect((await call("/current", { key: secretOf("b") })).status).toBe(200);
  });
});

describe.skipIf(!shouldRunDatabaseTests)("audit trail", { tags: ["integration"] }, () => {
  const trail = (tenant: string) =>
    db.prisma.auditLog.findMany({ where: { tenantId: keys[tenant]?.tenantId ?? "", resourceType: "api_key" }, orderBy: { createdAt: "asc" } });

  it("logs the creation with the key that made it, and no secret", async () => {
    const before = (await trail("a")).length;
    const created = await mint("a", { scopes: ["read"], expiresInDays: 7 });
    const rows = (await trail("a")).slice(before);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorKeyId: keys["a"]?.keyId,
      action: "api_key.created",
      resourceId: created.id,
      ip: expect.stringMatching(/^(::ffff:)?127\.0\.0\.1$/) as string,
      details: { prefix: created.prefix, scopes: ["read"] },
    });
    expect(JSON.stringify(rows[0])).not.toContain(created.key);
    expect(JSON.stringify(rows[0])).not.toContain(created.key.split("_")[2]);
  });

  it("logs the revocation once: revoking again writes nothing", async () => {
    const created = await mint("a");
    const before = (await trail("a")).length;
    await call(`/${created.id}`, { method: "DELETE", key: secretOf("a") });
    await call(`/${created.id}`, { method: "DELETE", key: secretOf("a") });
    const rows = (await trail("a")).slice(before);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actorKeyId: keys["a"]?.keyId, action: "api_key.revoked", resourceId: created.id, details: { prefix: created.prefix } });
  });

  it("logs one revocation when several requests revoke the same key at once", async () => {
    const created = await mint("a");
    const before = (await trail("a")).length;
    const answers = await Promise.all(Array.from({ length: 4 }, () => call(`/${created.id}`, { method: "DELETE", key: secretOf("a") })));
    expect(answers.map((res) => res.status)).toEqual([200, 200, 200, 200]);
    expect((await trail("a")).slice(before).filter((row) => row.action === "api_key.revoked")).toHaveLength(1);
  });

  it("writes nothing for a request that was refused", async () => {
    const before = (await trail("a")).length;
    await call("", { method: "POST", key: secretOf("a"), body: { scopes: [] } });
    await call(`/${keys["a"]?.keyId}`, { method: "DELETE", key: secretOf("a") });
    await call("/0192f1c0-7b1a-7000-8000-00000000dead", { method: "DELETE", key: secretOf("a") });
    expect(await trail("a")).toHaveLength(before);
  });

  it("keeps each tenant's entries under its own tenant", async () => {
    const created = await mint("b");
    expect((await trail("a")).some((row) => row.resourceId === created.id)).toBe(false);
    expect((await trail("b")).some((row) => row.resourceId === created.id)).toBe(true);
  });

  it("keeps every minted key out of every table and every log line", async () => {
    expect(minted.length).toBeGreaterThan(5);
    const tables = await db.pool.query<{ tablename: string }>("SELECT tablename FROM pg_tables WHERE schemaname = 'public'");
    let dump = "";
    for (const { tablename } of tables.rows) {
      const rows = await db.pool.query(`SELECT * FROM "${tablename}"`);
      dump += JSON.stringify(rows.rows, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v));
    }
    const logs = logLines.join("\n");
    expect(logs.length).toBeGreaterThan(0);
    for (const secret of minted) {
      const body = secret.split("_")[2] ?? "";
      expect(dump).not.toContain(body);
      expect(logs).not.toContain(body);
    }
  });
});
