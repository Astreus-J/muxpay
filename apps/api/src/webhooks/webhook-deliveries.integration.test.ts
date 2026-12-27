import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, shouldRunDatabaseTests, type TestDatabase } from "../database/test-database.js";
import type { Prisma } from "../generated/prisma/client.js";
import { createTestApp, type RequestOptions, type TestApp } from "../testing/test-app.js";

/**
 * GET /v1/webhook-deliveries against a real Postgres (W-06): the tenant sees its own deliveries with their
 * attempts, filters combine and survive pages, foreign deliveries are invisible, and event payloads and response
 * bodies never appear in the log.
 */

let db: TestDatabase;
let api: TestApp;
const KEY_ID = `k_${"0".repeat(16)}`;
let counter = 0;

beforeAll(async () => {
  if (!shouldRunDatabaseTests) return;
  db = await createTestDatabase();
  api = await createTestApp(db.url, db.prisma);
}, 60_000);

afterAll(async () => {
  if (api) await api.close();
  if (db) await db.drop();
});

interface TestTenant {
  tenantId: string;
  key: string;
}

async function tenant(name: string): Promise<TestTenant> {
  const seeded = await api.tenantKey(`${name}-${++counter}`);
  return { tenantId: seeded.tenantId, key: seeded.key };
}

async function endpoint(tenantId: string, patch: { secretMarker?: string } = {}): Promise<string> {
  const secret = patch.secretMarker === undefined ? new Uint8Array(32) : new TextEncoder().encode(patch.secretMarker.padEnd(32, "!"));
  return (
    await db.prisma.webhookEndpoint.create({
      data: {
        tenantId,
        url: `https://hooks.example.test/${++counter}`,
        events: ["reconciliation.mismatch"],
        secretCiphertext: secret,
        secretKeyId: KEY_ID,
      },
    })
  ).id;
}

interface DeliverySpec {
  status?: "pending" | "delivered" | "failed";
  attemptCount?: number;
  createdAt?: Date;
  nextAttemptAt?: Date;
  deliveredAt?: Date;
  lastStatusCode?: number | null;
  lastError?: string | null;
  payloadMarker?: string;
}

interface DeliveryFixture {
  id: string;
  eventId: string;
}

async function delivery(tenantId: string, endpointId: string, spec: DeliverySpec = {}): Promise<DeliveryFixture> {
  const n = ++counter;
  const eventId = `evt_${n.toString(16).padStart(32, "0")}`;
  const status = spec.status ?? "pending";
  const createdAt = spec.createdAt ?? new Date("2026-12-19T10:00:00.000Z");
  const payload = {
    id: eventId,
    type: "reconciliation.mismatch",
    api_version: "v1",
    created_at: createdAt.toISOString(),
    data: { note: spec.payloadMarker ?? `event-body-${n}` },
  };
  await db.prisma.webhookEvent.create({ data: { id: eventId, tenantId, type: "reconciliation.mismatch", dedupeKey: `k:${eventId}`, payload } });
  const data: Prisma.WebhookDeliveryUncheckedCreateInput = {
    tenantId,
    eventId,
    endpointId,
    status,
    attemptCount: spec.attemptCount ?? (status === "pending" ? 0 : 1),
    createdAt,
    nextAttemptAt: status === "pending" ? (spec.nextAttemptAt ?? createdAt) : null,
    deliveredAt: status === "delivered" ? (spec.deliveredAt ?? createdAt) : null,
    lastStatusCode: spec.lastStatusCode ?? null,
    lastError: spec.lastError ?? null,
  };
  const row = await db.prisma.webhookDelivery.create({ data });
  return { id: row.id, eventId };
}

interface AttemptSpec {
  attemptNumber: number;
  attemptedAt: Date;
  statusCode: number | null;
  durationMs: number;
  error: string | null;
}

const attempt = (tenantId: string, deliveryId: string, spec: AttemptSpec) => db.prisma.webhookAttempt.create({ data: { tenantId, deliveryId, ...spec } });

interface PageBody {
  data: Record<string, unknown>[];
  nextCursor: string | null;
}

const get = async (query: string, key: string, options: Omit<RequestOptions, "method" | "key"> = {}): Promise<Response> =>
  api.call(`/v1/webhook-deliveries${query}`, { method: "GET", key, ...options });

const list = async (query: string, key: string): Promise<{ status: number; body: PageBody; text: string }> => {
  const res = await get(query, key);
  const text = await res.text();
  return { status: res.status, body: JSON.parse(text) as PageBody, text };
};

