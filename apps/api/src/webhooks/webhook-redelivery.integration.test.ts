import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SecretBox } from "../common/secret-box.js";
import { createTestDatabase, shouldRunDatabaseTests, type TestDatabase } from "../database/test-database.js";
import type { RateLimitHit, RateLimitStore } from "../rate-limit/rate-limit.store.js";
import { createTestApp, type TestApp } from "../testing/test-app.js";
import { WebhookDeliveryService } from "./delivery/delivery.service.js";
import type { WebhookHttp, WebhookRequest, WebhookResponse } from "./delivery/safe-http.js";
import { webhookSecretContext } from "./webhook-endpoints.service.js";

/**
 * POST /v1/webhook-deliveries/:id/redeliver against a real Postgres (W-07): a failed or delivered delivery is queued
 * again under the same event id, pending/disabled/foreign deliveries are refused, the route is rate limited and
 * idempotent, and the worker sends the stored bytes under the same id on the next attempt.
 */

const ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
const box = new SecretBox([ENCRYPTION_KEY]);
const SECRET = `whsec_${randomBytes(32).toString("base64url")}`;
const T0 = new Date("2026-12-20T10:00:00.000Z");

class MemoryRateLimitStore implements RateLimitStore {
  readonly counts = new Map<string, number>();
  hit(bucket: string, windowMs: number): Promise<RateLimitHit> {
    const count = (this.counts.get(bucket) ?? 0) + 1;
    this.counts.set(bucket, count);
    return Promise.resolve({ count, resetMs: windowMs });
  }
}

class FakeHttp implements WebhookHttp {
  readonly requests: WebhookRequest[] = [];
  status = 200;
  post(request: WebhookRequest): Promise<WebhookResponse> {
    this.requests.push(request);
    return Promise.resolve({ kind: "response", status: this.status, durationMs: 5 });
  }
}

const rateLimits = new MemoryRateLimitStore();
let db: TestDatabase;
let api: TestApp;
let counter = 0;

beforeAll(async () => {
  if (!shouldRunDatabaseTests) return;
  db = await createTestDatabase();
  api = await createTestApp(db.url, db.prisma, { rateLimitStore: rateLimits });
}, 60_000);

beforeEach(() => {
  rateLimits.counts.clear();
});

afterAll(async () => {
  if (api) await api.close();
  if (db) await db.drop();
});

interface TenantFixture {
  tenantId: string;
  keyId: string;
  key: string;
  readOnlyKey: string;
}

async function tenant(name: string): Promise<TenantFixture> {
  const seeded = await api.tenantKey(`${name}-${++counter}`);
  const readOnly = await api.tenantKey(`${name}-read-${++counter}`, ["read"]);
  return { tenantId: seeded.tenantId, keyId: seeded.keyId, key: seeded.key, readOnlyKey: readOnly.key };
}

interface EndpointSpec {
  status?: "active" | "disabled";
}

async function endpoint(tenantId: string, spec: EndpointSpec = {}): Promise<string> {
  const sealed = box.seal(SECRET, webhookSecretContext(tenantId));
  const status = spec.status ?? "active";
  const row = await db.prisma.webhookEndpoint.create({
    data: {
      tenantId,
      url: `https://hooks.example.test/${++counter}`,
      events: ["reconciliation.mismatch"],
      status,
      disabledAt: status === "disabled" ? T0 : null,
      secretCiphertext: new Uint8Array(sealed.ciphertext),
      secretKeyId: sealed.keyId,
    },
  });
  return row.id;
}

interface DeliverySpec {
  status?: "pending" | "delivered" | "failed";
  attemptCount?: number;
}

interface DeliveryFixture {
  id: string;
  eventId: string;
  endpointId: string;
  envelope: Record<string, unknown>;
}

