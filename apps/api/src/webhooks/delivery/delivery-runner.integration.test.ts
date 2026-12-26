import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { SecretBox } from "../../common/secret-box.js";
import { createTestDatabase, shouldRunDatabaseTests, type TestDatabase } from "../../database/test-database.js";
import { createTestRedis, redisUrl, shouldRunRedisTests, type TestRedis } from "../../testing/test-redis.js";
import { webhookSecretContext } from "../webhook-endpoints.service.js";
import { DELIVERY_QUEUE, DeliveryRunner, RECONCILE_MAX_PAGES, RECONCILE_PAGE } from "./delivery-runner.js";
import { WebhookDeliveryService, type DeliveryLogger } from "./delivery.service.js";
import { SafeHttpClient } from "./safe-http.js";

/**
 * The queue, the reconciler and the worker together, on a real Postgres and a real Redis, sending real requests to a
 * local server (W-05 acceptance: private targets are refused; Redis lost and restarted, pending deliveries still go out).
 */

const run = shouldRunDatabaseTests && shouldRunRedisTests;
const box = new SecretBox([randomBytes(32).toString("base64")]);
const logger: DeliveryLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };

let db: TestDatabase;
let redis: TestRedis;
let connections: Redis[] = [];
let server: Server;
let port: number;
let hits: { path: string; body: string }[] = [];
let answer: (path: string) => Promise<number> | number = () => 200;
const runners: DeliveryRunner[] = [];

const queueConnection = (): Redis => {
  // BullMQ refuses a client with keyPrefix; the test prefix goes to BullMQ's own `prefix` option instead.
  const connection = new Redis(redisUrl as string, { maxRetriesPerRequest: null });
  connections.push(connection);
  return connection;
};

let counter = 0;
async function pendingDelivery(url: string, patch: { nextAttemptAt?: Date } = {}): Promise<string> {
  const tenantId = (await db.prisma.tenant.create({ data: { name: `runner-${++counter}` } })).id;
  const sealed = box.seal("whsec_test", webhookSecretContext(tenantId));
  const endpointId = (
    await db.prisma.webhookEndpoint.create({
      data: { tenantId, url, events: ["reconciliation.mismatch"], secretCiphertext: new Uint8Array(sealed.ciphertext), secretKeyId: sealed.keyId },
    })
  ).id;
  const eventId = `evt_${randomBytes(16).toString("hex")}`;
  const payload = { id: eventId, type: "reconciliation.mismatch", api_version: "2026-12-01", created_at: new Date().toISOString(), data: {} };
  await db.prisma.webhookEvent.create({ data: { id: eventId, tenantId, type: "reconciliation.mismatch", dedupeKey: `k:${eventId}`, payload } });
  return (
    await db.prisma.webhookDelivery.create({ data: { tenantId, eventId, endpointId, nextAttemptAt: patch.nextAttemptAt ?? new Date(Date.now() - 1000) } })
  ).id;
}

const hookUrl = (name: string): string => `http://127.0.0.1:${port}/${name}`;