describe.skipIf(!shouldRunDatabaseTests)("GET /v1/webhook-deliveries", { tags: ["integration"] }, () => {
  it("lists the tenant's deliveries oldest first, with each attempt's status, duration and error", async () => {
    const t = await tenant("list");
    const route = await endpoint(t.tenantId);
    const first = await delivery(t.tenantId, route, {
      status: "delivered",
      attemptCount: 2,
      createdAt: new Date("2026-12-19T10:00:00.000Z"),
      deliveredAt: new Date("2026-12-19T10:01:00.000Z"),
      lastStatusCode: 200,
      lastError: null,
      payloadMarker: "event-payload-should-stay-hidden",
    });
    // Written out of order: the log still lists attempts by attempt number.
    await attempt(t.tenantId, first.id, {
      attemptNumber: 2,
      attemptedAt: new Date("2026-12-19T10:01:00.000Z"),
      statusCode: 200,
      durationMs: 45,
      error: null,
    });
    await attempt(t.tenantId, first.id, {
      attemptNumber: 1,
      attemptedAt: new Date("2026-12-19T10:00:00.000Z"),
      statusCode: 503,
      durationMs: 120,
      error: "HTTP 503",
    });
    const second = await delivery(t.tenantId, route, {
      status: "pending",
      attemptCount: 0,
      createdAt: new Date("2026-12-19T10:02:00.000Z"),
      nextAttemptAt: new Date("2026-12-19T10:03:00.000Z"),
    });
    const third = await delivery(t.tenantId, route, {
      status: "failed",
      attemptCount: 1,
      createdAt: new Date("2026-12-19T10:04:00.000Z"),
      lastStatusCode: null,
      lastError: "the endpoint's address is not allowed (private, loopback or link-local)",
    });
    await attempt(t.tenantId, third.id, {
      attemptNumber: 1,
      attemptedAt: new Date("2026-12-19T10:04:00.000Z"),
      statusCode: null,
      durationMs: 0,
      error: "the endpoint's address is not allowed (private, loopback or link-local)",
    });

    const { status, body, text } = await list("", t.key);
    expect(status).toBe(200);
    expect(body).toEqual({
      data: [
        {
          id: first.id,
          eventId: first.eventId,
          endpointId: route,
          status: "delivered",
          attemptCount: 2,
          lastStatusCode: 200,
          lastError: null,
          nextAttemptAt: null,
          deliveredAt: "2026-12-19T10:01:00.000Z",
          createdAt: "2026-12-19T10:00:00.000Z",
          attempts: [
            {
              attemptNumber: 1,
              attemptedAt: "2026-12-19T10:00:00.000Z",
              statusCode: 503,
              durationMs: 120,
              error: "HTTP 503",
            },
            {
              attemptNumber: 2,
              attemptedAt: "2026-12-19T10:01:00.000Z",
              statusCode: 200,
              durationMs: 45,
              error: null,
            },
          ],
        },
        {
          id: second.id,
          eventId: second.eventId,
          endpointId: route,
          status: "pending",
          attemptCount: 0,
          lastStatusCode: null,
          lastError: null,
          nextAttemptAt: "2026-12-19T10:03:00.000Z",
          deliveredAt: null,
          createdAt: "2026-12-19T10:02:00.000Z",
          attempts: [],
        },
        {
          id: third.id,
          eventId: third.eventId,
          endpointId: route,
          status: "failed",
          attemptCount: 1,
          lastStatusCode: null,
          lastError: "the endpoint's address is not allowed (private, loopback or link-local)",
          nextAttemptAt: null,
          deliveredAt: null,
          createdAt: "2026-12-19T10:04:00.000Z",
          attempts: [
            {
              attemptNumber: 1,
              attemptedAt: "2026-12-19T10:04:00.000Z",
              statusCode: null,
              durationMs: 0,
              error: "the endpoint's address is not allowed (private, loopback or link-local)",
            },
          ],
        },
      ],
      nextCursor: null,
    });
    expect(text).not.toContain("event-payload-should-stay-hidden");
    expect(text).not.toContain("note");
    for (const row of body.data) {
      expect(Object.keys(row).sort()).toEqual([
        "attemptCount",
        "attempts",
        "createdAt",
        "deliveredAt",
        "endpointId",
        "eventId",
        "id",
        "lastError",
        "lastStatusCode",
        "nextAttemptAt",
        "status",
      ]);
      for (const item of row["attempts"] as Record<string, unknown>[]) {
        expect(Object.keys(item).sort()).toEqual(["attemptNumber", "attemptedAt", "durationMs", "error", "statusCode"]);
      }
    }
  });

  it("filters by endpoint and status, alone and together, and keeps the filters across pages", async () => {
    const t = await tenant("filters");
    const [routeA, routeB] = [await endpoint(t.tenantId), await endpoint(t.tenantId)];
    const d1 = await delivery(t.tenantId, routeA, { status: "pending" });
    const d2 = await delivery(t.tenantId, routeB, { status: "delivered" });
    const d3 = await delivery(t.tenantId, routeA, { status: "delivered" });
    const d4 = await delivery(t.tenantId, routeA, { status: "failed", lastError: "HTTP 500" });
    const d5 = await delivery(t.tenantId, routeA, { status: "pending" });
    const d6 = await delivery(t.tenantId, routeB, { status: "failed", lastError: "HTTP 500" });

    const idsOf = async (query: string): Promise<unknown[]> => {
      const { status, body } = await list(query, t.key);
      expect(status, query).toBe(200);
      return body.data.map((row) => row["id"]);
    };
    expect(await idsOf("")).toEqual([d1.id, d2.id, d3.id, d4.id, d5.id, d6.id]);
    expect(await idsOf(`?endpointId=${routeA}`)).toEqual([d1.id, d3.id, d4.id, d5.id]);
    expect(await idsOf("?status=delivered")).toEqual([d2.id, d3.id]);
    expect(await idsOf(`?endpointId=${routeA}&status=pending`)).toEqual([d1.id, d5.id]);
    expect(await idsOf(`?endpointId=${routeB}&status=delivered`)).toEqual([d2.id]);
    expect(await idsOf("?endpointId=0192f1c0-7b1a-7000-8000-0000000000aa")).toEqual([]);

    // endpointId survives paging.
    const seenEndpoint: unknown[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const suffix: string = cursor === null ? "" : `&cursor=${cursor}`;
      const { body } = await list(`?endpointId=${routeA}&limit=2${suffix}`, t.key);
      expect(body.data.length).toBeLessThanOrEqual(2);
      seenEndpoint.push(...body.data.map((row) => row["id"]));
      cursor = body.nextCursor;
      pages++;
    } while (cursor !== null);
    expect(seenEndpoint).toEqual([d1.id, d3.id, d4.id, d5.id]);
    expect(pages).toBe(2);

    // status survives paging.
    const firstPage = await list("?status=delivered&limit=1", t.key);
    expect(firstPage.body.data.map((row) => row["id"])).toEqual([d2.id]);
    expect(firstPage.body.nextCursor).not.toBeNull();
    const secondPage = await list(`?status=delivered&limit=1&cursor=${firstPage.body.nextCursor ?? ""}`, t.key);
    expect(secondPage.body.data.map((row) => row["id"])).toEqual([d3.id]);
    expect(secondPage.body.nextCursor).toBeNull();
  });

  it("never shows another tenant's deliveries or attempts, with or without its ids in the filters", async () => {
    const [a, b] = [await tenant("iso-a"), await tenant("iso-b")];
    const [routeA, routeB] = [await endpoint(a.tenantId, { secretMarker: "secret-of-a" }), await endpoint(b.tenantId)];
    const mine = await delivery(a.tenantId, routeA, { status: "delivered", payloadMarker: "payload-body-of-a" });
    await attempt(a.tenantId, mine.id, {
      attemptNumber: 1,
      attemptedAt: new Date("2026-12-19T10:00:00.000Z"),
      statusCode: 200,
      durationMs: 30,
      error: null,
    });
    const theirs = await delivery(b.tenantId, routeB, { status: "failed", lastError: "HTTP 500", payloadMarker: "payload-body-of-b" });
    await attempt(b.tenantId, theirs.id, {
      attemptNumber: 1,
      attemptedAt: new Date("2026-12-19T10:00:00.000Z"),
      statusCode: 500,
      durationMs: 30,
      error: "HTTP 500",
    });

    const asA = await list("", a.key);
    expect(asA.body.data.map((row) => row["id"])).toEqual([mine.id]);
    expect((asA.body.data[0]?.["attempts"] as unknown[]).length).toBe(1);
    expect(asA.text).not.toContain("payload-body-of-a");
    expect(asA.text).not.toContain("secret-of-a");
    expect(asA.text).not.toContain("tenantId");

    const asB = await list("", b.key);
    expect(asB.body.data.map((row) => row["id"])).toEqual([theirs.id]);
    expect(asB.text).not.toContain(mine.id);
    expect(asB.text).not.toContain(mine.eventId);
    expect(asB.text).not.toContain("payload-body-of-a");
    expect(await list(`?endpointId=${routeB}`, a.key).then(({ body }) => body.data)).toEqual([]);
    expect(await list(`?endpointId=${routeA}`, b.key).then(({ body }) => body.data)).toEqual([]);
    expect(await list("?status=failed", a.key).then(({ body }) => body.data)).toEqual([]);
    expect(await list("?status=delivered", b.key).then(({ body }) => body.data)).toEqual([]);
  });

  it("requires a key with read scope and rejects malformed filters and cursors with 400", async () => {
    const t = await tenant("auth");
    expect((await api.call("/v1/webhook-deliveries")).status).toBe(401);
    const readOnly = await api.tenantKey(`read-only-${++counter}`, ["read"]);
    expect((await get("", readOnly.key)).status).toBe(200);
    const prefix = t.key.split("_")[1];
    if (prefix === undefined) throw new Error("seeded key has no prefix");
    const ownKey = await api.prisma.apiKey.findFirstOrThrow({ where: { prefix } });
    await api.prisma.apiKey.update({ where: { id: ownKey.id }, data: { scopes: ["write"] } });
    expect((await get("", t.key)).status).toBe(403);

    for (const query of [
      "?status=paid",
      "?endpointId=1",
      "?limit=0",
      "?limit=101",
      "?cursor=garbage",
      `?cursor=${Buffer.from("not-a-uuid", "utf8").toString("base64url")}`,
    ]) {
      const res = await get(query, readOnly.key);
      expect(res.status, query).toBe(400);
      const body = (await res.json()) as { code: string };
      expect(["validation_failed", "bad_request"], query).toContain(body.code);
    }
  });
});
