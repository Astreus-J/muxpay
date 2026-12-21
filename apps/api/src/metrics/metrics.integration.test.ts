import type { Logger } from "pino";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDatabase, failure, shouldRunDatabaseTests, type TestDatabase } from "../database/test-database.js";
import type { EventPage } from "../indexer/indexer-loop.js";
import type { NewEventsHandler } from "../indexer/new-events-handler.js";
import { PostgresPageSink, streamKeyOf } from "../indexer/postgres-page-sink.js";
import { eventIdAt } from "../testing/sac-events.js";
import { IndexerStatusReader, type IndexerStatusConfig } from "./indexer-status.reader.js";
import { MetricsServer } from "./metrics.server.js";

/**
 * Lag and outbox backlog against a real Postgres, written the way the indexer writes them (I-08): the lag is the node's tip
 * minus the cursor, and it changes as pages are applied. The server is exercised over a real socket on an ephemeral port.
 */

const CONFIG: IndexerStatusConfig = { STELLAR_NETWORK: "testnet", INDEXER_LAG_DEGRADED_LEDGERS: 20, INDEXER_STALE_AFTER_SECONDS: 120 };
const silent = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
const noEvents: NewEventsHandler = { handle: () => Promise.resolve() };

let db: TestDatabase;
let reader: IndexerStatusReader;
const sinks: PostgresPageSink[] = [];

/** A page with no events: the cursor still moves, and the node still reports its tip. */
function pageAt(ledger: number, previousLedger: number | null, tip: number): EventPage {
  return {
    events: [],
    cursor: eventIdAt(ledger),
    previousCursor: previousLedger === null ? null : eventIdAt(previousLedger),
    latestLedger: tip,
    oldestLedger: 2,
    contractIds: [],
  };
}

async function sink(): Promise<PostgresPageSink> {
  const made = new PostgresPageSink({ prisma: db.prisma, databaseUrl: db.url, network: "testnet", handler: noEvents, logger: silent, lockRetryMs: 25 });
  sinks.push(made);
  await made.resumeCursor(new AbortController().signal);
  return made;
}

