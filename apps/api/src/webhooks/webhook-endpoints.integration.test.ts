import "reflect-metadata";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { Writable } from "node:stream";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AppModule } from "../app.module.js";
import { AuditService } from "../audit/audit.service.js";
import { createTenantKey, type SeededKey } from "../auth/seed.js";
import { configureApp } from "../bootstrap.js";
import { createLogger } from "../common/logging.js";
import { SecretBox } from "../common/secret-box.js";
import { testConfig } from "../common/test-config.js";
import { APP_CONFIG, LOGGER, PG_POOL, REDIS_CLIENT } from "../common/tokens.js";
import { PrismaService } from "../database/prisma.service.js";
import { createTestDatabase, shouldRunDatabaseTests, type TestDatabase } from "../database/test-database.js";
import { TenantDbService } from "../database/tenant-db.js";
import { RATE_LIMIT_STORE } from "../rate-limit/rate-limit.js";
import type { RateLimitHit, RateLimitStore } from "../rate-limit/rate-limit.store.js";
import { WebhookEndpointsService, webhookSecretContext } from "./webhook-endpoints.service.js";

const PEPPER = "webhook-endpoints-test-pepper-0123456789";
const ENCRYPTION_KEY = randomBytes(32).toString("base64");
const SECRET = /^whsec_[A-Za-z0-9_-]{43}$/;
const VALID = { url: "https://hooks.example.com/muxpay", events: ["payment.confirmed"] };

/** One window per bucket, emptied before each test, so the strict limit only bites where a test means it to. */
class MemoryRateLimitStore implements RateLimitStore {
  readonly counts = new Map<string, number>();

  hit(bucket: string, windowMs: number): Promise<RateLimitHit> {
    const count = (this.counts.get(bucket) ?? 0) + 1;
    this.counts.set(bucket, count);
    return Promise.resolve({ count, resetMs: windowMs });
  }
}

const rateLimits = new MemoryRateLimitStore();

let db: TestDatabase;
let app: INestApplication;
let base: string;
const logLines: string[] = [];
const keys: Record<string, SeededKey> = {};
const created: string[] = [];

const key = (name: string): string => {
  const found = keys[name];
  if (found === undefined) throw new Error(`no key ${name}`);
  return found.key;
};

