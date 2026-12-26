import "reflect-metadata";
import { Writable } from "node:stream";
import type { AddressInfo } from "node:net";
import { Body, Controller, Delete, Get, HttpException, Inject, type INestApplication, Param, Post } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AppModule } from "../app.module.js";
import { configureApp } from "../bootstrap.js";
import { createLogger } from "../common/logging.js";
import { testConfig } from "../common/test-config.js";
import { APP_CONFIG, LOGGER, PG_POOL, REDIS_CLIENT } from "../common/tokens.js";
import { PrismaService } from "../database/prisma.service.js";
import { TenantDbService } from "../database/tenant-db.js";
import { createTestDatabase, shouldRunDatabaseTests, type TestDatabase } from "../database/test-database.js";
import { generateApiKey } from "./api-key.js";
import { CLOCK, LAST_USED_INTERVAL_MS } from "./api-key.service.js";
import { Public, RequireScope, Tenant } from "./decorators.js";
import { createTenantKey, type SeededKey } from "./seed.js";
import type { TenantContext } from "./tenant-context.js";

const PEPPER = "integration-test-pepper-0123456789abcdef";

@Controller("test-auth")
class TestController {
  constructor(@Inject(TenantDbService) private readonly db: TenantDbService) {}

  @Get("whoami")
  whoami(@Tenant() ctx: TenantContext): TenantContext {
    return ctx;
  }

  @Get("customers")
  customers(@Tenant() ctx: TenantContext) {
    return this.db.forTenant(ctx).customer.findMany({ orderBy: { createdAt: "asc" } });
  }

  @Get("customers/:id")
  async customer(@Tenant() ctx: TenantContext, @Param("id") id: string) {
    const row = await this.db.forTenant(ctx).customer.findUnique({ where: { id } });
    if (row === null) throw new HttpException("Customer not found.", 404);
    return row;
  }

  @Post("customers")
  create(@Tenant() ctx: TenantContext, @Body() body: { name?: string }) {
    return this.db.forTenant(ctx).customer.create({ data: { tenantId: ctx.tenantId, name: body.name ?? "unnamed" } });
  }

  @Delete("customers/:id")
  remove(@Tenant() ctx: TenantContext, @Param("id") id: string) {
    return this.db.forTenant(ctx).customer.delete({ where: { id } });
  }

  @RequireScope("admin")
  @Get("admin")
  admin(): { ok: true } {
    return { ok: true };
  }

  @Public()
  @Get("public")
  open(): { ok: true } {
    return { ok: true };
  }
}

/** Routes that are deliberately reachable without a key. Anything else must answer 401. */
const PUBLIC_ROUTES = new Set(["GET /v1/test-auth/public", "GET /health/live", "GET /health/ready"]);

let db: TestDatabase;
let app: INestApplication;
let base: string;
let now = new Date("2026-12-18T12:00:00Z");
const logLines: string[] = [];
const keys: Record<string, SeededKey> = {};

