import { StrKey } from "@stellar/stellar-sdk";
import { RpcLimitError, RpcRequestError, RpcUnavailableError, type GetEventsRequest, type GetEventsResponse, type RpcContractEvent } from "@muxpay/stellar";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, shouldRunDatabaseTests, type TestDatabase } from "../database/test-database.js";
import { IndexerLoop, type EventSource, type IndexerLogger } from "./indexer-loop.js";
import type { NewEvents, NewEventsHandler } from "./new-events-handler.js";
import { lockKeyOf, PostgresPageSink } from "./postgres-page-sink.js";

/**
 * The loop and the real sink together, against a real Postgres: the guarantees the issue asks for as they show up in
 * a running indexer (a second instance does not process, a restart loses and repeats nothing, a failed page is read
 * again until it applies). Only the node is simulated.
 */

let db: TestDatabase;
let streamCounter = 0;
/** A real contract address: the loop checks the checksum when it builds the filter. */
const CONTRACT = StrKey.encodeContract(Buffer.from(new Array<number>(32).fill(7)));
const TX = "cd".repeat(32);
const idOf = (ledger: number, index = 0): string => `${(BigInt(ledger) << 32n).toString().padStart(19, "0")}-${String(index).padStart(10, "0")}`;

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

/** A node that holds a growing list of events and answers `getEvents` like the real one does for a cursor. */
class Chain implements EventSource {
  readonly events: RpcContractEvent[] = [];
  requests: GetEventsRequest[] = [];
  readonly tip = 1000;

  getHealth(): Promise<{ status: string; latestLedger: number; oldestLedger: number; ledgerRetentionWindow: number }> {
    return Promise.resolve({ status: "healthy", latestLedger: this.tip, oldestLedger: 2, ledgerRetentionWindow: 998 });
  }

  getEvents(request: GetEventsRequest): Promise<GetEventsResponse> {
    this.requests.push(request);
    const after = request.cursor;
    const from = request.startLedger ?? 0;
    const matching = this.events.filter((e) => (after !== undefined ? e.id > after : e.ledger >= from));
    const page = matching.slice(0, request.limit ?? 3);
    const cursor = page[page.length - 1]?.id ?? after ?? idOf(request.startLedger ?? 2);
    return Promise.resolve({ events: page, cursor, latestLedger: this.tip, oldestLedger: 2 });
  }
}

/** A chain whose node fails on a schedule, and that also answers bounded ledger ranges like the real one (VF-28). */
class FlakyChain extends Chain {
  /** What the next calls do, in order: an error to throw, or `undefined` to answer. */
  schedule: (Error | undefined)[] = [];

  override getEvents(request: GetEventsRequest): Promise<GetEventsResponse> {
    const fault = this.schedule.shift();
    if (fault !== undefined) {
      this.requests.push(request);
      return Promise.reject(fault);
    }
    const { startLedger, endLedger } = request;
    if (startLedger === undefined || endLedger === undefined) return super.getEvents(request);
    this.requests.push(request);
    const limit = request.limit ?? 3;
    const page = this.events.filter((e) => e.ledger >= startLedger && e.ledger < endLedger).slice(0, limit);
    const scannedTo = Math.min(this.tip, endLedger - 1);
    const endOfSpan = `${((BigInt(scannedTo) << 32n) | 0xffff_ffffn).toString().padStart(19, "0")}-4294967295`;
    const cursor = page.length === limit ? (page[page.length - 1]?.id ?? endOfSpan) : endOfSpan;
    return Promise.resolve({ events: page, cursor, latestLedger: this.tip, oldestLedger: 2 });
  }
}

class Handler implements NewEventsHandler {
  readonly seen: string[] = [];
  /** Throws for this many calls before it works. */
  failures = 0;
  calls = 0;
  /** Runs after a batch is recorded, inside the transaction. */
  after: (() => void) | undefined;

  handle(_tx: unknown, batch: NewEvents): Promise<void> {
    this.calls += 1;
    if (this.failures > 0) {
      this.failures -= 1;
      return Promise.reject(new Error("matcher unavailable"));
    }
    this.seen.push(...batch.events.map((e) => e.id));
    this.after?.();
    return Promise.resolve();
  }
}

const quiet: IndexerLogger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };

interface Instance {
  chain: Chain;
  handler: Handler;
  sink: PostgresPageSink;
  loop: IndexerLoop;
  running: Promise<void>;
}