async function delivery(tenantId: string, endpointId: string, spec: DeliverySpec = {}): Promise<DeliveryFixture> {
  const n = ++counter;
  const eventId = `evt_${n.toString(16).padStart(32, "0")}`;
  const envelope = {
    id: eventId,
    type: "reconciliation.mismatch",
    api_version: "v1",
    created_at: T0.toISOString(),
    data: { vaultId: "0192f1c0-0000-7000-8000-000000000001", note: `payload-marker-${n}` },
  };
  await db.prisma.webhookEvent.create({
    data: { id: eventId, tenantId, type: "reconciliation.mismatch", dedupeKey: `k:${eventId}`, payload: envelope },
  });
  const status = spec.status ?? "failed";
  const row = await db.prisma.webhookDelivery.create({
    data: {
      tenantId,
      eventId,
      endpointId,
      status,
      attemptCount: spec.attemptCount ?? (status === "pending" ? 0 : 9),
      nextAttemptAt: status === "pending" ? T0 : null,
      deliveredAt: status === "delivered" ? T0 : null,
      lastStatusCode: status === "delivered" ? 200 : 500,
      lastError: status === "delivered" ? null : "HTTP 500",
    },
  });
  return { id: row.id, eventId, endpointId, envelope };
}

const redeliver = (id: string, key: string, headers: Record<string, string> = {}): Promise<Response> =>
  api.call(`/v1/webhook-deliveries/${id}/redeliver`, { method: "POST", key, headers });

interface DeliveryBody {
  id: string;
  eventId: string;
  endpointId: string;
  status: string;
  attemptCount: number;
  lastStatusCode: number | null;
  lastError: string | null;
  nextAttemptAt: string | null;
  deliveredAt: string | null;
  createdAt: string;
  attempts: Record<string, unknown>[];
}