const call = (path: string, init: { method?: string; key?: string | undefined; headers?: Record<string, string>; body?: unknown } = {}) =>
  fetch(base + path, {
    method: init.method ?? "GET",
    headers: {
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      ...(init.key === undefined ? {} : { authorization: `Bearer ${init.key}` }),
      ...init.headers,
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });

/** What a client can observe about a response, minus the per-request id. */
async function observable(res: Response) {
  const body = (await res.json()) as Record<string, unknown>;
  delete body["requestId"];
  return { status: res.status, body, contentType: res.headers.get("content-type"), challenge: res.headers.get("www-authenticate") };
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
  const moduleRef = await Test.createTestingModule({ imports: [AppModule], controllers: [TestController] })
    .overrideProvider(APP_CONFIG)
    .useValue(config)
    .overrideProvider(LOGGER)
    .useValue(createLogger("debug", stream))
    .overrideProvider(PG_POOL)
    .useValue({ query: vi.fn().mockResolvedValue({}), end: vi.fn() })
    .overrideProvider(REDIS_CLIENT)
    .useValue({ ping: vi.fn().mockResolvedValue("PONG"), quit: vi.fn() })
    .overrideProvider(CLOCK)
    .useValue({ now: () => now })
    .compile();
  app = moduleRef.createNestApplication();
  configureApp(app);
  await app.listen(0, "127.0.0.1");
  base = `http://127.0.0.1:${(app.getHttpServer() as { address(): AddressInfo }).address().port}`;

  // Two tenants with keys of different power, plus the unhappy keys.
  keys["a"] = await createTenantKey(db.prisma, PEPPER, { name: "tenant-a", scopes: ["read", "write"] });
  keys["aRead"] = await createTenantKey(db.prisma, PEPPER, { tenantId: keys["a"].tenantId, scopes: ["read"] });
  keys["aAdmin"] = await createTenantKey(db.prisma, PEPPER, { tenantId: keys["a"].tenantId, scopes: ["read", "write", "admin"] });
  keys["aRevoked"] = await createTenantKey(db.prisma, PEPPER, { tenantId: keys["a"].tenantId, scopes: ["read", "write"] });
  const aExpired = await createTenantKey(db.prisma, PEPPER, { tenantId: keys["a"].tenantId, scopes: ["read", "write"], expiresInDays: 1 });
  // `createTenantKey` counts the days from the real clock, but the requests run on the test's own clock (`now`). A key that
  // expires "in a day" by the real clock expires at a different time of the test's clock every day the suite runs, so the
  // test passed on the day it was written and failed on the next. Pin the expiry to one day after the test's clock instead.
  const expiresAt = new Date(now.getTime() + 86_400_000);
  await db.prisma.apiKey.update({ where: { id: aExpired.keyId }, data: { expiresAt } });
  keys["aExpired"] = { ...aExpired, expiresAt };
  keys["b"] = await createTenantKey(db.prisma, PEPPER, { name: "tenant-b", scopes: ["read", "write"] });
  keys["suspended"] = await createTenantKey(db.prisma, PEPPER, { name: "tenant-suspended", scopes: ["read", "write"] });
  await db.prisma.apiKey.update({ where: { id: keys["aRevoked"].keyId }, data: { revokedAt: new Date("2026-12-01T00:00:00Z") } });
  await db.prisma.tenant.update({ where: { id: keys["suspended"].tenantId }, data: { status: "suspended" } });
}, 60_000);

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.drop();
});

const key = (name: string): string => {
  const found = keys[name];
  if (found === undefined) throw new Error(`no key ${name}`);
  return found.key;
};

