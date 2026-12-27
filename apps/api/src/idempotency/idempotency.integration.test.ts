import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { Body, Controller, Delete, Get, HttpCode, HttpException, type INestApplication, Patch, Post } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AppModule } from "../app.module.js";
import { createTenantKey, type SeededKey } from "../auth/seed.js";
import { configureApp } from "../bootstrap.js";
import { createLogger } from "../common/logging.js";
import { testConfig } from "../common/test-config.js";
import { APP_CONFIG, LOGGER, PG_POOL, REDIS_CLIENT } from "../common/tokens.js";
import { createTestDatabase, shouldRunDatabaseTests, type TestDatabase } from "../database/test-database.js";
import { IdempotencyUnsupported } from "./idempotency.decorators.js";
import { IDEMPOTENCY_CLOCK, IDEMPOTENCY_TTL_MS, IN_PROGRESS_TIMEOUT_MS, IdempotencyService } from "./idempotency.service.js";
import { requestHash } from "./request-hash.js";

const PEPPER = "idempotency-test-pepper-0123456789abcdef";
const ORDERS = "/v1/test-idem/orders";

/** How many times each handler body ran, by `label`. */
const runs = new Map<string, number>();
const ran = (label: string): number => runs.get(label) ?? 0;
let openGate: () => void = () => undefined;
let gate: Promise<void>;
let failuresLeft = 0;

@Controller("test-idem")
class TestController {
  @Post("orders")
  create(@Body() body: { label: string }) {
    runs.set(body.label, ran(body.label) + 1);
    return { label: body.label, run: ran(body.label), id: randomUUID() };
  }

  @Post("slow")
  async slow(@Body() body: { label: string }) {
    runs.set(body.label, ran(body.label) + 1);
    await gate;
    return { label: body.label, id: randomUUID() };
  }

  @Post("flaky")
  flaky(@Body() body: { label: string }) {
    runs.set(body.label, ran(body.label) + 1);
    if (failuresLeft-- > 0) throw new HttpException("not yet", 400);
    return { label: body.label };
  }

  @Post("secret")
  @IdempotencyUnsupported()
  secret(@Body() body: { label: string }) {
    runs.set(body.label, ran(body.label) + 1);
    return { label: body.label, secret: "whsec_test" };
  }

  @Patch("orders")
  update(@Body() body: { label: string }) {
    runs.set(body.label, ran(body.label) + 1);
    return { patched: true };
  }

  @Delete("orders")
  @HttpCode(204)
  remove(@Body() body: { label?: string }) {
    runs.set(body.label ?? "delete", ran(body.label ?? "delete") + 1);
  }

  @Get("orders")
  list() {
    runs.set("get", ran("get") + 1);
    return { id: randomUUID() };
  }
}

let db: TestDatabase;
let app: INestApplication;
let base: string;
let service: IdempotencyService;
let now = new Date();
const keys: Record<string, SeededKey> = {};

const send = (path: string, init: { method?: string; key?: string; idempotencyKey?: string; body?: unknown } = {}) =>
  fetch(base + path, {
    method: init.method ?? "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${init.key ?? keys["a"]?.key}`,
      ...(init.idempotencyKey === undefined ? {} : { "idempotency-key": init.idempotencyKey }),
    },
    ...(init.method === "GET" ? {} : { body: JSON.stringify(init.body ?? {}) }),
  });
const post = (label: string, idempotencyKey: string | undefined, extra: { key?: string; path?: string } = {}) =>
  send(extra.path ?? ORDERS, {
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    ...(extra.key === undefined ? {} : { key: extra.key }),
    body: { label },
  });
const uniqueKey = () => `key-${randomUUID()}`;
const json = async (res: Response) => (await res.json()) as Record<string, unknown>;
const rowFor = (idempotencyKey: string) => db.prisma.idempotencyKey.findFirst({ where: { key: idempotencyKey } });