describe.skipIf(!shouldRunDatabaseTests)("indexer lag and outbox backlog", { tags: ["integration"] }, () => {
  beforeAll(async () => {
    db = await createTestDatabase();
    reader = new IndexerStatusReader(db.pool, CONFIG);
  }, 60_000);
  beforeEach(async () => {
    await db.pool.query("DELETE FROM chain_cursors");
  });
  afterEach(async () => {
    await Promise.all(sinks.splice(0).map((made) => made.close()));
  });
  afterAll(async () => {
    if (db) await db.drop();
  });

  describe("the indexer", () => {
    it("is unknown before the first page", async () => {
      expect(await reader.readIndexer()).toMatchObject({ health: "unknown", reasons: ["no_cursor"], streamStatus: "absent", lagLedgers: null });
    });

    it("shows the lag change as pages are processed, then reach zero when caught up", async () => {
      const made = await sink();

      await made.accept(pageAt(100, null, 160));
      expect(await reader.readIndexer()).toMatchObject({ health: "degraded", reasons: ["lag"], lastLedger: 100, latestLedger: 160, lagLedgers: 60 });

      await made.accept(pageAt(140, 100, 165));
      expect(await reader.readIndexer()).toMatchObject({ health: "degraded", lastLedger: 140, latestLedger: 165, lagLedgers: 25 });

      await made.accept(pageAt(160, 140, 166));
      expect(await reader.readIndexer()).toMatchObject({ health: "ok", reasons: [], lastLedger: 160, latestLedger: 166, lagLedgers: 6 });

      await made.accept(pageAt(166, 160, 166));
      expect(await reader.readIndexer()).toMatchObject({ health: "ok", lagLedgers: 0 });
    });

    it("grows when the network moves on and the indexer does not read", async () => {
      const made = await sink();
      await made.accept(pageAt(100, null, 100));
      expect((await reader.readIndexer()).lagLedgers).toBe(0);
      await made.accept(pageAt(100, 100, 130));
      expect(await reader.readIndexer()).toMatchObject({ lagLedgers: 30, health: "degraded" });
    });

    it("turns degraded when the cursor stops moving, even though the last lag was small", async () => {
      const made = await sink();
      await made.accept(pageAt(100, null, 101));
      const later = new Date(Date.now() + 5 * 60_000);
      expect(await reader.readIndexer(later)).toMatchObject({ health: "degraded", reasons: ["stale"], lagLedgers: 1 });
    });

    it("is down while the stream has a gap, and ok again once a page applies", async () => {
      const made = await sink();
      await made.accept(pageAt(100, null, 105));
      await made.recordGap({ cursor: eventIdAt(100), from: 101, nodeOldestLedger: 150 });
      expect(await reader.readIndexer()).toMatchObject({ health: "down", reasons: ["gap"], streamStatus: "gap" });
      await made.accept(pageAt(150, 100, 155));
      expect(await reader.readIndexer()).toMatchObject({ health: "ok", streamStatus: "running", lagLedgers: 5 });
    });

    it("does not guess for a cursor stored before the tip was recorded", async () => {
      const made = await sink();
      await made.accept(pageAt(100, null, 100));
      await db.pool.query("UPDATE chain_cursors SET latest_ledger = NULL");
      expect(await reader.readIndexer()).toMatchObject({ health: "unknown", reasons: ["no_tip"], lagLedgers: null, lastLedger: 100 });
    });

    it("refuses a tip that is not a ledger number", async () => {
      const made = await sink();
      await made.accept(pageAt(100, null, 100));
      const result = await failure(db.pool.query("UPDATE chain_cursors SET latest_ledger = 0"));
      expect(result?.constraint).toBe("chain_cursors_latest_ledger_range");
    });

    it("reads only its own network's stream", async () => {
      const made = await sink();
      await made.accept(pageAt(100, null, 100));
      await db.pool.query("UPDATE chain_cursors SET stream_key = $1", [streamKeyOf("mainnet")]);
      expect(await reader.readIndexer()).toMatchObject({ health: "unknown", streamStatus: "absent" });
    });
  });

  describe("the outbox backlog", () => {
    let tenantId: string;
    let endpointId: string;
    let n = 0;

    async function delivery(status: "pending" | "delivered" | "failed", createdAt?: Date): Promise<void> {
      const id = `evt_${String(++n).padStart(32, "0")}`;
      await db.pool.query(
        `INSERT INTO webhook_events (id, tenant_id, type, payment_id, dedupe_key, payload) VALUES ($1, $2, 'reconciliation.mismatch', NULL, $3, $4)`,
        [id, tenantId, `k:${id}`, { id, type: "reconciliation.mismatch" }],
      );
      await db.pool.query(
        `INSERT INTO webhook_deliveries (id, tenant_id, event_id, endpoint_id, status, attempt_count, next_attempt_at, delivered_at, created_at)
         VALUES (gen_random_uuid(), $1, $2, $3, $4::webhook_delivery_status, $5, CASE WHEN $4 = 'pending' THEN now() END, CASE WHEN $4 = 'delivered' THEN now() END, COALESCE($6, now()))`,
        [tenantId, id, endpointId, status, status === "pending" ? 0 : 1, createdAt ?? null],
      );
    }

    beforeAll(async () => {
      tenantId = (await db.prisma.tenant.create({ data: { name: "outbox" } })).id;
      endpointId = (
        await db.prisma.webhookEndpoint.create({
          data: {
            tenantId,
            url: "https://hooks.example.test/o",
            events: ["reconciliation.mismatch"],
            secretCiphertext: new Uint8Array(40),
            secretKeyId: `k_${"0".repeat(16)}`,
          },
        })
      ).id;
    });

    it("is empty when nothing waits", async () => {
      expect(await reader.readOutbox()).toEqual({ pending: 0, oldestPendingAgeSeconds: 0 });
    });

    it("counts the pending deliveries, not the delivered or failed ones, and ages the oldest", async () => {
      await delivery("delivered");
      await delivery("failed");
      await delivery("pending", new Date(Date.now() - 90_000));
      await delivery("pending");
      const backlog = await reader.readOutbox();
      expect(backlog.pending).toBe(2);
      expect(backlog.oldestPendingAgeSeconds).toBeGreaterThanOrEqual(89);
      expect(backlog.oldestPendingAgeSeconds).toBeLessThan(120);
    });
  });

  describe("the metrics listener", () => {
    let server: MetricsServer;
    let base: string;

    beforeEach(async () => {
      server = new MetricsServer({ METRICS_PORT: undefined, METRICS_HOST: "127.0.0.1" }, silent as unknown as Logger, reader);
      base = `http://127.0.0.1:${await server.listen(0, "127.0.0.1")}`;
    });
    afterEach(async () => {
      await server.onApplicationShutdown();
    });

    it("serves the gauges in the Prometheus text format, and the lag changes between two scrapes", async () => {
      const made = await sink();
      await made.accept(pageAt(100, null, 160));
      const first = await fetch(`${base}/internal/metrics`);
      expect(first.status).toBe(200);
      expect(first.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
      expect(first.headers.get("cache-control")).toBe("no-store");
      const firstText = await first.text();
      expect(firstText).toContain("\nindexer_last_ledger 100\n");
      expect(firstText).toContain("\nnetwork_latest_ledger 160\n");
      expect(firstText).toContain("\nindexer_lag_ledgers 60\n");
      expect(firstText).toMatch(/\noutbox_pending \d+\n/);

      await made.accept(pageAt(160, 100, 160));
      expect(await (await fetch(`${base}/internal/metrics`)).text()).toContain("\nindexer_lag_ledgers 0\n");
    });

    it("answers 404 for any other path, so the public API routes are not served here", async () => {
      expect((await fetch(`${base}/v1/payments`)).status).toBe(404);
      expect((await fetch(`${base}/health/ready`)).status).toBe(404);
      expect((await fetch(`${base}/`)).status).toBe(404);
    });

    it("answers 405 with Allow: GET to anything but GET", async () => {
      const res = await fetch(`${base}/internal/metrics`, { method: "POST" });
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("GET");
    });

    it("ignores a query string", async () => {
      expect((await fetch(`${base}/internal/metrics?x=1`)).status).toBe(200);
    });

    it("answers 503 without the error text when Postgres cannot be read", async () => {
      const broken = new IndexerStatusReader({ query: () => Promise.reject(new Error("password authentication failed for user muxpay")) } as never, CONFIG);
      const other = new MetricsServer({ METRICS_PORT: undefined, METRICS_HOST: "127.0.0.1" }, silent as unknown as Logger, broken);
      const url = `http://127.0.0.1:${await other.listen(0, "127.0.0.1")}/internal/metrics`;
      try {
        const res = await fetch(url);
        expect(res.status).toBe(503);
        expect(await res.text()).not.toContain("password");
      } finally {
        await other.onApplicationShutdown();
      }
    });

    it("does not listen at all while METRICS_PORT is unset, and listens on the port and host it is given", async () => {
      const unset = new MetricsServer({ METRICS_PORT: undefined, METRICS_HOST: "127.0.0.1" }, silent as unknown as Logger, reader);
      const listenUnset = vi.spyOn(unset, "listen").mockResolvedValue(0);
      await unset.onApplicationBootstrap();
      expect(listenUnset).not.toHaveBeenCalled();

      const set = new MetricsServer({ METRICS_PORT: 9464, METRICS_HOST: "127.0.0.1" }, silent as unknown as Logger, reader);
      const listenSet = vi.spyOn(set, "listen").mockResolvedValue(9464);
      await set.onApplicationBootstrap();
      expect(listenSet).toHaveBeenCalledWith(9464, "127.0.0.1");
    });

    it("stops listening on shutdown", async () => {
      const url = `${base}/internal/metrics`;
      expect((await fetch(url)).status).toBe(200);
      await server.onApplicationShutdown();
      await expect(fetch(url)).rejects.toThrow();
    });
  });
});