describe.skipIf(!shouldRunDatabaseTests)("authentication", { tags: ["integration"] }, () => {
  it("answers every kind of bad credential with the same 401", async () => {
    const wellFormedUnknown = generateApiKey(PEPPER).key;
    const wrongSecret = `mpk_${keys["a"]?.prefix}_${"0".repeat(64)}`;
    now = new Date("2026-12-20T12:00:00Z"); // aExpired (1 day) is now expired
    const cases: [string, Response][] = [
      ["missing header", await call("/v1/test-auth/whoami")],
      ["wrong scheme", await call("/v1/test-auth/whoami", { headers: { authorization: `Basic ${key("a")}` } })],
      ["malformed key", await call("/v1/test-auth/whoami", { key: "not-a-key" })],
      ["unknown prefix", await call("/v1/test-auth/whoami", { key: wellFormedUnknown })],
      ["right prefix, wrong secret", await call("/v1/test-auth/whoami", { key: wrongSecret })],
      ["revoked key", await call("/v1/test-auth/whoami", { key: key("aRevoked") })],
      ["expired key", await call("/v1/test-auth/whoami", { key: key("aExpired") })],
    ];
    const seen = await Promise.all(cases.map(async ([name, res]) => [name, await observable(res)] as const));
    const [, first] = seen[0] ?? [];
    expect(first).toMatchObject({ status: 401, challenge: 'Bearer realm="muxpay"' });
    expect(first?.contentType).toContain("application/problem+json");
    expect(first?.body).toMatchObject({ code: "unauthorized", detail: "Invalid or missing API key." });
    for (const [name, observed] of seen) expect(observed, name).toEqual(first);
    now = new Date("2026-12-18T12:00:00Z");
  });

  it("runs the same two queries for every credential, so no path is cheaper than another", async () => {
    const prisma = app.get(PrismaService);
    const keyLookup = vi.spyOn(prisma.apiKey, "findUnique");
    const tenantLookup = vi.spyOn(prisma.tenant, "findUnique");
    now = new Date("2026-12-20T12:00:00Z");
    const credentials: [string, string | undefined][] = [
      ["missing header", undefined],
      ["malformed key", "Bearer not-a-key"],
      ["unknown prefix", `Bearer ${generateApiKey(PEPPER).key}`],
      ["wrong secret", `Bearer mpk_${keys["a"]?.prefix}_${"0".repeat(64)}`],
      ["revoked", `Bearer ${key("aRevoked")}`],
      ["expired", `Bearer ${key("aExpired")}`],
      ["valid", `Bearer ${key("a")}`],
    ];
    for (const [name, header] of credentials) {
      keyLookup.mockClear();
      tenantLookup.mockClear();
      await fetch(`${base}/v1/test-auth/whoami`, header === undefined ? {} : { headers: { authorization: header } });
      expect(keyLookup, `${name}: api_keys lookups`).toHaveBeenCalledTimes(1);
      expect(tenantLookup, `${name}: tenants lookups`).toHaveBeenCalledTimes(1);
    }
    vi.restoreAllMocks();
    now = new Date("2026-12-18T12:00:00Z");
  });

  it("accepts the Bearer scheme in any letter case", async () => {
    for (const scheme of ["bearer", "BEARER"]) {
      const res = await call("/v1/test-auth/whoami", { headers: { authorization: `${scheme} ${key("a")}` } });
      expect(res.status, scheme).toBe(200);
    }
  });

  it("accepts a valid key and derives the tenant from it alone", async () => {
    const res = await call("/v1/test-auth/whoami?tenantId=" + keys["b"]?.tenantId, { key: key("a"), headers: { "x-tenant-id": keys["b"]?.tenantId ?? "" } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ tenantId: keys["a"]?.tenantId, keyId: keys["a"]?.keyId, scopes: ["read", "write"] });
  });

  it("stops accepting a key on the request after it is revoked", async () => {
    const fresh = await createTenantKey(db.prisma, PEPPER, { tenantId: keys["a"]?.tenantId ?? "", scopes: ["read"] });
    expect((await call("/v1/test-auth/whoami", { key: fresh.key })).status).toBe(200);
    await db.prisma.apiKey.update({ where: { id: fresh.keyId }, data: { revokedAt: now } });
    expect((await call("/v1/test-auth/whoami", { key: fresh.key })).status).toBe(401);
  });

  it("expires a key exactly at its expiry time", async () => {
    now = new Date((keys["aExpired"]?.expiresAt?.getTime() ?? 0) - 1);
    expect((await call("/v1/test-auth/whoami", { key: key("aExpired") })).status).toBe(200);
    now = new Date(keys["aExpired"]?.expiresAt ?? 0);
    expect((await call("/v1/test-auth/whoami", { key: key("aExpired") })).status).toBe(401);
    now = new Date("2026-12-18T12:00:00Z");
  });

  it("refuses a valid key of a suspended tenant with 403, not 401", async () => {
    const res = await call("/v1/test-auth/whoami", { key: key("suspended") });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "forbidden" });
  });
});