beforeAll(async () => {
  if (!shouldRunDatabaseTests) return;
  db = await createTestDatabase();
  const moduleRef = await Test.createTestingModule({ imports: [AppModule], controllers: [TestController] })
    .overrideProvider(APP_CONFIG)
    .useValue(testConfig({ PORT: 0, LOG_LEVEL: "silent", DATABASE_URL: db.url, API_KEY_PEPPER: PEPPER }))
    .overrideProvider(LOGGER)
    .useValue(createLogger("silent"))
    .overrideProvider(PG_POOL)
    .useValue({ query: vi.fn().mockResolvedValue({}), end: vi.fn() })
    .overrideProvider(REDIS_CLIENT)
    .useValue({ ping: vi.fn().mockResolvedValue("PONG"), quit: vi.fn() })
    .overrideProvider(IDEMPOTENCY_CLOCK)
    .useValue({ now: () => now })
    .compile();
  app = moduleRef.createNestApplication();
  configureApp(app);
  await app.listen(0, "127.0.0.1");
  base = `http://127.0.0.1:${(app.getHttpServer() as { address(): AddressInfo }).address().port}`;
  service = app.get(IdempotencyService);

  keys["a"] = await createTenantKey(db.prisma, PEPPER, { name: "tenant-a", scopes: ["read", "write"] });
  keys["aRead"] = await createTenantKey(db.prisma, PEPPER, { tenantId: keys["a"].tenantId, scopes: ["read"] });
  keys["b"] = await createTenantKey(db.prisma, PEPPER, { name: "tenant-b", scopes: ["read", "write"] });
}, 60_000);

afterAll(async () => {
  if (app) await app.close();
  if (db) await db.drop();
});

beforeEach(() => {
  now = new Date();
  failuresLeft = 0;
  gate = new Promise((resolve) => (openGate = resolve));
});