const started: Instance[] = [];

function instance(streamKey: string, chain: Chain, options: { pageLimit?: number } = {}): Instance {
  const handler = new Handler();
  const sink = new PostgresPageSink({
    prisma: db.prisma,
    databaseUrl: db.url,
    network: "testnet",
    handler,
    logger: quiet,
    streamKey,
    lockRetryMs: 20,
  });
  const loop = new IndexerLoop(
    chain,
    { listSacContractIds: () => Promise.resolve([CONTRACT]) },
    sink,
    { pageLimit: options.pageLimit ?? 3, pollIntervalMs: 20, startLedger: 2, errorBackoff: { baseMs: 10, maxMs: 20 } },
    quiet,
  );
  const made: Instance = { chain, handler, sink, loop, running: loop.run() };
  made.running.catch(() => undefined); // a test that expects the failure reads it from `running`; this only marks it as seen
  started.push(made);
  return made;
}

const stream = (): string => `test:persist-${++streamCounter}`;

async function until(condition: () => boolean | Promise<boolean>, what: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const storedCursor = async (streamKey: string): Promise<string | undefined> =>
  (await db.pool.query<{ cursor: string }>(`SELECT cursor FROM chain_cursors WHERE stream_key = $1`, [streamKey])).rows[0]?.cursor;

const storedIds = async (from: number, to: number): Promise<string[]> =>
  (await db.pool.query<{ event_id: string }>(`SELECT event_id FROM raw_events WHERE ledger BETWEEN $1 AND $2 ORDER BY event_id`, [from, to])).rows.map(
    (r) => r.event_id,
  );

describe.skipIf(!shouldRunDatabaseTests)("the indexer with its real sink", { tags: ["integration"] }, () => {
  beforeAll(async () => {
    db = await createTestDatabase();
  }, 60_000);
  afterEach(async () => {
    for (const made of started.splice(0)) {
      await made.loop.stop();
      await made.running.catch(() => undefined);
      await made.sink.close();
    }
  });
  afterAll(async () => {
    if (db) await db.drop();
  });

  it("stores every event once and leaves the cursor at the last page", async () => {
    const chain = new Chain();
    for (let ledger = 10; ledger < 20; ledger++) chain.events.push(eventAt(ledger));
    const key = stream();
    const a = instance(key, chain);

    await until(async () => (await storedCursor(key)) === idOf(19), "the cursor to reach the last event");

    expect(a.handler.seen).toEqual(chain.events.map((e) => e.id));
    expect(await storedIds(10, 19)).toEqual(chain.events.map((e) => e.id));
  });

  it("a second instance of the same stream waits and processes nothing; when the first stops it continues without repeating", async () => {
    const chain = new Chain();
    for (let ledger = 100; ledger < 104; ledger++) chain.events.push(eventAt(ledger));
    const key = stream();
    const first = instance(key, chain);
    await until(async () => (await storedCursor(key)) === idOf(103), "the first instance to catch up");

    const secondChain = new Chain();
    secondChain.events.push(...chain.events);
    const second = instance(key, secondChain);
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(secondChain.requests).toEqual([]); // not one request: it is waiting for the lock
    expect(second.loop.status().state).toBe("starting");
    expect(second.handler.calls).toBe(0);

    // New events arrive while the second waits: only the first handles them.
    for (const ledger of [110, 111]) {
      chain.events.push(eventAt(ledger));
      secondChain.events.push(eventAt(ledger));
    }
    await until(async () => (await storedCursor(key)) === idOf(111), "the first instance to take the new events");
    expect(second.handler.calls).toBe(0);
    expect(secondChain.requests).toEqual([]);

    await first.loop.stop();
    await first.running;
    await first.sink.close();
    chain.events.push(eventAt(120));
    secondChain.events.push(eventAt(120));

    await until(async () => (await storedCursor(key)) === idOf(120), "the second instance to take over");
    expect(secondChain.requests[0]).toMatchObject({ cursor: idOf(111) }); // from where the first left off, not from the start
    expect(second.handler.seen).toEqual([idOf(120)]);
    expect(await storedIds(100, 120)).toEqual([100, 101, 102, 103, 110, 111, 120].map((l) => idOf(l)));
  });

  it("a restart resumes from the stored cursor: nothing is lost and nothing is handled twice", async () => {
    const chain = new Chain();
    for (let ledger = 200; ledger < 212; ledger++) chain.events.push(eventAt(ledger));
    const key = stream();
    const first = instance(key, chain);
    // Stop in the middle: after the first handled batch is committed.
    first.handler.after = () => void first.loop.stop();
    await first.running;
    await first.sink.close();
    const handledBefore = [...first.handler.seen];
    expect(handledBefore.length).toBeGreaterThan(0);
    expect(handledBefore.length).toBeLessThan(12);
    const resumedFrom = await storedCursor(key);
    expect(resumedFrom).toBe(idOf(202)); // the first page of three events, applied whole

    const chainAgain = new Chain();
    chainAgain.events.push(...chain.events);
    const second = instance(key, chainAgain);
    await until(async () => (await storedCursor(key)) === idOf(211), "the restarted instance to catch up");

    expect(chainAgain.requests[0]).toMatchObject({ cursor: resumedFrom });
    expect([...handledBefore, ...second.handler.seen]).toEqual(chain.events.map((e) => e.id));
  });

  it("a page whose handler fails is read again until it applies, and stored once", async () => {
    const chain = new Chain();
    for (let ledger = 300; ledger < 303; ledger++) chain.events.push(eventAt(ledger));
    const key = stream();
    const a = instance(key, chain);
    a.handler.failures = 2;

    await until(async () => (await storedCursor(key)) === idOf(302), "the page to apply after the failures");

    expect(a.handler.calls).toBe(3); // two failures, then the page
    expect(a.handler.seen).toEqual(chain.events.map((e) => e.id));
    expect(await storedIds(300, 302)).toEqual(chain.events.map((e) => e.id));
    // The three attempts all read the same page: the cursor did not move over the failures.
    expect(chain.requests.slice(0, 3).map((r) => r.startLedger ?? r.cursor)).toEqual([2, 2, 2]);
  });

  it("an instance that loses its lock stops with an error instead of carrying on", async () => {
    const chain = new Chain();
    chain.events.push(eventAt(400));
    const key = stream();
    const a = instance(key, chain);
    await until(async () => (await storedCursor(key)) === idOf(400), "the first page");

    // Only this stream's lock connection: the server is shared with other test files running at the same time.
    await db.pool.query(
      `SELECT pg_terminate_backend(l.pid) FROM pg_locks l
        WHERE l.locktype = 'advisory' AND l.granted AND ((l.classid::bigint << 32) | l.objid::bigint) = $1::bigint`,
      [lockKeyOf(key)],
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    chain.events.push(eventAt(401));

    await expect(a.running).rejects.toMatchObject({ name: "StreamLockLostError" });
    expect(a.loop.status().state).toBe("failed");
    expect(await storedIds(401, 401)).toEqual([]);
  });
  it("fault injection: node failures, a refused span and a failing matcher, then recovery, store the complete set once (I-07)", async () => {
    const chain = new FlakyChain();
    for (let ledger = 500; ledger < 540; ledger++) chain.events.push(eventAt(ledger));
    const key = stream();
    const unavailable = (): Error => new RpcUnavailableError(4, "timeout", ["0:http://node"]);
    const a = instance(key, chain);
    // set before the first request goes out: the loop starts by taking the lock, which takes a round trip
    chain.schedule.push(
      undefined,
      unavailable(),
      new RpcLimitError("0:http://node"),
      undefined,
      new RpcRequestError("rejected", { httpStatus: 429, endpoint: "0:http://node" }),
    );
    chain.schedule.push(unavailable(), undefined, new RpcLimitError("0:http://node"), new RpcLimitError("0:http://node"), undefined, unavailable());
    a.handler.failures = 2;

    // The cursor is written last, in the same transaction as the events: once it is there the last page is committed.
    await until(async () => ((await storedCursor(key)) ?? "") >= idOf(539), "the cursor to reach the last event", 15_000);

    const ids = chain.events.map((e) => e.id);
    expect(a.handler.seen).toEqual(ids); // once each, in order
    expect(await storedIds(500, 539)).toEqual(ids);
    expect(chain.schedule).toEqual([]); // every injected fault was hit
    // a refused span was answered with a bounded request, never combined with a cursor
    expect(chain.requests.some((r) => r.endLedger !== undefined)).toBe(true);
    expect(chain.requests.every((r) => r.cursor === undefined || (r.startLedger === undefined && r.endLedger === undefined))).toBe(true);
  });
});