describe.skipIf(!shouldRunDatabaseTests)("scopes", { tags: ["integration"] }, () => {
  it("a read-only key can GET but not write", async () => {
    expect((await call("/v1/test-auth/customers", { key: key("aRead") })).status).toBe(200);
    const res = await call("/v1/test-auth/customers", { method: "POST", key: key("aRead"), body: { name: "x" } });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "forbidden" });
  });

  it("an admin route needs the admin scope on top of read", async () => {
    expect((await call("/v1/test-auth/admin", { key: key("a") })).status).toBe(403);
    expect((await call("/v1/test-auth/admin", { key: key("aRead") })).status).toBe(403);
    expect((await call("/v1/test-auth/admin", { key: key("aAdmin") })).status).toBe(200);
  });
});

describe.skipIf(!shouldRunDatabaseTests)("GET /v1/api-keys/current", { tags: ["integration"] }, () => {
  it("returns the id and scopes of the key that made the request, for each key", async () => {
    for (const [name, scopes] of [
      ["aRead", ["read"]],
      ["a", ["read", "write"]],
      ["aAdmin", ["read", "write", "admin"]],
    ] as const) {
      const res = await call("/v1/api-keys/current", { key: key(name) });
      expect(res.status, name).toBe(200);
      expect(await res.json(), name).toEqual({ id: keys[name]?.keyId, scopes });
    }
  });

  it("never returns the secret, the prefix or the tenant", async () => {
    const res = await call("/v1/api-keys/current", { key: key("a") });
    const text = await res.text();
    expect(text).not.toContain(key("a"));
    expect(text).not.toContain(keys["a"]?.prefix ?? "missing");
    expect(text).not.toContain(keys["a"]?.tenantId ?? "missing");
  });

  it("answers 401 without a valid key, like every other route", async () => {
    expect((await call("/v1/api-keys/current")).status).toBe(401);
    expect((await call("/v1/api-keys/current", { key: key("aRevoked") })).status).toBe(401);
  });
});

describe.skipIf(!shouldRunDatabaseTests)("every /v1 route requires a key", { tags: ["integration"] }, () => {
  it("answers 401 without a key for every documented route that is not explicitly public", async () => {
    const doc = (await (await call("/v1/openapi.json")).json()) as { paths: Record<string, Record<string, unknown>> };
    const checked: string[] = [];
    for (const [path, methods] of Object.entries(doc.paths)) {
      for (const method of Object.keys(methods)) {
        const route = `${method.toUpperCase()} ${path}`;
        const url = path.replace(/\{[^}]+\}/g, "00000000-0000-0000-0000-000000000000");
        const res = await call(url, { method: method.toUpperCase(), ...(method === "get" || method === "delete" ? {} : { body: {} }) });
        checked.push(route);
        expect(res.status, route).toBe(PUBLIC_ROUTES.has(route) ? 200 : 401);
      }
    }
    expect(checked.length).toBeGreaterThanOrEqual(6); // the test controller's routes are in the document
    expect(checked).toContain("GET /v1/test-auth/public");
    expect(checked).toContain("GET /health/live");
    expect(checked).toContain("GET /health/ready");
  });

  it("keeps the unversioned health probes open", async () => {
    expect((await call("/health/live")).status).toBe(200);
    expect((await call("/health/ready")).status).toBe(200);
  });
});