function runnerWith(options: { allowPrivateTargets?: boolean; concurrency?: number; reconcileIntervalMs?: number } = {}): DeliveryRunner {
  const service = new WebhookDeliveryService({
    prisma: db.prisma,
    secrets: box,
    http: new SafeHttpClient({ allowPrivateTargets: options.allowPrivateTargets ?? true }),
    logger,
  });
  const runner = new DeliveryRunner({
    service,
    connection: queueConnection(),
    prefix: redis.prefix,
    concurrency: options.concurrency ?? 5,
    reconcileIntervalMs: options.reconcileIntervalMs ?? 100,
    logger,
  });
  runners.push(runner);
  return runner;
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, what: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; last: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
const statusOf = (id: string) => db.prisma.webhookDelivery.findUniqueOrThrow({ where: { id } });
const hitsOn = (path: string): number => hits.filter((hit) => hit.path === path).length;

describe.skipIf(!run)("the delivery runner", { tags: ["integration"] }, () => {
  beforeAll(async () => {
    db = await createTestDatabase();
    redis = await createTestRedis();
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const path = (req.url ?? "").slice(1);
        hits.push({ path, body: Buffer.concat(chunks).toString("utf8") });
        void Promise.resolve(answer(path)).then((status) => res.writeHead(status).end());
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  }, 60_000);

  afterEach(async () => {
    await Promise.all(runners.splice(0).map((runner) => runner.stop()));
    for (const connection of connections) connection.disconnect();
    connections = [];
    hits = [];
    answer = () => 200;
    await redis.clear();
  });

  afterAll(async () => {
    server?.closeAllConnections();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    await redis?.close();
    await db?.drop();
  });

  describe("delivering what the indexer wrote", () => {
    it("picks up a delivery nobody queued, sends it once and marks it delivered", async () => {
      const id = await pendingDelivery(hookUrl("fresh"));
      await runnerWith().start();

      const row = await until(
        () => statusOf(id),
        (r) => r.status === "delivered",
        "the delivery to be delivered",
      );

      expect(row).toMatchObject({ attemptCount: 1, lastStatusCode: 200, nextAttemptAt: null });
      expect(hitsOn("fresh")).toBe(1);

      // A finished job does not stay in Redis: Postgres has the record.
      const inspect = new Queue(DELIVERY_QUEUE, { connection: queueConnection(), prefix: redis.prefix });
      const counts = await until(
        () => inspect.getJobCounts("active", "waiting", "delayed", "completed", "failed"),
        (c) => c.active === 0 && c.waiting === 0,
        "the queue to settle",
      );
      await inspect.close();
      expect(counts).toMatchObject({ delayed: 0, completed: 0, failed: 0 });
      expect(JSON.parse(hits[0]?.body ?? "{}")).toMatchObject({ type: "reconciliation.mismatch" });
    });

    it("picks up a delivery that arrives while it runs, on the next pass", async () => {
      const runner = runnerWith();
      await runner.start();
      const id = await pendingDelivery(hookUrl("late"));
      await until(
        () => statusOf(id),
        (r) => r.status === "delivered",
        "the late delivery",
      );
      expect(hitsOn("late")).toBe(1);
    });

    it("does not send twice when the same delivery is queued again and again", async () => {
      const id = await pendingDelivery(hookUrl("once"));
      answer = async () => {
        await new Promise((resolve) => setTimeout(resolve, 200));
        return 200;
      };
      const runner = runnerWith({ reconcileIntervalMs: 20 });
      await runner.start();
      await Promise.all([runner.reconcile(), runner.reconcile(), runner.reconcile()]);
      await until(
        () => statusOf(id),
        (r) => r.status === "delivered",
        "delivery",
      );
      await new Promise((resolve) => setTimeout(resolve, 300));

      expect(hitsOn("once")).toBe(1);
      expect(await db.prisma.webhookAttempt.count({ where: { deliveryId: id } })).toBe(1);
    });

    it("delivers many at once, within its concurrency", async () => {
      const ids = await Promise.all(Array.from({ length: 24 }, (_unused, n) => pendingDelivery(hookUrl(`many${n}`))));
      let inFlight = 0;
      let peak = 0;
      answer = async () => {
        peak = Math.max(peak, ++inFlight);
        await new Promise((resolve) => setTimeout(resolve, 40));
        inFlight--;
        return 200;
      };
      await runnerWith({ concurrency: 4 }).start();
      await until(
        () => db.prisma.webhookDelivery.count({ where: { id: { in: ids }, status: "delivered" } }),
        (n) => n === 24,
        "24 deliveries",
      );
      expect(peak).toBeGreaterThan(1);
      expect(peak).toBeLessThanOrEqual(4);
      expect(hits).toHaveLength(24);
    });
  });

  describe("a failure", () => {
    it("queues the retry in Redis for the scheduled time", async () => {
      const id = await pendingDelivery(hookUrl("down"));
      answer = () => 503;
      await runnerWith().start();
      await until(
        () => statusOf(id),
        (r) => r.attemptCount === 1 && r.status === "pending" && r.lastStatusCode === 503,
        "the first attempt",
      );

      const inspect = new Queue(DELIVERY_QUEUE, { connection: queueConnection(), prefix: redis.prefix });
      const delayed = await until(
        () => inspect.getDelayed(),
        (jobs) => jobs.length === 1,
        "the delayed retry job",
      );
      await inspect.close();

      expect(delayed[0]?.id).toBe(`${id}_1`);
      expect(delayed[0]?.data).toEqual({ deliveryId: id });
      // ADR-0012: 10 s plus or minus 20%.
      expect(delayed[0]?.opts.delay).toBeGreaterThanOrEqual(7_900);
      expect(delayed[0]?.opts.delay).toBeLessThanOrEqual(12_000);
      const row = await statusOf(id);
      expect((row.nextAttemptAt as Date).getTime() - Date.now()).toBeGreaterThan(7_000);
    });

    it("does not retry before the time: the reconciler leaves a delivery that is not due", async () => {
      const id = await pendingDelivery(hookUrl("wait"));
      answer = () => 500;
      const runner = runnerWith({ reconcileIntervalMs: 20 });
      await runner.start();
      await until(
        () => statusOf(id),
        (r) => r.attemptCount === 1,
        "the first attempt",
      );
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(hitsOn("wait")).toBe(1);
      expect((await statusOf(id)).attemptCount).toBe(1);
    });
  });

  describe("Redis lost (W-05 acceptance)", () => {
    it("delivers what is pending after every key in Redis is gone and a worker starts again", async () => {
      const id = await pendingDelivery(hookUrl("lost"));
      answer = () => 502;
      const first = runnerWith();
      await first.start();
      await until(
        () => statusOf(id),
        (r) => r.attemptCount === 1,
        "the first attempt",
      );
      // The retry job is in Redis, delayed. Then Redis dies and comes back empty.
      await first.stop();
      await redis.clear();
      const inspect = new Queue(DELIVERY_QUEUE, { connection: queueConnection(), prefix: redis.prefix });
      expect(await inspect.getDelayedCount()).toBe(0);
      await inspect.close();
      // Time passes until the retry was due; the endpoint has recovered.
      await db.prisma.webhookDelivery.update({ where: { id }, data: { nextAttemptAt: new Date(Date.now() - 1) } });
      answer = () => 200;

      await runnerWith().start();

      const row = await until(
        () => statusOf(id),
        (r) => r.status === "delivered",
        "delivery after the restart",
      );
      expect(row.attemptCount).toBe(2);
      expect(hitsOn("lost")).toBe(2);
    });

    it("delivers on the first pass of a worker that starts with an empty Redis and a backlog", async () => {
      const ids = await Promise.all(
        Array.from({ length: 12 }, (_unused, n) => pendingDelivery(hookUrl(`backlog${n}`), { nextAttemptAt: new Date(Date.now() - 60_000 * (n + 1)) })),
      );
      const runner = runnerWith({ reconcileIntervalMs: 60_000 });
      await runner.start();
      await until(
        () => db.prisma.webhookDelivery.count({ where: { id: { in: ids }, status: "delivered" } }),
        (n) => n === 12,
        "the backlog",
      );
    });
  });

  describe("private and loopback targets (W-05 acceptance)", () => {
    it("never reaches a loopback server, and keeps trying on the schedule", async () => {
      const id = await pendingDelivery(`https://127.0.0.1:${port}/blocked`);
      const plain = await pendingDelivery(`http://127.0.0.1:${port}/blocked-http`);
      await runnerWith({ allowPrivateTargets: false }).start();
      await until(
        () => db.prisma.webhookDelivery.findMany({ where: { id: { in: [id, plain] } }, orderBy: { id: "asc" } }),
        // `attemptCount` is 1 from the claim on; `lastError` is set when the attempt's result is written.
        (rows) => rows.every((r) => r.attemptCount === 1 && r.lastError !== null),
        "both attempts",
      );

      expect(hits).toHaveLength(0);
      expect(await statusOf(id)).toMatchObject({
        status: "pending",
        lastStatusCode: null,
        lastError: "the endpoint's address is not allowed (private, loopback or link-local)",
      });
      expect(await statusOf(plain)).toMatchObject({ status: "pending", lastError: "the endpoint URL must use https" });
      expect(await db.prisma.webhookAttempt.findMany({ where: { deliveryId: id } })).toEqual([expect.objectContaining({ statusCode: null, attemptNumber: 1 })]);
    });

    it("refuses localhost and the cloud metadata address by name or number", async () => {
      const ids = await Promise.all(
        ["https://localhost/x", "https://169.254.169.254/latest/meta-data/", "https://[::1]/x", "https://10.0.0.8/x"].map((url) => pendingDelivery(url)),
      );
      await runnerWith({ allowPrivateTargets: false }).start();
      const rows = await until(
        () => db.prisma.webhookDelivery.findMany({ where: { id: { in: ids } } }),
        (r) => r.every((x) => x.attemptCount === 1 && x.lastError !== null),
        "the refusals",
      );
      for (const row of rows) expect(row.lastError).toBe("the endpoint's address is not allowed (private, loopback or link-local)");
    });
  });

  describe("reading the outbox page by page", () => {
    const row = (n: number) => ({
      id: `0194b0e0-0000-7000-8000-${String(n).padStart(12, "0")}`,
      attemptCount: 0,
      nextAttemptAt: new Date(1_700_000_000_000 + n),
    });
    function stubbed(listDue: (limit: number, after?: { nextAttemptAt: Date; id: string }) => unknown[]) {
      const calls: { limit: number; after?: { nextAttemptAt: Date; id: string } }[] = [];
      const service = {
        listDue: (limit: number, after?: { nextAttemptAt: Date; id: string }) => {
          calls.push(after === undefined ? { limit } : { limit, after });
          return Promise.resolve(listDue(limit, after));
        },
        attempt: () => Promise.resolve({ status: "skipped" as const }),
      } as unknown as WebhookDeliveryService;
      const runner = new DeliveryRunner({
        service,
        connection: queueConnection(),
        prefix: redis.prefix,
        concurrency: 1,
        reconcileIntervalMs: 60_000,
        reconcilePage: 5,
        logger,
      });
      runners.push(runner);
      return { runner, calls };
    }

    it("asks for the next page after the last row of the one before, and stops at a short page", async () => {
      const rows = Array.from({ length: 12 }, (_unused, n) => row(n));
      const { runner, calls } = stubbed((_limit, after) => {
        const start = after === undefined ? 0 : rows.findIndex((r) => r.id === after.id) + 1;
        return rows.slice(start, start + 5);
      });
      await runner.start();
      calls.length = 0;

      expect(await runner.reconcile()).toBe(12);

      expect(calls).toEqual([
        { limit: 5 },
        { limit: 5, after: { nextAttemptAt: row(4).nextAttemptAt, id: row(4).id } },
        { limit: 5, after: { nextAttemptAt: row(9).nextAttemptAt, id: row(9).id } },
      ]);
    });

    it("stops after a fixed number of pages, so one pass cannot run forever", async () => {
      let next = 0;
      const { runner, calls } = stubbed(() => Array.from({ length: 5 }, () => row(next++)));
      await runner.start();
      calls.length = 0;

      expect(await runner.reconcile()).toBe(5 * RECONCILE_MAX_PAGES);
      expect(calls).toHaveLength(RECONCILE_MAX_PAGES);
    });

    it("reads 500 rows a page and at most 20 pages a pass", () => {
      expect([RECONCILE_PAGE, RECONCILE_MAX_PAGES]).toEqual([500, 20]);
    });

    it("queues nothing for an empty outbox", async () => {
      const { runner, calls } = stubbed(() => []);
      await runner.start();
      calls.length = 0;
      expect(await runner.reconcile()).toBe(0);
      expect(calls).toHaveLength(1);
    });
  });

  describe("shutdown and trouble", () => {
    function counting(listDue: () => Promise<never[]>) {
      let calls = 0;
      const service = {
        listDue: () => {
          calls++;
          return listDue();
        },
        attempt: () => Promise.resolve({ status: "skipped" as const }),
      } as unknown as WebhookDeliveryService;
      return { service, calls: () => calls };
    }

    it("reconciles on a timer, and no longer once stopped", async () => {
      const { service, calls } = counting(() => Promise.resolve([]));
      const runner = new DeliveryRunner({ service, connection: queueConnection(), prefix: redis.prefix, concurrency: 1, reconcileIntervalMs: 30, logger });
      await runner.start();
      await until(
        () => Promise.resolve(calls()),
        (n) => n >= 4,
        "several passes",
      );

      await runner.stop();
      const atStop = calls();
      await new Promise((resolve) => setTimeout(resolve, 200));

      expect(calls()).toBe(atStop);
    });

    it("cuts off an attempt that does not finish within the grace period, instead of waiting for it", async () => {
      let started = false;
      const service = {
        listDue: () => Promise.resolve(started ? [] : [{ id: "0194b0e0-0000-7000-8000-00000000abcd", attemptCount: 0, nextAttemptAt: new Date(0) }]),
        attempt: () => {
          started = true;
          return new Promise<never>(() => undefined);
        },
      } as unknown as WebhookDeliveryService;
      const runner = new DeliveryRunner({
        service,
        connection: queueConnection(),
        prefix: redis.prefix,
        concurrency: 1,
        reconcileIntervalMs: 60_000,
        stopGraceMs: 150,
        logger,
      });
      await runner.start();
      await until(
        () => Promise.resolve(started),
        (yes) => yes,
        "the attempt to start",
      );

      const began = Date.now();
      await runner.stop();

      expect(Date.now() - began).toBeLessThan(3000);
    });

    it("does not wait for ever for a pass that is stuck, such as one waiting on a Redis that is gone", async () => {
      let pass = 0;
      const { service } = counting(() => (++pass === 1 ? Promise.resolve([]) : new Promise<never[]>(() => undefined)));
      const runner = new DeliveryRunner({
        service,
        connection: queueConnection(),
        prefix: redis.prefix,
        concurrency: 1,
        reconcileIntervalMs: 20,
        stopGraceMs: 150,
        logger,
      });
      await runner.start();
      await until(
        () => Promise.resolve(pass),
        (n) => n >= 2,
        "the stuck pass",
      );

      const started = Date.now();
      await runner.stop();

      expect(Date.now() - started).toBeLessThan(3000);
    });

    it("lets an attempt in flight finish and record itself before stop returns", async () => {
      const id = await pendingDelivery(hookUrl("slow"));
      answer = async () => {
        await new Promise((resolve) => setTimeout(resolve, 400));
        return 200;
      };
      const runner = runnerWith();
      await runner.start();
      await until(
        () => Promise.resolve(hitsOn("slow")),
        (n) => n === 1,
        "the request to arrive",
      );

      await runner.stop();

      expect(await statusOf(id)).toMatchObject({ status: "delivered", attemptCount: 1 });
    });

    it("reports a database error and keeps going", async () => {
      const warnings: string[] = [];
      const broken = {
        listDue: () => Promise.reject(new Error("connection refused")),
        attempt: () => Promise.resolve({ status: "skipped" as const }),
      } as unknown as WebhookDeliveryService;
      const runner = new DeliveryRunner({
        service: broken,
        connection: queueConnection(),
        prefix: redis.prefix,
        concurrency: 1,
        reconcileIntervalMs: 60_000,
        logger: { ...logger, warn: (_fields, message) => void warnings.push(message) },
      });
      runners.push(runner);
      await runner.start();
      expect(await runner.reconcile()).toBe(0);
      expect(warnings.some((message) => message.includes("reconcile failed"))).toBe(true);
    });
  });
});
