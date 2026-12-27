import { StrKey } from "@stellar/stellar-sdk";
import { RpcOutOfRangeError, type GetEventsRequest, type GetEventsResponse, type RpcContractEvent } from "@muxpay/stellar";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, shouldRunDatabaseTests, type TestDatabase } from "../database/test-database.js";
import { acceptGap, AcceptGapError } from "./accept-gap.js";
import { endOfLedgerCursor, firstLedgerToRead } from "./cursor.js";
import { IndexerLoop, type EventSource, type IndexerLogger } from "./indexer-loop.js";
import type { NewEvents, NewEventsHandler } from "./new-events-handler.js";
import { PostgresPageSink } from "./postgres-page-sink.js";

/**
 * The acceptance criterion of I-06, end to end against a real Postgres: a retention gap stops the stream, shows in
 * `chain_cursors.status`, skips nothing; and only an explicit `accept-gap` lets the stream go on, from the ledger the
 * operator named, with a record of who. The node is simulated with the rule measured in VF-29 and VF-51.
 */

const CONTRACT = StrKey.encodeContract(Buffer.from(new Array<number>(32).fill(5)));
const TX = "ef".repeat(32);
const idOf = (ledger: number): string => `${(BigInt(ledger) << 32n).toString().padStart(19, "0")}-0000000000`;
const eventAt = (ledger: number): RpcContractEvent => ({
  id: idOf(ledger),
  type: "contract",
  ledger,
  ledgerClosedAt: "2026-12-18T10:00:00Z",
  contractId: CONTRACT,
  txHash: TX,
  topic: ["AAAADwAAAAh0cmFuc2Zlcg=="],
  value: "AAAACgAAAAAAAAAAAAAAAAAAAGQ=",
});

/** A node with a retention window: a cursor or start ledger behind it is `-32600`; every page is the whole rest up to the tip. */
class Node implements EventSource {
  events: RpcContractEvent[] = [];
  oldest = 2;
  tip = 20;
  requests: GetEventsRequest[] = [];

  getHealth(): Promise<{ status: string; latestLedger: number; oldestLedger: number; ledgerRetentionWindow: number }> {
    return Promise.resolve({ status: "healthy", latestLedger: this.tip, oldestLedger: this.oldest, ledgerRetentionWindow: this.tip - this.oldest + 1 });
  }

  getEvents(request: GetEventsRequest): Promise<GetEventsResponse> {
    this.requests.push(request);
    const from =
      request.cursor !== undefined ? (firstLedgerToRead(request.cursor) ?? 0) - (request.cursor.endsWith("4294967295") ? 1 : 0) : (request.startLedger ?? 0);
    if (from < this.oldest || from > this.tip) return Promise.reject(new RpcOutOfRangeError(this.oldest, this.tip, "0:http://node"));
    const after = request.cursor;
    const matching = this.events.filter((e) => e.ledger >= this.oldest && e.ledger <= this.tip && (after !== undefined ? e.id > after : e.ledger >= from));
    const page = matching.slice(0, request.limit ?? 1000);
    const full = page.length === (request.limit ?? 1000);
    const cursor = full ? (page[page.length - 1]?.id ?? endOfLedgerCursor(this.tip)) : endOfLedgerCursor(this.tip);
    return Promise.resolve({ events: page, cursor, latestLedger: this.tip, oldestLedger: this.oldest });
  }
}

class Handler implements NewEventsHandler {
  seen: string[] = [];
  handle(_tx: unknown, batch: NewEvents): Promise<void> {
    this.seen.push(...batch.events.map((e) => e.id));
    return Promise.resolve();
  }
}

const quiet: IndexerLogger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };

let db: TestDatabase;
let counter = 0;
const running: { loop: IndexerLoop; sink: PostgresPageSink; done: Promise<void> }[] = [];