const call = (path: string, init: { method?: string; key?: string; body?: unknown } = {}) =>
  fetch(`${base}/v1/webhook-endpoints${path}`, {
    method: init.method ?? "GET",
    headers: {
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      ...(init.key === undefined ? {} : { authorization: `Bearer ${init.key}` }),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });

async function create(keyName: string, body: unknown = VALID): Promise<Record<string, unknown>> {
  const res = await call("", { method: "POST", key: key(keyName), body });
  expect(res.status).toBe(201);
  const json = (await res.json()) as Record<string, unknown>;
  created.push(json["secret"] as string);
  return json;
}

beforeAll(async () => {
  if (!shouldRunDatabaseTests) return;
  db = await createTestDatabase();
  const config = testConfig({ PORT: 0, LOG_LEVEL: "debug", DATABASE_URL: db.url, API_KEY_PEPPER: PEPPER, APP_ENCRYPTION_KEY: ENCRYPTION_KEY });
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

describe.skipIf(!shouldRunDatabaseTests)("POST /v1/webhook-endpoints", { tags: ["integration"] }, () => {
  it("creates an active endpoint and returns a whsec_ secret of 32 random bytes", async () => {
    const body = await create("a", { url: "HTTPS://Hooks.Example.COM/a", events: ["payment.confirmed", "reconciliation.mismatch"] });
    expect(Object.keys(body).sort()).toEqual(["createdAt", "disabledAt", "events", "id", "secret", "status", "url"]);
    expect(body).toMatchObject({
      url: "https://hooks.example.com/a",
      events: ["payment.confirmed", "reconciliation.mismatch"],
      status: "active",
      disabledAt: null,
    });
    expect(body["secret"]).toMatch(SECRET);
    expect(Buffer.from((body["secret"] as string).slice("whsec_".length), "base64url")).toHaveLength(32);
    expect(new Date(body["createdAt"] as string).toISOString()).toBe(body["createdAt"]);
  });

  it("tells caches not to keep the response that carries the secret", async () => {
    const res = await call("", { method: "POST", key: key("a"), body: VALID });
    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("no-store");
    created.push(((await res.json()) as { secret: string }).secret);
  });

  it("gives every endpoint its own secret", async () => {
    const one = await create("a");
    const two = await create("a");
    expect(one["secret"]).not.toBe(two["secret"]);
    expect(one["id"]).not.toBe(two["id"]);
  });

  it("stores the secret only sealed: AES-256-GCM, tagged with the key id, bound to the tenant", async () => {
    const body = await create("a");
    const row = await db.prisma.webhookEndpoint.findUniqueOrThrow({ where: { id: body["id"] as string } });
    const box = new SecretBox([ENCRYPTION_KEY]);
    expect(row.secretKeyId).toBe(box.currentKeyId);
    expect(row.tenantId).toBe(keys["a"]?.tenantId);
    const sealed = { keyId: row.secretKeyId, ciphertext: Buffer.from(row.secretCiphertext) };
    expect(box.open(sealed, webhookSecretContext(row.tenantId))).toBe(body["secret"]);
    expect(() => box.open(sealed, webhookSecretContext(keys["b"]?.tenantId ?? ""))).toThrow();
  });

  it.each([
    ["http URL", { ...VALID, url: "http://hooks.example.com/" }, /url must use https/],
    ["private target", { ...VALID, url: "https://169.254.169.254/latest" }, /url must not target a private/],
    ["loopback name", { ...VALID, url: "https://localhost/hook" }, /url must not target a private/],
    ["credentials", { ...VALID, url: "https://u:p@hooks.example.com/" }, /url must not contain credentials/],
    ["relative URL", { ...VALID, url: "/hook" }, /url must be an absolute URL/],
  ])("refuses a %s with 400 validation_failed", async (_name, body, detail) => {
    const res = await call("", { method: "POST", key: key("a"), body });
    expect(res.status).toBe(400);
    const problem = (await res.json()) as { code: string; detail: string };
    expect(problem.code).toBe("validation_failed");
    expect(problem.detail).toMatch(detail);
  });

  it.each([
    ["no events", { url: VALID.url, events: [] }],
    ["an unknown event", { url: VALID.url, events: ["payment.created"] }],
    ["a repeated event", { url: VALID.url, events: ["payment.confirmed", "payment.confirmed"] }],
    ["no url", { events: ["payment.confirmed"] }],
    ["an empty url", { url: "", events: ["payment.confirmed"] }],
    ["a url over 2048 characters", { url: `https://hooks.example.com/${"a".repeat(2048)}`, events: ["payment.confirmed"] }],
  ])("refuses a body with %s", async (_name, body) => {
    const res = await call("", { method: "POST", key: key("a"), body });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe("validation_failed");
  });

  it("stores nothing when the request is refused", async () => {
    const before = await db.prisma.webhookEndpoint.count();
    await call("", { method: "POST", key: key("a"), body: { ...VALID, url: "http://hooks.example.com/" } });
    expect(await db.prisma.webhookEndpoint.count()).toBe(before);
  });
});

describe.skipIf(!shouldRunDatabaseTests)("scopes", { tags: ["integration"] }, () => {
  it("needs a key: 401 without one", async () => {
    expect((await call("")).status).toBe(401);
    expect((await call("", { method: "POST", body: VALID })).status).toBe(401);
  });

  it("needs admin on top of read or write: 403 for a read+write key", async () => {
    for (const [method, path, body] of [
      ["GET", "", undefined],
      ["POST", "", VALID],
      ["DELETE", "/00000000-0000-7000-8000-000000000000", undefined],
      ["POST", "/00000000-0000-7000-8000-000000000000/rotate-secret", undefined],
    ] as const) {
      const res = await call(path, { method, key: key("aWrite"), ...(body === undefined ? {} : { body }) });
      expect(res.status, `${method} ${path}`).toBe(403);
    }
  });

  it("needs write to create or rotate: 403 for a read+admin key, which can still list", async () => {
    expect((await call("", { method: "POST", key: key("aAdminRead"), body: VALID })).status).toBe(403);
    const endpoint = await create("a");
    expect((await call(`/${endpoint["id"] as string}/rotate-secret`, { method: "POST", key: key("aAdminRead") })).status).toBe(403);
    expect((await call("", { key: key("aAdminRead") })).status).toBe(200);
  });
});

describe.skipIf(!shouldRunDatabaseTests)("Idempotency-Key", { tags: ["integration"] }, () => {
  it("is refused on POST, so the secret never reaches the idempotency table", async () => {
    const before = await db.prisma.webhookEndpoint.count();
    const res = await fetch(`${base}/v1/webhook-endpoints`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key("a")}`, "idempotency-key": "webhook-endpoint-create" },
      body: JSON.stringify(VALID),
    });
    expect(res.status).toBe(400);
    expect(await db.prisma.webhookEndpoint.count()).toBe(before);
    expect(await db.prisma.idempotencyKey.count({ where: { key: "webhook-endpoint-create" } })).toBe(0);
  });
});

describe.skipIf(!shouldRunDatabaseTests)("strict rate limit", { tags: ["integration"] }, () => {
  it("allows 10 management calls per key per minute and answers the 11th with 429", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 10; i++) statuses.push((await call("", { key: key("a") })).status);
    expect(statuses).toEqual(Array<number>(10).fill(200));
    const res = await call("", { method: "POST", key: key("a"), body: VALID });
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    expect(((await res.json()) as { code: string }).code).toBe("rate_limited");
    // Another key of the same tenant has its own count.
    expect((await call("", { key: key("aAdminRead") })).status).toBe(200);
  });
});

describe.skipIf(!shouldRunDatabaseTests)("GET /v1/webhook-endpoints", { tags: ["integration"] }, () => {
  it("lists the tenant's endpoints in creation order, never with the secret", async () => {
    const b1 = await create("b", { url: "https://b.example.com/1", events: ["payment.confirmed"] });
    const b2 = await create("b", { url: "https://b.example.com/2", events: ["payment.unattributed"] });
    const res = await call("", { key: key("b") });
    expect(res.status).toBe(200);
    const text = await res.text();
    const { data } = JSON.parse(text) as { data: Record<string, unknown>[] };
    expect(data.map((e) => e["id"])).toEqual([b1["id"], b2["id"]]);
    for (const endpoint of data) expect(Object.keys(endpoint).sort()).toEqual(["createdAt", "disabledAt", "events", "id", "status", "url"]);
    expect(text).not.toContain("whsec_");
    expect(text).not.toMatch(/ciphertext|keyId|tenantId/i);
  });

  it("does not show another tenant's endpoints", async () => {
    const mine = await create("a", { url: "https://only-a.example.com/", events: ["payment.confirmed"] });
    const { data } = (await (await call("", { key: key("b") })).json()) as { data: { id: string; url: string }[] };
    expect(data.map((e) => e.id)).not.toContain(mine["id"]);
    expect(data.every((e) => e.url.startsWith("https://b.example.com/"))).toBe(true);
  });
});

describe.skipIf(!shouldRunDatabaseTests)("DELETE /v1/webhook-endpoints/:id", { tags: ["integration"] }, () => {
  it("disables the endpoint, keeps the row, and is idempotent", async () => {
    const body = await create("a");
    const res = await call(`/${body["id"] as string}`, { method: "DELETE", key: key("a") });
    expect(res.status).toBe(200);
    const disabled = (await res.json()) as Record<string, unknown>;
    expect(disabled).toMatchObject({ id: body["id"], status: "disabled" });
    expect(disabled["secret"]).toBeUndefined();
    expect(new Date(disabled["disabledAt"] as string).getTime()).toBeGreaterThan(0);

    const again = (await (await call(`/${body["id"] as string}`, { method: "DELETE", key: key("a") })).json()) as Record<string, unknown>;
    expect(again["disabledAt"]).toBe(disabled["disabledAt"]);

    const row = await db.prisma.webhookEndpoint.findUniqueOrThrow({ where: { id: body["id"] as string } });
    expect(row.status).toBe("disabled");
    const { data } = (await (await call("", { key: key("a") })).json()) as { data: Record<string, unknown>[] };
    expect(data.find((e) => e["id"] === body["id"])).toMatchObject({ status: "disabled" });
  });

  it("answers 404 for another tenant's endpoint and leaves it active", async () => {
    const body = await create("a");
    const res = await call(`/${body["id"] as string}`, { method: "DELETE", key: key("b") });
    expect(res.status).toBe(404);
    expect(((await res.json()) as { code: string }).code).toBe("not_found");
    const row = await db.prisma.webhookEndpoint.findUniqueOrThrow({ where: { id: body["id"] as string } });
    expect(row.status).toBe("active");
    expect(row.disabledAt).toBeNull();
  });

  it.each(["00000000-0000-7000-8000-000000000000", "not-a-uuid", "1"])("answers 404 for the unknown id %s", async (id) => {
    const res = await call(`/${id}`, { method: "DELETE", key: key("a") });
    expect(res.status).toBe(404);
    expect(((await res.json()) as { code: string }).code).toBe("not_found");
  });
});

describe.skipIf(!shouldRunDatabaseTests)("POST /v1/webhook-endpoints/:id/rotate-secret", { tags: ["integration"] }, () => {
  it("returns a new secret once, keeps the old one encrypted until the overlap ends, and forbids caching", async () => {
    const old = await create("a");
    const before = Date.now();
    const res = await call(`/${old["id"] as string}/rotate-secret`, { method: "POST", key: key("a") });
    const after = Date.now();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as Record<string, unknown>;
    created.push(body["secret"] as string);
    expect(Object.keys(body).sort()).toEqual(["createdAt", "disabledAt", "events", "id", "previousSecretExpiresAt", "secret", "status", "url"]);
    expect(body).toMatchObject({ id: old["id"], url: old["url"], events: old["events"], status: "active", disabledAt: null });
    expect(body["secret"]).toMatch(SECRET);
    expect(body["secret"]).not.toBe(old["secret"]);
    // The test config leaves the overlap at its default of 24 hours.
    const expires = new Date(body["previousSecretExpiresAt"] as string).getTime();
    expect(expires).toBeGreaterThanOrEqual(before + 86_400_000);
    expect(expires).toBeLessThanOrEqual(after + 86_400_000);

    const row = await db.prisma.webhookEndpoint.findUniqueOrThrow({ where: { id: old["id"] as string } });
    const box = new SecretBox([ENCRYPTION_KEY]);
    const context = webhookSecretContext(row.tenantId);
    expect(row.secretKeyId).toBe(box.currentKeyId);
    expect(box.open({ keyId: row.secretKeyId, ciphertext: Buffer.from(row.secretCiphertext) }, context)).toBe(body["secret"]);
    expect(row.previousSecretKeyId).toBe(box.currentKeyId);
    expect(row.previousSecretCiphertext).not.toBeNull();
    expect(box.open({ keyId: row.previousSecretKeyId as string, ciphertext: Buffer.from(row.previousSecretCiphertext as Uint8Array) }, context)).toBe(
      old["secret"],
    );
    expect(row.previousSecretExpiresAt?.toISOString()).toBe(body["previousSecretExpiresAt"]);

    // Neither the list nor the audit trail carries a secret or the previous-secret columns.
    const listText = await (await call("", { key: key("a") })).text();
    expect(listText).not.toContain("whsec_");
    expect(listText).not.toMatch(/previousSecret/i);
    const audit = await db.prisma.auditLog.findFirstOrThrow({
      where: { resourceId: old["id"] as string, action: "webhook_endpoint.secret_rotated" },
    });
    expect(audit).toMatchObject({
      actorKeyId: keys["a"]?.keyId,
      resourceType: "webhook_endpoint",
      ip: expect.stringMatching(/^(::ffff:)?127\.0\.0\.1$/) as string,
      details: { host: "hooks.example.com", overlapEndsAt: body["previousSecretExpiresAt"] },
    });
    expect(JSON.stringify(audit)).not.toContain("whsec_");
  });

  it("replaces the previous secret on another rotation, so only current and previous are valid", async () => {
    const first = await create("a");
    const rotate = async (): Promise<Record<string, unknown>> => {
      const res = await call(`/${first["id"] as string}/rotate-secret`, { method: "POST", key: key("a") });
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      created.push(body["secret"] as string);
      return body;
    };
    const second = await rotate();
    const third = await rotate();
    expect(new Set([first["secret"], second["secret"], third["secret"]]).size).toBe(3);

    const row = await db.prisma.webhookEndpoint.findUniqueOrThrow({ where: { id: first["id"] as string } });
    const box = new SecretBox([ENCRYPTION_KEY]);
    const context = webhookSecretContext(row.tenantId);
    expect(box.open({ keyId: row.secretKeyId, ciphertext: Buffer.from(row.secretCiphertext) }, context)).toBe(third["secret"]);
    expect(box.open({ keyId: row.previousSecretKeyId as string, ciphertext: Buffer.from(row.previousSecretCiphertext as Uint8Array) }, context)).toBe(
      second["secret"],
    );
    expect(await db.prisma.auditLog.count({ where: { resourceId: first["id"] as string, action: "webhook_endpoint.secret_rotated" } })).toBe(2);
  });

  it("waits for a rotation that holds the row, and keeps the secret that one left as the previous one", async () => {
    const endpoint = await create("a");
    const id = endpoint["id"] as string;
    const box = new SecretBox([ENCRYPTION_KEY]);
    const context = webhookSecretContext((await db.prisma.webhookEndpoint.findUniqueOrThrow({ where: { id } })).tenantId);
    const other = `whsec_${"x".repeat(43)}`;
    const sealed = box.seal(other, context);

    // Another rotation is in flight: it holds the row and has already replaced the secret, but has not committed yet.
    const client = await db.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT id FROM webhook_endpoints WHERE id = $1 FOR UPDATE", [id]);
      const pending = call(`/${id}/rotate-secret`, { method: "POST", key: key("a") });
      let settled = false;
      void pending.then(() => (settled = true));
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(settled).toBe(false);
      await client.query("UPDATE webhook_endpoints SET secret_ciphertext = $2, secret_key_id = $3 WHERE id = $1", [id, sealed.ciphertext, sealed.keyId]);
      await client.query("COMMIT");

      const res = await pending;
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      created.push(body["secret"] as string);
      const row = await db.prisma.webhookEndpoint.findUniqueOrThrow({ where: { id } });
      expect(box.open({ keyId: row.secretKeyId, ciphertext: Buffer.from(row.secretCiphertext) }, context)).toBe(body["secret"]);
      // Read before the lock, the previous secret would be the original one and the other rotation's secret would be lost.
      expect(box.open({ keyId: row.previousSecretKeyId as string, ciphertext: Buffer.from(row.previousSecretCiphertext as Uint8Array) }, context)).toBe(other);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  });

  it("rolls the rotation back when the audit row cannot be written, so no secret is replaced that nobody was shown", async () => {
    const endpoint = await create("a");
    const id = endpoint["id"] as string;
    const before = await db.prisma.webhookEndpoint.findUniqueOrThrow({ where: { id } });
    await db.prisma.$executeRawUnsafe(
      `CREATE FUNCTION fail_rotation_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
         IF NEW.action = 'webhook_endpoint.secret_rotated' THEN RAISE EXCEPTION 'audit refused'; END IF;
         RETURN NEW;
       END $$`,
    );
    await db.prisma.$executeRawUnsafe("CREATE TRIGGER fail_rotation_audit BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION fail_rotation_audit()");
    try {
      const res = await call(`/${id}/rotate-secret`, { method: "POST", key: key("a") });
      expect(res.status).toBe(500);
    } finally {
      await db.prisma.$executeRawUnsafe("DROP TRIGGER IF EXISTS fail_rotation_audit ON audit_log");
      await db.prisma.$executeRawUnsafe("DROP FUNCTION IF EXISTS fail_rotation_audit()");
    }
    const after = await db.prisma.webhookEndpoint.findUniqueOrThrow({ where: { id } });
    expect(Buffer.from(after.secretCiphertext).equals(Buffer.from(before.secretCiphertext))).toBe(true);
    expect([after.previousSecretCiphertext, after.previousSecretExpiresAt]).toEqual([null, null]);
  });

  it("keeps no previous secret when the overlap is 0, and says so", async () => {
    const config = testConfig({ DATABASE_URL: db.url, API_KEY_PEPPER: PEPPER, APP_ENCRYPTION_KEY: ENCRYPTION_KEY, WEBHOOK_SECRET_ROTATION_OVERLAP_SECONDS: 0 });
    const prisma = new PrismaService(config);
    try {
      const tenantDb = new TenantDbService(prisma);
      const service = new WebhookEndpointsService(tenantDb, prisma, new SecretBox([ENCRYPTION_KEY]), config, new AuditService(tenantDb));
      const endpoint = await create("a");
      const id = endpoint["id"] as string;
      const owner = keys["a"] as SeededKey;

      const rotated = await service.rotateSecret({ tenantId: owner.tenantId, keyId: owner.keyId, scopes: ["read", "write", "admin"] }, id, null);

      expect(rotated.previousSecretExpiresAt).toBeNull();
      created.push(rotated.secret);
      const row = await db.prisma.webhookEndpoint.findUniqueOrThrow({ where: { id } });
      expect([row.previousSecretCiphertext, row.previousSecretKeyId, row.previousSecretExpiresAt]).toEqual([null, null, null]);
      const box = new SecretBox([ENCRYPTION_KEY]);
      expect(box.open({ keyId: row.secretKeyId, ciphertext: Buffer.from(row.secretCiphertext) }, webhookSecretContext(owner.tenantId))).toBe(rotated.secret);
    } finally {
      await prisma.$disconnect();
    }
  });

  it("answers 409 for a disabled endpoint, leaves the secret alone and writes no audit entry", async () => {
    const endpoint = await create("a");
    const id = endpoint["id"] as string;
    expect((await call(`/${id}`, { method: "DELETE", key: key("a") })).status).toBe(200);
    const before = await db.prisma.webhookEndpoint.findUniqueOrThrow({ where: { id } });
    const res = await call(`/${id}/rotate-secret`, { method: "POST", key: key("a") });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe("conflict");
    const after = await db.prisma.webhookEndpoint.findUniqueOrThrow({ where: { id } });
    expect(Buffer.from(after.secretCiphertext)).toEqual(Buffer.from(before.secretCiphertext));
    expect(after.previousSecretCiphertext).toBeNull();
    expect(await db.prisma.auditLog.count({ where: { resourceId: id, action: "webhook_endpoint.secret_rotated" } })).toBe(0);
  });

  it("answers 404 for another tenant's endpoint and does not rotate it", async () => {
    const endpoint = await create("a");
    const id = endpoint["id"] as string;
    const before = await db.prisma.webhookEndpoint.findUniqueOrThrow({ where: { id } });
    const res = await call(`/${id}/rotate-secret`, { method: "POST", key: key("b") });
    expect(res.status).toBe(404);
    expect(((await res.json()) as { code: string }).code).toBe("not_found");
    const after = await db.prisma.webhookEndpoint.findUniqueOrThrow({ where: { id } });
    expect(Buffer.from(after.secretCiphertext)).toEqual(Buffer.from(before.secretCiphertext));
    expect(after.previousSecretCiphertext).toBeNull();
    expect(await db.prisma.auditLog.count({ where: { resourceId: id, action: "webhook_endpoint.secret_rotated" } })).toBe(0);
  });

  it.each(["00000000-0000-7000-8000-000000000000", "not-a-uuid", "1"])("answers 404 for the unknown id %s", async (id) => {
    const res = await call(`/${id}/rotate-secret`, { method: "POST", key: key("a") });
    expect(res.status).toBe(404);
    expect(((await res.json()) as { code: string }).code).toBe("not_found");
  });

  it("is refused when Idempotency-Key is sent, so the secret never reaches the idempotency table", async () => {
    const endpoint = await create("a");
    const id = endpoint["id"] as string;
    const before = await db.prisma.webhookEndpoint.findUniqueOrThrow({ where: { id } });
    const res = await fetch(`${base}/v1/webhook-endpoints/${id}/rotate-secret`, {
      method: "POST",
      headers: { authorization: `Bearer ${key("a")}`, "idempotency-key": "rotate-webhook-secret" },
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe("validation_failed");
    const after = await db.prisma.webhookEndpoint.findUniqueOrThrow({ where: { id } });
    expect(Buffer.from(after.secretCiphertext)).toEqual(Buffer.from(before.secretCiphertext));
    expect(after.previousSecretCiphertext).toBeNull();
    expect(await db.prisma.idempotencyKey.count({ where: { key: "rotate-webhook-secret" } })).toBe(0);
  });
});

describe.skipIf(!shouldRunDatabaseTests)("the plain secret is never kept", { tags: ["integration"] }, () => {
  it("is absent from every column of every table and from every log line", async () => {
    await create("a");
    expect(created.length).toBeGreaterThan(5);
    const tables = await db.pool.query<{ tablename: string }>("SELECT tablename FROM pg_tables WHERE schemaname = 'public'");
    let dump = "";
    for (const { tablename } of tables.rows) {
      const rows = await db.pool.query(`SELECT * FROM "${tablename}"`);
      dump += JSON.stringify(rows.rows, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v));
      for (const row of rows.rows as Record<string, unknown>[]) {
        for (const value of Object.values(row)) if (Buffer.isBuffer(value)) dump += value.toString("latin1");
      }
    }
    const logs = logLines.join("\n");
    expect(logs.length).toBeGreaterThan(0);
    for (const secret of created) {
      const body = secret.slice("whsec_".length);
      expect(dump).not.toContain(body);
      expect(dump).not.toContain(Buffer.from(body, "base64url").toString("latin1"));
      expect(logs).not.toContain(body);
    }
    expect(dump).not.toContain("whsec_");
    expect(logs).not.toContain("whsec_");
  });
});

describe.skipIf(!shouldRunDatabaseTests)("database rules", { tags: ["integration"] }, () => {
  const row = () => ({
    tenantId: keys["a"]?.tenantId ?? "",
    url: "https://hooks.example.com/",
    events: ["payment.confirmed"],
    secretCiphertext: new Uint8Array(29),
    secretKeyId: "k_0123456789abcdef",
  });

  it("accepts a well-formed row", async () => {
    await expect(db.prisma.webhookEndpoint.create({ data: row() })).resolves.toBeDefined();
    await expect(
      db.prisma.webhookEndpoint.create({
        data: {
          ...row(),
          previousSecretCiphertext: new Uint8Array(29),
          previousSecretKeyId: "k_0123456789abcdef",
          previousSecretExpiresAt: new Date(Date.now() + 3_600_000),
        },
      }),
    ).resolves.toBeDefined();
  });

  it.each([
    ["a non-http url", { url: "ftp://hooks.example.com/" }],
    ["a url over 2048 characters", { url: `https://h.example.com/${"a".repeat(2048)}` }],
    ["no events", { events: [] }],
    ["a ciphertext too short for nonce and tag", { secretCiphertext: new Uint8Array(28) }],
    ["a malformed key id", { secretKeyId: "k_xyz" }],
    ["disabled without disabled_at", { status: "disabled" as const }],
    ["disabled_at while active", { disabledAt: new Date() }],
    ["previous ciphertext without key id", { previousSecretCiphertext: new Uint8Array(29), previousSecretExpiresAt: new Date(Date.now() + 3_600_000) }],
    ["previous key id without ciphertext", { previousSecretKeyId: "k_0123456789abcdef", previousSecretExpiresAt: new Date(Date.now() + 3_600_000) }],
    ["previous expiry without ciphertext", { previousSecretExpiresAt: new Date(Date.now() + 3_600_000) }],
    ["previous ciphertext without expiry", { previousSecretCiphertext: new Uint8Array(29), previousSecretKeyId: "k_0123456789abcdef" }],
    [
      "a previous ciphertext too short for nonce and tag",
      {
        previousSecretCiphertext: new Uint8Array(28),
        previousSecretKeyId: "k_0123456789abcdef",
        previousSecretExpiresAt: new Date(Date.now() + 3_600_000),
      },
    ],
    [
      "a malformed previous key id",
      {
        previousSecretCiphertext: new Uint8Array(29),
        previousSecretKeyId: "k_xyz",
        previousSecretExpiresAt: new Date(Date.now() + 3_600_000),
      },
    ],
    [
      "a previous expiry not after the endpoint was created",
      {
        createdAt: new Date("2026-12-22T00:00:00.000Z"),
        previousSecretCiphertext: new Uint8Array(29),
        previousSecretKeyId: "k_0123456789abcdef",
        previousSecretExpiresAt: new Date("2026-12-22T00:00:00.000Z"),
      },
    ],
  ])("rejects %s", async (_name, patch) => {
    await expect(db.prisma.webhookEndpoint.create({ data: { ...row(), ...patch } })).rejects.toThrow(/check constraint|violates/i);
  });
});

// Last: these tests create endpoints for both tenants, and the listing tests above expect a tenant without any.
describe.skipIf(!shouldRunDatabaseTests)("audit log", { tags: ["integration"] }, () => {
  const trail = (tenantKey: string) =>
    db.prisma.auditLog.findMany({ where: { tenantId: keys[tenantKey]?.tenantId ?? "", resourceType: "webhook_endpoint" }, orderBy: { createdAt: "asc" } });

  it("logs the creation: who, from where, which endpoint, and no secret", async () => {
    const before = (await trail("a")).length;
    const body = await create("a");
    const rows = (await trail("a")).slice(before);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorKeyId: keys["a"]?.keyId,
      action: "webhook_endpoint.created",
      resourceId: body["id"],
      ip: expect.stringMatching(/^(::ffff:)?127\.0\.0\.1$/) as string,
      details: { host: "hooks.example.com", events: VALID.events },
    });
    expect(JSON.stringify(rows[0])).not.toContain(body["secret"] as string);
    expect(JSON.stringify(rows[0])).not.toContain("whsec_");
  });

  it("keeps the path and query of the address out of the trail", async () => {
    const before = (await trail("a")).length;
    const url = "https://hooks.example.com/services/T0001/B0002/PATHTOKEN?token=QUERYTOKEN";
    const id = (await create("a", { url, events: VALID.events }))["id"] as string;
    expect((await call(`/${id}`, { method: "DELETE", key: key("a") })).status).toBe(200);
    const rows = (await trail("a")).slice(before);
    expect(rows).toHaveLength(2);
    const text = JSON.stringify(rows);
    for (const piece of ["PATHTOKEN", "QUERYTOKEN", "/services/"]) expect(text).not.toContain(piece);
    expect(rows.map((row) => row.details)).toEqual([{ host: "hooks.example.com", events: VALID.events }, { host: "hooks.example.com" }]);
  });

  it("logs the disabling, once: disabling again writes nothing", async () => {
    const id = (await create("a"))["id"] as string;
    const before = (await trail("a")).length;
    expect((await call(`/${id}`, { method: "DELETE", key: key("a") })).status).toBe(200);
    expect((await call(`/${id}`, { method: "DELETE", key: key("a") })).status).toBe(200);
    const rows = (await trail("a")).slice(before);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorKeyId: keys["a"]?.keyId,
      action: "webhook_endpoint.disabled",
      resourceId: id,
      ip: expect.stringMatching(/^(::ffff:)?127\.0\.0\.1$/) as string,
      details: { host: "hooks.example.com" },
    });
  });

  it("writes nothing for a request that was refused or that failed", async () => {
    const id = (await create("a"))["id"] as string;
    const before = await db.prisma.auditLog.count();
    expect((await call("", { method: "POST", key: key("aWrite"), body: VALID })).status).toBe(403);
    expect((await call("", { method: "POST", key: key("a"), body: { url: "http://hooks.example.com", events: ["payment.confirmed"] } })).status).toBe(400);
    expect((await call(`/${id}`, { method: "DELETE", key: key("b") })).status).toBe(404);
    expect((await call("", { method: "POST", body: VALID })).status).toBe(401);
    expect(await db.prisma.auditLog.count()).toBe(before);
  });

  it("keeps each tenant's entries under its own tenant", async () => {
    const mine = await create("a");
    const theirs = await create("b");
    expect((await trail("a")).map((row) => row.resourceId)).toContain(mine["id"]);
    expect((await trail("a")).map((row) => row.resourceId)).not.toContain(theirs["id"]);
    expect((await trail("b")).map((row) => row.resourceId)).toContain(theirs["id"]);
  });
});