describe.skipIf(!shouldRunDatabaseTests)("POST /v1/webhook-deliveries/:id/redeliver", { tags: ["integration"] }, () => {
  it("queues a failed delivery again and the worker sends the same event id and stored bytes", async () => {
    const t = await tenant("failed");
    const route = await endpoint(t.tenantId);
    const item = await delivery(t.tenantId, route, { status: "failed", attemptCount: 9 });
    await db.prisma.webhookAttempt.create({
      data: {
        tenantId: t.tenantId,
        deliveryId: item.id,
        attemptNumber: 9,
        attemptedAt: T0,
        statusCode: 500,
        durationMs: 12,
        error: "HTTP 500",
      },
    });

    const res = await redeliver(item.id, t.key);
    expect(res.status).toBe(202);
    const body = (await res.json()) as DeliveryBody;
    expect(body).toMatchObject({
      id: item.id,
      eventId: item.eventId,
      endpointId: route,
      status: "pending",
      attemptCount: 9,
      deliveredAt: null,
      lastStatusCode: 500,
      lastError: "HTTP 500",
    });
    expect(body.nextAttemptAt).not.toBeNull();
    expect(body.attempts).toHaveLength(1);

    const http = new FakeHttp();
    const worker = new WebhookDeliveryService({
      prisma: db.prisma,
      secrets: box,
      http,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
      clock: () => new Date(new Date(body.nextAttemptAt as string).getTime() + 1),
      random: () => 0.5,
    });
    const report = await worker.attempt(item.id);
    expect(report).toEqual({ status: "delivered", attemptNumber: 10 });
    expect(http.requests).toHaveLength(1);
    const sent = http.requests[0] as WebhookRequest;
    expect(sent.headers["MuxPay-Event-Id"]).toBe(item.eventId);
    expect(sent.headers["MuxPay-Delivery-Attempt"]).toBe("10");
    expect(JSON.parse(sent.body)).toEqual(item.envelope);
    // Compact JSON as stored in the outbox: the receiver signs and checks these exact bytes, not the key order it was written in.
    expect(sent.body).toBe(JSON.stringify(JSON.parse(sent.body)));

    const audit = await db.prisma.auditLog.findFirst({
      where: { tenantId: t.tenantId, resourceType: "webhook_delivery", resourceId: item.id },
    });
    expect(audit).toMatchObject({
      actorKeyId: t.keyId,
      ip: expect.stringMatching(/^(::ffff:)?127\.0\.0\.1$/) as string,
      action: "webhook_delivery.redelivered",
      details: { eventId: item.eventId, endpointId: route, attemptCount: 9 },
    });
    expect(JSON.stringify(audit)).not.toContain("whsec_");
    expect(JSON.stringify(audit)).not.toContain(SECRET);
  });

  it("lists the attempt log oldest first and makes the next attempt due now, not later", async () => {
    const t = await tenant("order");
    const route = await endpoint(t.tenantId);
    const item = await delivery(t.tenantId, route, { status: "failed", attemptCount: 2 });
    for (const attemptNumber of [1, 2]) {
      await db.prisma.webhookAttempt.create({
        data: { tenantId: t.tenantId, deliveryId: item.id, attemptNumber, attemptedAt: T0, statusCode: 500, durationMs: 5, error: "HTTP 500" },
      });
    }

    const before = Date.now();
    const res = await redeliver(item.id, t.key);
    const after = Date.now();
    expect(res.status).toBe(202);
    const body = (await res.json()) as DeliveryBody;
    expect(body.attempts.map((attempt) => attempt["attemptNumber"])).toEqual([1, 2]);
    const due = new Date(body.nextAttemptAt as string).getTime();
    expect(due).toBeGreaterThanOrEqual(before - 1000);
    expect(due).toBeLessThanOrEqual(after + 1000);
  });

  it("queues one attempt when the delivery changes between the read and the update, and answers 409 to the loser", async () => {
    const t = await tenant("race");
    const route = await endpoint(t.tenantId);
    const item = await delivery(t.tenantId, route, { status: "failed", attemptCount: 3 });

    // Another request holds the row: it will make the delivery pending (as its own redelivery would) and commit.
    const other = await db.pool.connect();
    try {
      await other.query("BEGIN");
      await other.query("SELECT id FROM webhook_deliveries WHERE id = $1 FOR UPDATE", [item.id]);
      const pending = redeliver(item.id, t.key);
      let settled = false;
      void pending.then(() => (settled = true));
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(settled).toBe(false); // it read "failed" and is now waiting on the row
      await other.query("UPDATE webhook_deliveries SET status = 'pending', next_attempt_at = now() WHERE id = $1", [item.id]);
      await other.query("COMMIT");

      const res = await pending;
      expect(res.status).toBe(409);
      expect(((await res.json()) as { code: string }).code).toBe("conflict");
    } finally {
      await other.query("ROLLBACK").catch(() => undefined);
      other.release();
    }
    // The loser queued nothing and wrote no audit row.
    expect(await db.prisma.auditLog.count({ where: { resourceId: item.id, action: "webhook_delivery.redelivered" } })).toBe(0);
  });

  it("also replays a delivered event, keeping the same event id", async () => {
    const t = await tenant("delivered");
    const route = await endpoint(t.tenantId);
    const item = await delivery(t.tenantId, route, { status: "delivered", attemptCount: 1 });

    const res = await redeliver(item.id, t.key);
    expect(res.status).toBe(202);
    const body = (await res.json()) as DeliveryBody;
    expect(body).toMatchObject({ id: item.id, eventId: item.eventId, status: "pending", attemptCount: 1, deliveredAt: null });

    const row = await db.prisma.webhookDelivery.findUniqueOrThrow({ where: { id: item.id } });
    expect(row.eventId).toBe(item.eventId);
    expect(row.status).toBe("pending");
    expect(row.nextAttemptAt).not.toBeNull();
  });

  it("refuses a delivery that is already pending and queues nothing twice", async () => {
    const t = await tenant("pending");
    const route = await endpoint(t.tenantId);
    const item = await delivery(t.tenantId, route, { status: "pending", attemptCount: 0 });
    const before = await db.prisma.auditLog.count();

    const res = await redeliver(item.id, t.key);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe("conflict");
    const row = await db.prisma.webhookDelivery.findUniqueOrThrow({ where: { id: item.id } });
    expect(row.status).toBe("pending");
    expect(row.attemptCount).toBe(0);
    expect(await db.prisma.auditLog.count()).toBe(before);
  });

  it("refuses redelivery to a disabled endpoint", async () => {
    const t = await tenant("disabled");
    const route = await endpoint(t.tenantId, { status: "disabled" });
    const item = await delivery(t.tenantId, route, { status: "failed" });

    const res = await redeliver(item.id, t.key);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe("conflict");
    expect((await db.prisma.webhookDelivery.findUniqueOrThrow({ where: { id: item.id } })).status).toBe("failed");
  });

  it("answers 404 for an unknown, malformed or another tenant's delivery and leaves it untouched", async () => {
    const [a, b] = [await tenant("iso-a"), await tenant("iso-b")];
    const routeB = await endpoint(b.tenantId);
    const theirs = await delivery(b.tenantId, routeB, { status: "failed" });

    for (const id of [theirs.id, "00000000-0000-7000-8000-000000000000", "not-a-uuid"]) {
      const res = await redeliver(id, a.key);
      expect(res.status, id).toBe(404);
      expect(((await res.json()) as { code: string }).code).toBe("not_found");
    }
    const row = await db.prisma.webhookDelivery.findUniqueOrThrow({ where: { id: theirs.id } });
    expect(row.status).toBe("failed");
    expect(await db.prisma.auditLog.count({ where: { resourceId: theirs.id } })).toBe(0);
  });

  it("requires a write key and refuses a read-only key without changing the delivery", async () => {
    const t = await tenant("scopes");
    const route = await endpoint(t.tenantId);
    const item = await delivery(t.tenantId, route, { status: "failed" });

    expect((await api.call(`/v1/webhook-deliveries/${item.id}/redeliver`, { method: "POST" })).status).toBe(401);
    const res = await redeliver(item.id, t.readOnlyKey);
    expect(res.status).toBe(403);
    expect((await db.prisma.webhookDelivery.findUniqueOrThrow({ where: { id: item.id } })).status).toBe("failed");
  });

  it("allows 10 redelivery calls per key per minute and answers the 11th with 429", async () => {
    const t = await tenant("rate");
    const missing = "00000000-0000-7000-8000-000000000001";
    const statuses: number[] = [];
    for (let i = 0; i < 10; i++) statuses.push((await redeliver(missing, t.key)).status);
    expect(statuses).toEqual(Array<number>(10).fill(404));

    const res = await redeliver(missing, t.key);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    expect(((await res.json()) as { code: string }).code).toBe("rate_limited");
  });

  it("replays an Idempotency-Key without queueing a second attempt", async () => {
    const t = await tenant("idempotency");
    const route = await endpoint(t.tenantId);
    const item = await delivery(t.tenantId, route, { status: "failed" });
    const headers = { "idempotency-key": "redeliver-once" };

    const first = await redeliver(item.id, t.key, headers);
    expect(first.status).toBe(202);
    const firstBody = (await first.json()) as DeliveryBody;
    const second = await redeliver(item.id, t.key, headers);
    expect(second.status).toBe(202);
    expect(second.headers.get("idempotent-replayed")).toBe("true");
    expect(await second.json()).toEqual(firstBody);
    expect(await db.prisma.auditLog.count({ where: { resourceId: item.id, action: "webhook_delivery.redelivered" } })).toBe(1);
  });

  it("ignores a smuggled tenantId in the body", async () => {
    const [a, b] = [await tenant("body-a"), await tenant("body-b")];
    const routeA = await endpoint(a.tenantId);
    const item = await delivery(a.tenantId, routeA, { status: "failed" });
    // No body is expected; a body with another tenant id must not reach the update.
    const res = await api.call(`/v1/webhook-deliveries/${item.id}/redeliver`, {
      method: "POST",
      key: a.key,
      body: { tenantId: b.tenantId },
    });
    expect(res.status).toBe(202);
    const row = await db.prisma.webhookDelivery.findUniqueOrThrow({ where: { id: item.id } });
    expect(row.tenantId).toBe(a.tenantId);
  });
});