describe.skipIf(!shouldRunDatabaseTests)("tenant isolation through the scoped client", { tags: ["integration"] }, () => {
  it("never shows, changes or deletes another tenant's rows", async () => {
    const mine = (await (await call("/v1/test-auth/customers", { method: "POST", key: key("a"), body: { name: "alice" } })).json()) as {
      id: string;
      tenantId: string;
    };
    const theirs = (await (await call("/v1/test-auth/customers", { method: "POST", key: key("b"), body: { name: "bob" } })).json()) as { id: string };
    expect(mine.tenantId).toBe(keys["a"]?.tenantId);

    const list = (await (await call("/v1/test-auth/customers", { key: key("a") })).json()) as { id: string }[];
    expect(list.map((c) => c.id)).toContain(mine.id);
    expect(list.map((c) => c.id)).not.toContain(theirs.id);

    expect((await call(`/v1/test-auth/customers/${theirs.id}`, { key: key("a") })).status).toBe(404);
    expect((await call(`/v1/test-auth/customers/${theirs.id}`, { key: key("b") })).status).toBe(200);
    const deleted = await call(`/v1/test-auth/customers/${theirs.id}`, { method: "DELETE", key: key("a") });
    expect(deleted.status).toBe(404);
    expect((await call(`/v1/test-auth/customers/${theirs.id}`, { key: key("b") })).status).toBe(200);
  });

  it("ignores a tenantId smuggled into the body", async () => {
    const res = await call("/v1/test-auth/customers", { method: "POST", key: key("a"), body: { name: "mallory", tenantId: keys["b"]?.tenantId } });
    expect(res.status).toBeLessThan(500);
    const rows = await db.prisma.customer.findMany({ where: { name: "mallory" } });
    expect(rows.every((r) => r.tenantId === keys["a"]?.tenantId)).toBe(true);
  });
});

describe.skipIf(!shouldRunDatabaseTests)("last_used_at", { tags: ["integration"] }, () => {
  const lastUsed = async (id: string) => (await db.prisma.apiKey.findUniqueOrThrow({ where: { id } })).lastUsedAt;
  const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

  it("is written on first use and then at most once a minute", async () => {
    const fresh = await createTenantKey(db.prisma, PEPPER, { tenantId: keys["a"]?.tenantId ?? "", scopes: ["read"] });
    expect(await lastUsed(fresh.keyId)).toBeNull();

    now = new Date("2026-12-18T13:00:00Z");
    await call("/v1/test-auth/whoami", { key: fresh.key });
    await settle();
    expect((await lastUsed(fresh.keyId))?.toISOString()).toBe("2026-12-18T13:00:00.000Z");

    now = new Date(now.getTime() + LAST_USED_INTERVAL_MS - 1_000);
    await call("/v1/test-auth/whoami", { key: fresh.key });
    await settle();
    expect((await lastUsed(fresh.keyId))?.toISOString()).toBe("2026-12-18T13:00:00.000Z");

    now = new Date("2026-12-18T13:01:01Z");
    await call("/v1/test-auth/whoami", { key: fresh.key });
    await settle();
    expect((await lastUsed(fresh.keyId))?.toISOString()).toBe("2026-12-18T13:01:01.000Z");
    now = new Date("2026-12-18T12:00:00Z");
  });
});

describe.skipIf(!shouldRunDatabaseTests)("the key secret is never kept", { tags: ["integration"] }, () => {
  it("is absent from the database and from every log line, which carry keyId and tenantId instead", async () => {
    await call("/v1/test-auth/whoami", { key: key("a") });
    await call("/v1/test-auth/whoami", { key: `mpk_${keys["a"]?.prefix}_${"1".repeat(64)}` });
    const logs = logLines.join("");
    const stored = JSON.stringify(
      await db.pool
        .query<{ key_hash: Buffer }>(`SELECT * FROM api_keys`)
        .then((r) => r.rows.map((row) => ({ ...row, key_hash: row.key_hash.toString("hex") }))),
    );
    for (const seeded of Object.values(keys)) {
      const secret = seeded.key.split("_")[2] ?? "";
      expect(secret).toHaveLength(64);
      expect(stored, "database").not.toContain(secret);
      expect(logs, "logs").not.toContain(secret);
      expect(logs, "logs").not.toContain(seeded.key);
    }
    expect(logs).not.toContain("1".repeat(64));
    const completed = logLines
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((l) => l["msg"] === "request completed" && l["keyId"] === keys["a"]?.keyId);
    expect(completed.length).toBeGreaterThan(0);
    expect(completed[0]).toMatchObject({ tenantId: keys["a"]?.tenantId, keyId: keys["a"]?.keyId });
  });
});