describe.skipIf(!shouldRunDatabaseTests)("Idempotency-Key", { tags: ["integration"] }, () => {
  describe("replay", () => {
    it("answers a repeated request with the stored response and runs the handler once", async () => {
      const idempotencyKey = uniqueKey();
      const first = await post("replay", idempotencyKey);
      const second = await post("replay", idempotencyKey);

      expect(first.status).toBe(201);
      expect(first.headers.get("idempotent-replayed")).toBeNull();
      expect(second.status).toBe(201);
      expect(second.headers.get("idempotent-replayed")).toBe("true");
      expect(await json(second)).toEqual(await json(first));
      expect(ran("replay")).toBe(1);
    });

    it("treats a body that differs only in key order as the same request", async () => {
      const idempotencyKey = uniqueKey();
      await send(ORDERS, { idempotencyKey, body: { label: "order", nested: { a: 1, b: 2 } } });
      const again = await send(ORDERS, { idempotencyKey, body: { nested: { b: 2, a: 1 }, label: "order" } });
      expect(again.headers.get("idempotent-replayed")).toBe("true");
      expect(ran("order")).toBe(1);
    });

    it("keeps the status of a handler that answers 204 and replays it without a body", async () => {
      const idempotencyKey = uniqueKey();
      const first = await send(ORDERS, { method: "DELETE", idempotencyKey, body: { label: "delete-once" } });
      const second = await send(ORDERS, { method: "DELETE", idempotencyKey, body: { label: "delete-once" } });
      expect([first.status, second.status]).toEqual([204, 204]);
      expect(second.headers.get("idempotent-replayed")).toBe("true");
      expect(await second.text()).toBe("");
      expect(ran("delete-once")).toBe(1);
    });

    it("makes POST /v1/customers safe to retry: one customer, the same answer", async () => {
      const idempotencyKey = uniqueKey();
      const body = { externalId: `cus-${randomUUID()}`, name: "Ada" };
      const first = await send("/v1/customers", { idempotencyKey, body });
      const retry = await send("/v1/customers", { idempotencyKey, body });

      expect([first.status, retry.status]).toEqual([201, 201]);
      expect(retry.headers.get("idempotent-replayed")).toBe("true");
      expect(await json(retry)).toEqual(await json(first));
      expect(await db.prisma.customer.count({ where: { externalId: body.externalId } })).toBe(1);
    });

    it("works for PATCH, and a key used for POST and then PATCH is a reuse", async () => {
      const idempotencyKey = uniqueKey();
      expect((await send(ORDERS, { method: "PATCH", idempotencyKey, body: { label: "patch" } })).status).toBe(200);
      expect((await send(ORDERS, { method: "PATCH", idempotencyKey, body: { label: "patch" } })).headers.get("idempotent-replayed")).toBe("true");
      expect((await send(ORDERS, { idempotencyKey, body: { label: "patch" } })).status).toBe(422);
      expect(ran("patch")).toBe(1);
    });

    it("runs a request without the header every time, and ignores the header on a GET", async () => {
      await post("plain", undefined);
      await post("plain", undefined);
      expect(ran("plain")).toBe(2);

      const idempotencyKey = uniqueKey();
      const before = ran("get");
      const [one, two] = [await send(ORDERS, { method: "GET", idempotencyKey }), await send(ORDERS, { method: "GET", idempotencyKey })];
      expect([one.status, two.status]).toEqual([200, 200]);
      expect(ran("get") - before).toBe(2);
      expect(await rowFor(idempotencyKey)).toBeNull();
    });
  });

  describe("reuse with a different request", () => {
    it("answers 422 idempotency_key_reuse for another body, and does not run the handler", async () => {
      const idempotencyKey = uniqueKey();
      await post("original", idempotencyKey);
      const reuse = await post("different", idempotencyKey);

      expect(reuse.status).toBe(422);
      expect(await json(reuse)).toMatchObject({ code: "idempotency_key_reuse", status: 422 });
      expect(ran("different")).toBe(0);
    });

    it("answers 422 for the same body sent to another path or with another query", async () => {
      const idempotencyKey = uniqueKey();
      await post("target", idempotencyKey);
      expect((await post("target", idempotencyKey, { path: `${ORDERS}?x=1` })).status).toBe(422);
      expect((await post("target", idempotencyKey, { path: "/v1/test-idem/flaky" })).status).toBe(422);
    });

    it("still answers 422 for the other body while the first request is running", async () => {
      const idempotencyKey = uniqueKey();
      const running = post("busy-a", idempotencyKey, { path: "/v1/test-idem/slow" });
      await vi.waitFor(() => expect(ran("busy-a")).toBe(1));
      expect((await post("busy-b", idempotencyKey, { path: "/v1/test-idem/slow" })).status).toBe(422);
      openGate();
      expect((await running).status).toBe(201);
    });
  });

  describe("concurrency", () => {
    it("runs the handler once when ten identical requests arrive together", async () => {
      const idempotencyKey = uniqueKey();
      const responses = await Promise.all(Array.from({ length: 10 }, () => post("burst", idempotencyKey)));
      const statuses = responses.map((res) => res.status);

      expect(ran("burst")).toBe(1);
      expect(statuses.filter((status) => status === 201).length).toBeGreaterThanOrEqual(1);
      expect(statuses.every((status) => status === 201 || status === 409)).toBe(true);
      const created = await Promise.all(responses.filter((res) => res.status === 201).map(json));
      expect(new Set(created.map((body) => body["id"])).size).toBe(1);
      expect(await db.prisma.idempotencyKey.count({ where: { key: idempotencyKey } })).toBe(1);
    });

    it("answers 409 to a retry that arrives while the first request runs, and replays it once it is done", async () => {
      const idempotencyKey = uniqueKey();
      const running = post("slow", idempotencyKey, { path: "/v1/test-idem/slow" });
      await vi.waitFor(() => expect(ran("slow")).toBe(1));

      const early = await post("slow", idempotencyKey, { path: "/v1/test-idem/slow" });
      expect(early.status).toBe(409);
      expect(await json(early)).toMatchObject({ code: "conflict" });

      openGate();
      const first = await running;
      const retry = await post("slow", idempotencyKey, { path: "/v1/test-idem/slow" });
      expect(retry.status).toBe(201);
      expect(retry.headers.get("idempotent-replayed")).toBe("true");
      expect(await json(retry)).toEqual(await json(first));
      expect(ran("slow")).toBe(1);
    });
  });

  describe("failures", () => {
    it("does not store a failed response: the retry runs the handler again, and its success is then stored", async () => {
      const idempotencyKey = uniqueKey();
      failuresLeft = 1;
      const path = "/v1/test-idem/flaky";
      expect((await post("flaky", idempotencyKey, { path })).status).toBe(400);
      expect(await rowFor(idempotencyKey)).toBeNull();

      expect((await post("flaky", idempotencyKey, { path })).status).toBe(201);
      const replay = await post("flaky", idempotencyKey, { path });
      expect(replay.headers.get("idempotent-replayed")).toBe("true");
      expect(ran("flaky")).toBe(2);
    });

    it("does not store a request that validation or the guard refused", async () => {
      const idempotencyKey = uniqueKey();
      expect((await post("readonly", idempotencyKey, { key: keys["aRead"]?.key ?? "" })).status).toBe(403);
      expect((await post("anonymous", idempotencyKey, { key: "mpk_nope" })).status).toBe(401);
      expect(await rowFor(idempotencyKey)).toBeNull();
      expect(ran("readonly")).toBe(0);
    });

    it.each([
      ["empty", ""],
      ["with a space", "has space"],
      ["with a non-ASCII character", "chave-ã"],
      ["over 255 characters", "k".repeat(256)],
    ])("refuses a key that is %s with 400 validation_failed", async (_label, idempotencyKey) => {
      const res = await post("badkey", idempotencyKey);
      expect(res.status).toBe(400);
      expect(await json(res)).toMatchObject({ code: "validation_failed" });
      expect(ran("badkey")).toBe(0);
    });

    it("accepts a key of exactly 255 characters", async () => {
      expect((await post("longkey", "k".repeat(255))).status).toBe(201);
    });
  });

  describe("tenants", () => {
    it("scopes a key to its tenant: another tenant can use the same key and never sees the first response", async () => {
      const idempotencyKey = uniqueKey();
      const mine = await json(await post("tenant-a", idempotencyKey));
      const theirs = await post("tenant-b", idempotencyKey, { key: keys["b"]?.key ?? "" });

      expect(theirs.status).toBe(201);
      expect(theirs.headers.get("idempotent-replayed")).toBeNull();
      expect((await json(theirs))["label"]).toBe("tenant-b");
      expect(mine["label"]).toBe("tenant-a");
      expect(await db.prisma.idempotencyKey.count({ where: { key: idempotencyKey } })).toBe(2);
    });

    it("replays each tenant its own response when both used the same key", async () => {
      const idempotencyKey = uniqueKey();
      const mine = await json(await post("both-a", idempotencyKey));
      const theirs = await json(await post("both-b", idempotencyKey, { key: keys["b"]?.key ?? "" }));

      const mineAgain = await post("both-a", idempotencyKey);
      const theirsAgain = await post("both-b", idempotencyKey, { key: keys["b"]?.key ?? "" });
      expect([mineAgain.headers.get("idempotent-replayed"), theirsAgain.headers.get("idempotent-replayed")]).toEqual(["true", "true"]);
      expect(await json(mineAgain)).toEqual(mine);
      expect(await json(theirsAgain)).toEqual(theirs);
      expect([ran("both-a"), ran("both-b")]).toEqual([1, 1]);

      // The same body under the other tenant's key is the other tenant's request, not a reuse of this one.
      expect((await post("both-a", idempotencyKey, { key: keys["b"]?.key ?? "" })).status).toBe(422);
    });
  });

  describe("routes that must not store their response", () => {
    it("refuses the header with 400, runs nothing and stores nothing", async () => {
      const idempotencyKey = uniqueKey();
      const res = await post("secret", idempotencyKey, { path: "/v1/test-idem/secret" });
      expect(res.status).toBe(400);
      expect(await json(res)).toMatchObject({ code: "validation_failed" });
      expect(ran("secret")).toBe(0);
      expect(await rowFor(idempotencyKey)).toBeNull();
    });

    it("runs normally without the header, and still ignores the decorator on safe reads", async () => {
      expect((await post("secret-plain", undefined, { path: "/v1/test-idem/secret" })).status).toBe(201);
      expect(ran("secret-plain")).toBe(1);
    });
  });

  describe("retention and abandoned requests", () => {
    it("forgets a key after 24 hours: the same key runs again as a new request", async () => {
      const idempotencyKey = uniqueKey();
      await post("expiry", idempotencyKey);
      now = new Date(Date.now() + IDEMPOTENCY_TTL_MS + 60_000);
      const again = await post("expiry", idempotencyKey);

      expect(again.status).toBe(201);
      expect(again.headers.get("idempotent-replayed")).toBeNull();
      expect(ran("expiry")).toBe(2);
      expect(await db.prisma.idempotencyKey.count({ where: { key: idempotencyKey } })).toBe(1);
    });

    it("still replays just before the 24 hours are over", async () => {
      const idempotencyKey = uniqueKey();
      await post("almost", idempotencyKey);
      now = new Date(Date.now() + IDEMPOTENCY_TTL_MS - 60_000);
      expect((await post("almost", idempotencyKey)).headers.get("idempotent-replayed")).toBe("true");
    });

    it("purges every expired key, of every tenant, and keeps the recent ones", async () => {
      const [old, recent] = [uniqueKey(), uniqueKey()];
      await post("purge", old);
      await post("purge", old, { key: keys["b"]?.key ?? "" });
      now = new Date(Date.now() + IDEMPOTENCY_TTL_MS + 60_000);
      await db.prisma.idempotencyKey.create({
        data: { tenantId: keys["a"]?.tenantId ?? "", key: recent, requestHash: "h", createdAt: new Date(now.getTime() - 1000) },
      });

      expect(await service.purgeExpired()).toBeGreaterThanOrEqual(2);
      expect(await db.prisma.idempotencyKey.count({ where: { key: old } })).toBe(0);
      expect(await db.prisma.idempotencyKey.count({ where: { key: recent } })).toBe(1);
    });

    it("takes over a request that died without answering, once its timeout has passed", async () => {
      const idempotencyKey = uniqueKey();
      const hash = requestHash("POST", ORDERS, { label: "crashed" });
      const tenantId = keys["a"]?.tenantId ?? "";
      await db.prisma.idempotencyKey.create({
        data: { tenantId, key: idempotencyKey, requestHash: hash, lockedAt: new Date(Date.now() - IN_PROGRESS_TIMEOUT_MS - 5_000) },
      });

      const res = await post("crashed", idempotencyKey);
      expect(res.status).toBe(201);
      expect(ran("crashed")).toBe(1);
      expect((await rowFor(idempotencyKey))?.responseStatus).toBe(201);
    });

    it("lets only one of several retries take over a dead request, and holds the key while it runs", async () => {
      const idempotencyKey = uniqueKey();
      const hash = requestHash("POST", "/v1/test-idem/slow", { label: "dead" });
      await db.prisma.idempotencyKey.create({
        data: { tenantId: keys["a"]?.tenantId ?? "", key: idempotencyKey, requestHash: hash, lockedAt: new Date(Date.now() - IN_PROGRESS_TIMEOUT_MS - 5_000) },
      });
      const retries = Array.from({ length: 8 }, () => post("dead", idempotencyKey, { path: "/v1/test-idem/slow" }));
      await vi.waitFor(() => expect(ran("dead")).toBe(1));
      // The one that won has moved the lock, so a late retry sees a running request, not a dead one.
      expect((await post("dead", idempotencyKey, { path: "/v1/test-idem/slow" })).status).toBe(409);
      expect((await rowFor(idempotencyKey))?.lockedAt.getTime()).toBe(now.getTime());

      openGate();
      const statuses = (await Promise.all(retries)).map((res) => res.status).sort();
      expect(statuses.filter((status) => status === 201)).toHaveLength(1);
      expect(statuses.every((status) => status === 201 || status === 409)).toBe(true);
      expect(ran("dead")).toBe(1);
    });

    it("never erases or overwrites a response that was already stored, even if a slower attempt finishes or fails afterwards", async () => {
      const idempotencyKey = uniqueKey();
      const tenant = { tenantId: keys["a"]?.tenantId ?? "", keyId: keys["a"]?.keyId ?? "", scopes: ["read", "write"] } as const;
      expect((await service.begin(tenant, idempotencyKey, "h1")).kind).toBe("execute");
      await service.complete(tenant, idempotencyKey, 201, { winner: true });

      await service.complete(tenant, idempotencyKey, 200, { winner: false });
      await service.release(tenant, idempotencyKey);

      expect(await service.begin(tenant, idempotencyKey, "h1")).toEqual({ kind: "replay", status: 201, body: { winner: true } });
    });

    it("does not take over a request that started a moment ago", async () => {
      const idempotencyKey = uniqueKey();
      const hash = requestHash("POST", ORDERS, { label: "recent" });
      await db.prisma.idempotencyKey.create({ data: { tenantId: keys["a"]?.tenantId ?? "", key: idempotencyKey, requestHash: hash } });

      expect((await post("recent", idempotencyKey)).status).toBe(409);
      expect(ran("recent")).toBe(0);
    });
  });
});