function startIndexer(streamKey: string, node: Node, handler: Handler): IndexerLoop {
  const sink = new PostgresPageSink({ prisma: db.prisma, databaseUrl: db.url, network: "testnet", handler, logger: quiet, streamKey, lockRetryMs: 20 });
  const loop = new IndexerLoop(
    node,
    { listSacContractIds: () => Promise.resolve([CONTRACT]) },
    sink,
    { pageLimit: 1000, pollIntervalMs: 20, startLedger: 2, errorBackoff: { baseMs: 10, maxMs: 20 } },
    quiet,
  );
  const done = loop.run();
  done.catch(() => undefined);
  running.push({ loop, sink, done });
  return loop;
}

async function stopIndexer(): Promise<void> {
  for (const { loop, sink, done } of running.splice(0)) {
    await loop.stop();
    await done.catch(() => undefined);
    await sink.close();
  }
}

async function until(condition: () => boolean | Promise<boolean>, what: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

interface CursorRow {
  cursor: string;
  status: string;
  gap_from: number | null;
  gap_to: number | null;
}
const cursorRow = async (streamKey: string): Promise<CursorRow | undefined> =>
  (await db.pool.query<CursorRow>(`SELECT cursor, status, gap_from, gap_to FROM chain_cursors WHERE stream_key = $1`, [streamKey])).rows[0];
const stored = async (): Promise<number[]> =>
  (await db.pool.query<{ ledger: number }>(`SELECT ledger FROM raw_events ORDER BY ledger`)).rows.map((r) => r.ledger);

describe.skipIf(!shouldRunDatabaseTests)("a retention gap, end to end (I-06)", { tags: ["integration"] }, () => {
  beforeAll(async () => {
    db = await createTestDatabase();
  }, 60_000);
  afterEach(stopIndexer);
  afterAll(async () => {
    if (db) await db.drop();
  });

  it("halts at a gap, skips nothing, shows it in the database, and resumes only after an explicit accept-gap that records who", async () => {
    const streamKey = `test:gap-e2e-${++counter}`;
    const node = new Node();
    node.events = [eventAt(10), eventAt(14)];
    const first = new Handler();

    // 1. the stream catches up with the node
    startIndexer(streamKey, node, first);
    await until(async () => (await cursorRow(streamKey))?.cursor === endOfLedgerCursor(20), "the stream to catch up");
    expect(first.seen).toEqual([idOf(10), idOf(14)]);
    expect((await cursorRow(streamKey))?.status).toBe("running");
    await stopIndexer();

    // 2. the indexer is down for a long time: the node's window moves far past the cursor. Ledger 300 is lost for good.
    node.tip = 9_000;
    node.oldest = 5_000;
    node.events.push(eventAt(300), eventAt(5_200), eventAt(6_000), eventAt(8_000));
    const second = new Handler();
    const loop = startIndexer(streamKey, node, second);
    await until(async () => (await cursorRow(streamKey))?.status === "gap", "the gap to be recorded");

    expect(await cursorRow(streamKey)).toMatchObject({ cursor: endOfLedgerCursor(20), status: "gap", gap_from: 21, gap_to: 5_000 });
    expect(loop.status()).toMatchObject({ state: "gap", gap: { from: 21, nodeOldestLedger: 5_000 }, consecutiveFailures: 0 });
    await new Promise((resolve) => setTimeout(resolve, 150)); // it keeps asking at the poll pace and applies nothing
    expect(second.seen).toEqual([]);
    expect(await stored()).toEqual([10, 14]);
    expect((await cursorRow(streamKey))?.cursor).toBe(endOfLedgerCursor(20));
    await stopIndexer();

    // 3. the operator must stop the indexer (done), name the ledger, and say who they are
    await expect(acceptGap({ prisma: db.prisma, databaseUrl: db.url }, { streamKey, toLedger: 4_000, operator: "ana" })).rejects.toMatchObject({
      code: "bad_ledger",
    });
    const done = await acceptGap(
      { prisma: db.prisma, databaseUrl: db.url },
      { streamKey, toLedger: 5_500, operator: "ana", reason: "indexer down for 9 days", osUser: "deploy" },
    );
    expect(done).toMatchObject({ fromLedger: 21, toLedger: 5_500, ledgersSkipped: 5_479 });

    // 4. the stream goes on from the ledger the operator named; what lies before it is never read, what lies after is
    const third = new Handler();
    startIndexer(streamKey, node, third);
    await until(async () => (await cursorRow(streamKey))?.status === "running" && (await stored()).length === 4, "the stream to read on");
    expect(third.seen).toEqual([idOf(6_000), idOf(8_000)]);
    expect(await stored()).toEqual([10, 14, 6_000, 8_000]); // not 300, not 5200: they were given up, on the record
    expect(await cursorRow(streamKey)).toMatchObject({ status: "running", gap_from: null, gap_to: null });
    const audit = (
      await db.pool.query(`SELECT operator, os_user, reason, from_ledger, to_ledger, ledgers_skipped FROM gap_acceptances WHERE stream_key = $1`, [streamKey])
    ).rows;
    expect(audit).toEqual([
      { operator: "ana", os_user: "deploy", reason: "indexer down for 9 days", from_ledger: 21, to_ledger: 5_500, ledgers_skipped: 5_479 },
    ]);
  });

  it("goes on by itself, from the same cursor and without losing a ledger, if the node comes to serve it again", async () => {
    const streamKey = `test:gap-e2e-${++counter}`;
    const node = new Node();
    node.tip = 100;
    node.events = [eventAt(30), eventAt(40)];
    startIndexer(streamKey, node, new Handler());
    await until(async () => (await cursorRow(streamKey))?.cursor === endOfLedgerCursor(100), "the first catch-up");
    await stopIndexer();

    node.tip = 9_500;
    node.oldest = 9_000;
    node.events.push(eventAt(500), eventAt(9_100)); // 500 is after the cursor and behind the node's window
    const handler = new Handler();
    startIndexer(streamKey, node, handler);
    await until(async () => (await cursorRow(streamKey))?.status === "gap", "the gap");

    node.oldest = 2; // another endpoint, or an archive node, serves the whole history
    // the status is cleared in the transaction of the page that applies, so once it shows the page is committed
    await until(async () => (await cursorRow(streamKey))?.status === "running", "the missing events to arrive");

    expect(handler.seen).toEqual([idOf(500), idOf(9_100)]);
    expect(await cursorRow(streamKey)).toMatchObject({ status: "running", gap_from: null });
    expect(await db.pool.query(`SELECT 1 FROM gap_acceptances WHERE stream_key = $1`, [streamKey]).then((r) => r.rowCount)).toBe(0);
  });

  it("never accepts a gap on its own: nothing but the explicit command moves a stream past ledgers the node lacks", async () => {
    const streamKey = `test:gap-e2e-${++counter}`;
    const node = new Node();
    node.tip = 100;
    node.events = [eventAt(60)];
    startIndexer(streamKey, node, new Handler());
    await until(async () => (await cursorRow(streamKey))?.cursor === endOfLedgerCursor(100), "the first catch-up");
    await stopIndexer();

    node.tip = 12_000;
    node.oldest = 11_000;
    node.events.push(eventAt(11_500));
    const handler = new Handler();
    startIndexer(streamKey, node, handler);
    await until(async () => (await cursorRow(streamKey))?.status === "gap", "the gap");
    await new Promise((resolve) => setTimeout(resolve, 400)); // many polls, a restart's worth of time

    expect(handler.seen).toEqual([]);
    expect((await cursorRow(streamKey))?.cursor).toBe(endOfLedgerCursor(100));
    // and accept-gap itself refuses while the indexer is up
    await expect(acceptGap({ prisma: db.prisma, databaseUrl: db.url }, { streamKey, toLedger: 11_200, operator: "ana" })).rejects.toBeInstanceOf(
      AcceptGapError,
    );
    expect((await cursorRow(streamKey))?.status).toBe("gap");
  });
});
