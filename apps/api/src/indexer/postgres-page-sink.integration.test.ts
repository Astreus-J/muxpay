import type { RpcContractEvent } from "@muxpay/stellar";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, failure, fakeStrkey, shouldRunDatabaseTests, type TestDatabase } from "../database/test-database.js";
import type { Prisma } from "../generated/prisma/client.js";
import type { EventPage, IndexerLogger } from "./indexer-loop.js";
import type { NewEventsHandler, NewEvents } from "./new-events-handler.js";
import { lockKeyOf, PostgresPageSink } from "./postgres-page-sink.js";
import { CursorConflictError, StreamLockAbortedError, StreamLockLostError } from "./stream-errors.js";

/**
 * The page transaction and the stream lock, against a real Postgres: what the issue's three acceptance criteria say
 * (an aborted page changes nothing, a second instance waits, only new events reach the matcher) plus the failure
 * paths around them.
 */

let db: TestDatabase;
let streamCounter = 0;
const sinks: PostgresPageSink[] = [];

const CONTRACT = fakeStrkey("C", 9001);
const TX = "ab".repeat(32);

interface Logs {
  warn: Record<string, unknown>[];
  error: Record<string, unknown>[];
  messages: string[];
}

function logger(): IndexerLogger & { logs: Logs } {
  const logs: Logs = { warn: [], error: [], messages: [] };
  return {
    logs,
    debug: () => undefined,
    info: (_fields, message) => void logs.messages.push(message),
    warn: (fields, message) => void (logs.warn.push(fields), logs.messages.push(message)),
    error: (fields, message) => void (logs.error.push(fields), logs.messages.push(message)),
  };
}

/** `<19-digit TOID>-<10-digit index>`; the TOID of a ledger is `ledger << 32`. */
const eventId = (ledger: number, index = 0): string => `${(BigInt(ledger) << 32n).toString().padStart(19, "0")}-${String(index).padStart(10, "0")}`;

function event(ledger: number, index = 0, overrides: Partial<RpcContractEvent> = {}): RpcContractEvent {
  return {
    id: eventId(ledger, index),
    type: "contract",
    ledger,
    ledgerClosedAt: "2026-12-18T10:00:00Z",
    contractId: CONTRACT,
    txHash: TX,
    topic: ["AAAADwAAAAh0cmFuc2Zlcg==", "AAAAEgAAAAA="],
    value: "AAAACgAAAAAAAAAAAAAAAAAAAGQ=",
    ...overrides,
  };
}

function page(events: RpcContractEvent[], cursor: string, previousCursor: string | null, ledger = 100): EventPage {
  return { events, cursor, previousCursor, latestLedger: ledger, oldestLedger: 2, contractIds: [CONTRACT] };
}

class RecordingHandler implements NewEventsHandler {
  readonly batches: NewEvents[] = [];
  /** Runs inside the page transaction, after the events were stored. */
  effect: ((tx: Prisma.TransactionClient) => Promise<void>) | undefined;
  failWith: Error | undefined;

  async handle(tx: Prisma.TransactionClient, batch: NewEvents): Promise<void> {
    this.batches.push(batch);
    await this.effect?.(tx);
    if (this.failWith !== undefined) throw this.failWith;
  }
}

interface Made {
  sink: PostgresPageSink;
  handler: RecordingHandler;
  log: ReturnType<typeof logger>;
  streamKey: string;
}

function make(options: { streamKey?: string; network?: "testnet" | "mainnet"; lockRetryMs?: number } = {}): Made {
  const handler = new RecordingHandler();
  const log = logger();
  const streamKey = options.streamKey ?? `test:stream-${++streamCounter}`;
  const sink = new PostgresPageSink({
    prisma: db.prisma,
    databaseUrl: db.url,
    network: options.network ?? "testnet",
    handler,
    logger: log,
    streamKey,
    lockRetryMs: options.lockRetryMs ?? 25,
  });
  sinks.push(sink);
  return { sink, handler, log, streamKey };
}

const neverAborts = new AbortController().signal;

/** Takes the lock and returns the stored cursor, as the loop does when it starts. */
async function start(made: Made): Promise<string | null> {
  return made.sink.resumeCursor(neverAborts);
}

const count = async (table: string, where = "TRUE"): Promise<number> =>
  Number((await db.pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${table} WHERE ${where}`)).rows[0]?.n);

const storedCursor = async (streamKey: string): Promise<string | undefined> =>
  (await db.pool.query<{ cursor: string }>(`SELECT cursor FROM chain_cursors WHERE stream_key = $1`, [streamKey])).rows[0]?.cursor;

const eventsOf = (ids: string[]): Promise<number> => count("raw_events", `event_id = ANY(ARRAY[${ids.map((id) => `'${id}'`).join(",")}])`);

describe("lockKeyOf", () => {
  it("is stable, differs per stream and fits a signed 64-bit integer", () => {
    expect(lockKeyOf("stellar:testnet:sac-events")).toBe(lockKeyOf("stellar:testnet:sac-events"));
    expect(lockKeyOf("stellar:testnet:sac-events")).not.toBe(lockKeyOf("stellar:mainnet:sac-events"));
    for (const key of ["a", "b", "stellar:testnet:sac-events", "x".repeat(500)]) {
      const value = BigInt(lockKeyOf(key));
      expect(value).toBeGreaterThanOrEqual(-(2n ** 63n));
      expect(value).toBeLessThan(2n ** 63n);
    }
  });
});

describe.skipIf(!shouldRunDatabaseTests)("PostgresPageSink", { tags: ["integration"] }, () => {
  beforeAll(async () => {
    db = await createTestDatabase();
  }, 60_000);
  afterEach(async () => {
    await Promise.all(sinks.splice(0).map((sink) => sink.close()));
  });
  afterAll(async () => {
    if (db) await db.drop();
  });

  describe("a page", () => {
    it("stores the events and moves the cursor together; a stream that never ran resumes from nothing", async () => {
      const m = make();
      expect(await start(m)).toBeNull();

      const first = [event(10, 0), event(10, 1), event(11, 0)];
      const cursor = eventId(11, 0);
      await m.sink.accept(page(first, cursor, null));

      expect(await eventsOf(first.map((e) => e.id))).toBe(3);
      expect(await storedCursor(m.streamKey)).toBe(cursor);
      const row = (await db.pool.query<{ network: string; last_ledger: number }>(`SELECT * FROM chain_cursors WHERE stream_key = $1`, [m.streamKey])).rows[0];
      expect(row).toMatchObject({ network: "testnet", last_ledger: 11 });
      expect(m.handler.batches.map((b) => b.events.map((e) => e.id))).toEqual([first.map((e) => e.id)]);

      // The next page continues from it, and a restart resumes from the stored cursor.
      const before = (await db.pool.query<{ updated_at: Date }>(`SELECT updated_at FROM chain_cursors WHERE stream_key = $1`, [m.streamKey])).rows[0]
        ?.updated_at;
      await new Promise((resolve) => setTimeout(resolve, 15));
      const next = [event(12, 0)];
      await m.sink.accept(page(next, eventId(12, 0), cursor));
      const moved = (
        await db.pool.query<{ last_ledger: number; updated_at: Date }>(`SELECT last_ledger, updated_at FROM chain_cursors WHERE stream_key = $1`, [m.streamKey])
      ).rows[0];
      expect(moved?.last_ledger).toBe(12);
      expect(moved?.updated_at.getTime()).toBeGreaterThan(before?.getTime() ?? Infinity);
      await m.sink.close();
      const again = make({ streamKey: m.streamKey });
      expect(await start(again)).toBe(eventId(12, 0));
    });

    it("stores every field of an event as the node sent it", async () => {
      const m = make();
      await start(m);
      const sent = event(20, 3, { ledgerClosedAt: "2026-12-18T10:11:12.345Z", txHash: "0f".repeat(32), topic: ["a", "b", "c", "d"], value: "dmFsdWU=" });
      await m.sink.accept(page([sent], sent.id, null));

      const row = await db.prisma.rawEvent.findUniqueOrThrow({ where: { network_eventId: { network: "testnet", eventId: sent.id } } });
      expect(row).toMatchObject({ ledger: 20, txHash: "0f".repeat(32), contractId: CONTRACT, topics: ["a", "b", "c", "d"], value: "dmFsdWU=" });
      expect(row.closedAt.toISOString()).toBe("2026-12-18T10:11:12.345Z");
    });

    it("an empty page moves the cursor and does not call the handler", async () => {
      const m = make();
      await start(m);
      await m.sink.accept(page([], eventId(500), null));
      await m.sink.accept(page([], eventId(900), eventId(500)));

      expect(await storedCursor(m.streamKey)).toBe(eventId(900));
      expect(m.handler.batches).toEqual([]);
    });

    it("stores a large page in one transaction", async () => {
      const m = make();
      await start(m);
      const many = Array.from({ length: 3000 }, (_, i) => event(1000 + Math.floor(i / 10), i % 10));
      await m.sink.accept(page(many, many[many.length - 1]?.id ?? "", null));

      expect(await eventsOf([many[0]?.id ?? "", many[2999]?.id ?? ""])).toBe(2);
      expect(await count("raw_events", `ledger BETWEEN 1000 AND 1299`)).toBe(3000);
      expect(m.handler.batches[0]?.events).toHaveLength(3000);
    });

    it("keeps the first copy when the node repeats an id inside one page", async () => {
      const m = make();
      await start(m);
      const a = event(30, 0);
      await m.sink.accept(page([a, { ...a, value: "b3RoZXI=" }, event(30, 1)], eventId(30, 1), null));

      expect(m.handler.batches[0]?.events.map((e) => e.id)).toEqual([a.id, eventId(30, 1)]);
      expect((await db.prisma.rawEvent.findFirstOrThrow({ where: { eventId: a.id } })).value).toBe(a.value);
      expect(m.log.logs.warn.some((f) => f["eventId"] === a.id)).toBe(true);
    });

    it("keeps events of different networks apart even when the ids are the same", async () => {
      const testnet = make({ network: "testnet" });
      const mainnet = make({ network: "mainnet" });
      await start(testnet);
      await start(mainnet);
      const e = event(40, 0);
      await testnet.sink.accept(page([e], e.id, null));
      await mainnet.sink.accept(page([e], e.id, null));

      expect(await count("raw_events", `event_id = '${e.id}'`)).toBe(2);
      expect(mainnet.handler.batches).toHaveLength(1);
    });
  });

  describe("only newly inserted events go on", () => {
    it("a page delivered twice reaches the handler once", async () => {
      const m = make();
      await start(m);
      const events = [event(50, 0), event(50, 1)];
      const cursor = eventId(50, 1);
      await m.sink.accept(page(events, cursor, null));

      // The same page again, as after a crash between commit and the loop noting it: the stored cursor is behind the
      // page's own, so reading it again is what a restart does.
      await db.pool.query(`UPDATE chain_cursors SET cursor = $2 WHERE stream_key = $1`, [m.streamKey, eventId(49)]);
      await m.sink.accept(page(events, cursor, eventId(49)));

      expect(m.handler.batches).toHaveLength(1);
      expect(await eventsOf(events.map((e) => e.id))).toBe(2);
      expect(await storedCursor(m.streamKey)).toBe(cursor);
    });

    it("a page with old and new events hands over only the new ones, in order", async () => {
      const m = make();
      await start(m);
      const old = [event(60, 0), event(60, 1)];
      await m.sink.accept(page(old, eventId(60, 1), null));
      await db.pool.query(`UPDATE chain_cursors SET cursor = $2 WHERE stream_key = $1`, [m.streamKey, eventId(59)]);

      const fresh = [event(61, 0), event(61, 1)];
      await m.sink.accept(
        page([old[0] as RpcContractEvent, fresh[0] as RpcContractEvent, old[1] as RpcContractEvent, fresh[1] as RpcContractEvent], eventId(61, 1), eventId(59)),
      );

      expect(m.handler.batches[1]?.events.map((e) => e.id)).toEqual(fresh.map((e) => e.id));
    });

    it("an event that comes again with different content is reported and the stored row is kept", async () => {
      const m = make();
      await start(m);
      const original = event(70, 0);
      await m.sink.accept(page([original], original.id, null));
      await db.pool.query(`UPDATE chain_cursors SET cursor = $2 WHERE stream_key = $1`, [m.streamKey, eventId(69)]);

      await m.sink.accept(page([{ ...original, value: "ZGlmZmVyZW50", txHash: "cd".repeat(32) }], original.id, eventId(69)));

      expect(m.log.logs.error).toEqual([expect.objectContaining({ eventId: original.id, fields: ["txHash", "value"] })]);
      expect(m.log.logs.messages.some((message) => message.startsWith("CRITICAL"))).toBe(true);
      const stored = await db.prisma.rawEvent.findFirstOrThrow({ where: { eventId: original.id } });
      expect(stored).toMatchObject({ value: original.value, txHash: TX });
      expect(m.handler.batches).toHaveLength(1);
    });

    it.each([
      ["topic", { topic: ["AAAADwAAAAh0cmFuc2Zlcg==", "b3RoZXI="] }, ["topic"]],
      ["ledger", { ledger: 999 }, ["ledger"]],
      ["contract", { contractId: fakeStrkey("C", 9002) }, ["contractId"]],
    ])("an event that comes again with a different %s is reported, and only that field", async (_name, change, fields) => {
      const m = make();
      await start(m);
      const original = event(72, 0);
      await m.sink.accept(page([original], original.id, null));
      await db.pool.query(`UPDATE chain_cursors SET cursor = $2 WHERE stream_key = $1`, [m.streamKey, eventId(71)]);

      await m.sink.accept(page([{ ...original, ...change }], original.id, eventId(71)));

      expect(m.log.logs.error).toEqual([expect.objectContaining({ eventId: original.id, fields })]);
    });

    it("compares with the stored event of its own network only", async () => {
      const testnet = make({ network: "testnet" });
      const mainnet = make({ network: "mainnet" });
      await start(testnet);
      await start(mainnet);
      const e = event(73, 0);
      await testnet.sink.accept(page([e], e.id, null));
      await mainnet.sink.accept(page([{ ...e, value: "bWFpbm5ldA==" }], e.id, null)); // the later row, so a lookup that ignores the network picks it
      await db.pool.query(`UPDATE chain_cursors SET cursor = $2 WHERE stream_key = $1`, [testnet.streamKey, eventId(72)]);

      await testnet.sink.accept(page([e], e.id, eventId(72))); // the same event again, identical to the testnet row

      expect(testnet.log.logs.error).toEqual([]);
    });

    it("an identical event that comes again is not reported", async () => {
      const m = make();
      await start(m);
      const e = event(71, 0);
      await m.sink.accept(page([e], e.id, null));
      await db.pool.query(`UPDATE chain_cursors SET cursor = $2 WHERE stream_key = $1`, [m.streamKey, eventId(70)]);
      await m.sink.accept(page([e], e.id, eventId(70)));

      expect(m.log.logs.error).toEqual([]);
    });
  });

  describe("a page is applied entirely or not at all", () => {
    it("a handler that fails leaves the events, its own writes and the cursor as they were", async () => {
      const m = make();
      await start(m);
      const seed = event(80, 0);
      await m.sink.accept(page([seed], seed.id, null));
      const tenantsBefore = await count("tenants");

      m.handler.effect = async (tx) => void (await tx.$executeRaw`INSERT INTO tenants (id, name) VALUES (gen_random_uuid(), 'written-by-the-handler')`);
      m.handler.failWith = new Error("matcher failed");
      const next = [event(81, 0), event(81, 1)];

      await expect(m.sink.accept(page(next, eventId(81, 1), seed.id))).rejects.toThrow("matcher failed");

      expect(await eventsOf(next.map((e) => e.id))).toBe(0);
      expect(await count("tenants")).toBe(tenantsBefore);
      expect(await storedCursor(m.streamKey)).toBe(seed.id);
    });

    it("the same page goes through once the handler works, and its writes commit with the cursor", async () => {
      const m = make();
      await start(m);
      m.handler.effect = async (tx) => void (await tx.$executeRaw`INSERT INTO tenants (id, name) VALUES (gen_random_uuid(), 'written-and-kept')`);
      const events = [event(90, 0)];
      await m.sink.accept(page(events, events[0]?.id ?? "", null));

      expect(await count("tenants", `name = 'written-and-kept'`)).toBe(1);
      expect(await storedCursor(m.streamKey)).toBe(events[0]?.id);
    });

    it("a cursor that someone else moved refuses the page and stores nothing of it", async () => {
      const m = make();
      await start(m);
      const seed = event(100, 0);
      await m.sink.accept(page([seed], seed.id, null));
      await db.pool.query(`UPDATE chain_cursors SET cursor = $2 WHERE stream_key = $1`, [m.streamKey, eventId(150)]);
      const next = [event(101, 0)];

      const error = await m.sink.accept(page(next, eventId(101, 0), seed.id)).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(CursorConflictError);
      expect(await eventsOf(next.map((e) => e.id))).toBe(0);
      expect(await storedCursor(m.streamKey)).toBe(eventId(150));
    });

    it("a first page for a stream that already has a cursor is refused", async () => {
      const m = make();
      await start(m);
      await db.pool.query(`INSERT INTO chain_cursors (stream_key, network, cursor, last_ledger) VALUES ($1, 'testnet', $2, 5)`, [m.streamKey, eventId(5)]);
      const next = [event(110, 0)];

      await expect(m.sink.accept(page(next, next[0]?.id ?? "", null))).rejects.toBeInstanceOf(CursorConflictError);

      expect(await eventsOf(next.map((e) => e.id))).toBe(0);
      expect(await storedCursor(m.streamKey)).toBe(eventId(5));
    });

    it("an event the database refuses rolls the whole page back", async () => {
      const m = make();
      await start(m);
      const good = event(120, 0);
      const bad = event(120, 1, { contractId: "not-a-contract" });

      const error = await m.sink.accept(page([good, bad], bad.id, null)).catch((e: unknown) => e);
      // Prisma wraps the driver error; the constraint's name is in its message.
      expect((error as Error).message).toContain("raw_events_contract_id_format");

      expect(await eventsOf([good.id])).toBe(0);
      expect(await storedCursor(m.streamKey)).toBeUndefined();
    });

    it("an event with a time that is not a time is refused before anything is written", async () => {
      const m = make();
      await start(m);
      const bad = event(121, 0, { ledgerClosedAt: "yesterday-ish" });

      await expect(m.sink.accept(page([bad], bad.id, null))).rejects.toThrow(/ledgerClosedAt/);

      expect(await eventsOf([bad.id])).toBe(0);
    });
  });

  describe("single writer", () => {
    it("a second instance waits for the stream and processes nothing until the first lets go", async () => {
      const first = make({ streamKey: "test:shared-stream" });
      const second = make({ streamKey: "test:shared-stream" });
      await start(first);

      let resumed = false;
      const waiting = start(second).then((cursor) => {
        resumed = true;
        return cursor;
      });
      await new Promise((resolve) => setTimeout(resolve, 400));

      expect(resumed).toBe(false);
      expect(second.log.logs.warn.map((f) => f["streamKey"])).toEqual(["test:shared-stream"]); // announced once, not on every attempt
      // It has not touched the stream: no connection of its own holds the lock, and it cannot write a page.
      await expect(second.sink.accept(page([], eventId(130), null))).rejects.toBeInstanceOf(StreamLockLostError);
      expect(await storedCursor("test:shared-stream")).toBeUndefined();

      const e = event(131, 0);
      await first.sink.accept(page([e], e.id, null));
      await first.sink.close();

      expect(await waiting).toBe(e.id); // it takes over from where the first stopped
      expect(resumed).toBe(true);
    });

    it("stopping while waiting ends the wait without taking the lock", async () => {
      const holder = make({ streamKey: "test:held-stream" });
      const waiter = make({ streamKey: "test:held-stream" });
      await start(holder);
      const stop = new AbortController();

      const waiting = waiter.sink.resumeCursor(stop.signal).catch((e: unknown) => e);
      await new Promise((resolve) => setTimeout(resolve, 100));
      stop.abort();

      expect(await waiting).toBeInstanceOf(StreamLockAbortedError);
      // The holder still holds it: a third instance has to wait as well.
      const third = make({ streamKey: "test:held-stream" });
      const probe = new AbortController();
      const thirdWait = third.sink.resumeCursor(probe.signal).catch((e: unknown) => e);
      await new Promise((resolve) => setTimeout(resolve, 100));
      probe.abort();
      expect(await thirdWait).toBeInstanceOf(StreamLockAbortedError);
    });

    it("stopping ends the wait at once, not at the next attempt", async () => {
      const holder = make({ streamKey: "test:prompt-stream" });
      const waiter = make({ streamKey: "test:prompt-stream", lockRetryMs: 60_000 });
      await start(holder);
      const stop = new AbortController();
      const waiting = waiter.sink.resumeCursor(stop.signal).catch((e: unknown) => e);
      await new Promise((resolve) => setTimeout(resolve, 100));

      const startedAt = Date.now();
      stop.abort();

      expect(await waiting).toBeInstanceOf(StreamLockAbortedError);
      expect(Date.now() - startedAt).toBeLessThan(1_000);
    });

    it("a lock connection that ends without an error is noticed too", async () => {
      const m = make({ streamKey: "test:ended-stream" });
      await start(m);
      const e = event(160, 0);
      await m.sink.accept(page([e], e.id, null));

      // A clean end of the connection, as a dropped network or a proxy closing it looks from this side: an 'end' event and no 'error'.
      await (m.sink as unknown as { lock: { end(): Promise<void> } }).lock.end();
      await new Promise((resolve) => setTimeout(resolve, 100));

      const next = event(161, 0);
      await expect(m.sink.accept(page([next], next.id, e.id))).rejects.toBeInstanceOf(StreamLockLostError);
      expect(m.log.logs.error.some((f) => f["streamKey"] === "test:ended-stream")).toBe(true);
    });

    it("two streams do not block each other", async () => {
      const a = make({ streamKey: "test:independent-a" });
      const b = make({ streamKey: "test:independent-b" });
      await start(a);
      await expect(start(b)).resolves.toBeNull();
    });

    it("a lock connection the server ends is noticed: the next page is refused, and another instance can take over", async () => {
      const first = make({ streamKey: "test:lost-stream" });
      await start(first);
      const e = event(140, 0);
      await first.sink.accept(page([e], e.id, null));

      const killed = await db.pool.query<{ terminated: boolean }>(
        `SELECT pg_terminate_backend(l.pid) AS terminated
           FROM pg_locks l
          WHERE l.locktype = 'advisory' AND l.granted AND ((l.classid::bigint << 32) | l.objid::bigint) = $1::bigint`,
        [lockKeyOf("test:lost-stream")],
      );
      expect(killed.rows).toEqual([{ terminated: true }]);
      await new Promise((resolve) => setTimeout(resolve, 200));

      const next = event(141, 0);
      await expect(first.sink.accept(page([next], next.id, e.id))).rejects.toBeInstanceOf(StreamLockLostError);
      expect(await eventsOf([next.id])).toBe(0);
      expect(first.log.logs.error.some((f) => f["streamKey"] === "test:lost-stream")).toBe(true);

      const takeover = make({ streamKey: "test:lost-stream" });
      expect(await start(takeover)).toBe(e.id);
    });

    it("close gives the lock back, and closing twice is harmless", async () => {
      const a = make({ streamKey: "test:closed-stream" });
      await start(a);
      await a.sink.close();
      await a.sink.close();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(a.log.logs.error).toEqual([]); // ending the connection on purpose is not reported as a loss

      const b = make({ streamKey: "test:closed-stream" });
      await expect(start(b)).resolves.toBeNull();
    });
  });

  describe("raw_events", () => {
    it("rejects UPDATE, DELETE and TRUNCATE: a stored event is provenance", async () => {
      const m = make();
      await start(m);
      const e = event(200, 0);
      await m.sink.accept(page([e], e.id, null));

      expect((await failure(db.pool.query(`UPDATE raw_events SET value = 'x' WHERE event_id = $1`, [e.id])))?.code).toBe("23000");
      expect((await failure(db.pool.query(`DELETE FROM raw_events WHERE event_id = $1`, [e.id])))?.code).toBe("23000");
      expect((await failure(db.pool.query(`TRUNCATE raw_events CASCADE`)))?.code).toBe("23000");
      expect(await eventsOf([e.id])).toBe(1);
    });

    it("refuses shapes the node never sends", async () => {
      const insert = (overrides: Record<string, unknown>): Promise<unknown> => {
        const row = { id: eventId(300), ledger: 300, tx: TX, contract: CONTRACT, topics: "[]", ...overrides };
        return db.pool.query(
          `INSERT INTO raw_events (network, event_id, ledger, closed_at, tx_hash, contract_id, topics, value)
           VALUES ('testnet', $1, $2, now(), $3, $4, $5::jsonb, 'v')`,
          [row.id, row.ledger, row.tx, row.contract, row.topics],
        );
      };
      expect((await failure(insert({ id: "12-3" })))?.constraint).toBe("raw_events_event_id_format");
      expect((await failure(insert({ ledger: 0 })))?.constraint).toBe("raw_events_ledger_range");
      expect((await failure(insert({ tx: "AB".repeat(32) })))?.constraint).toBe("raw_events_tx_hash_format");
      expect((await failure(insert({ contract: `G${"A".repeat(55)}` })))?.constraint).toBe("raw_events_contract_id_format");
      expect((await failure(insert({ topics: "{}" })))?.constraint).toBe("raw_events_topics_is_array");
      expect(await count("raw_events", `event_id = '${eventId(300)}'`)).toBe(0);
    });

    it("refuses a cursor that is not an event id", async () => {
      const bad = db.pool.query(`INSERT INTO chain_cursors (stream_key, network, cursor, last_ledger) VALUES ('test:bad-cursor', 'testnet', 'nope', 1)`);
      expect((await failure(bad))?.constraint).toBe("chain_cursors_cursor_format");
    });
  });
  describe("recording a gap (I-06)", () => {
    interface GapRow {
      cursor: string;
      last_ledger: number;
      status: string;
      gap_from: number | null;
      gap_to: number | null;
      gap_detected_at: Date | null;
    }
    const row = async (streamKey: string): Promise<GapRow | undefined> =>
      (
        await db.pool.query<GapRow>(`SELECT cursor, last_ledger, status, gap_from, gap_to, gap_detected_at FROM chain_cursors WHERE stream_key = $1`, [
          streamKey,
        ])
      ).rows[0];

    async function streamAt(ledger: number): Promise<Made> {
      const made = make();
      await start(made);
      await made.sink.accept(page([event(ledger)], eventId(ledger), null));
      return made;
    }

    it("marks the stream as stopped at a gap and leaves the cursor and the events where they were", async () => {
      const made = await streamAt(10);
      expect((await row(made.streamKey))?.status).toBe("running");

      await made.sink.recordGap({ cursor: eventId(10), from: 10, nodeOldestLedger: 5_000 });

      expect(await row(made.streamKey)).toMatchObject({ cursor: eventId(10), last_ledger: 10, status: "gap", gap_from: 10, gap_to: 5_000 });
      expect((await row(made.streamKey))?.gap_detected_at).toBeInstanceOf(Date);
      expect(await eventsOf([eventId(10)])).toBe(1);
    });

    it("keeps the node's window start unknown when the node did not say", async () => {
      const made = await streamAt(11);
      await made.sink.recordGap({ cursor: eventId(11), from: 11, nodeOldestLedger: null });
      expect(await row(made.streamKey)).toMatchObject({ status: "gap", gap_from: 11, gap_to: null });
    });

    it("can record the same gap again", async () => {
      const made = await streamAt(12);
      await made.sink.recordGap({ cursor: eventId(12), from: 12, nodeOldestLedger: 5_000 });
      await made.sink.recordGap({ cursor: eventId(12), from: 12, nodeOldestLedger: 5_100 });
      expect(await row(made.streamKey)).toMatchObject({ status: "gap", gap_to: 5_100 });
    });

    it("clears the gap when the next page applies: the node served what the stream needed", async () => {
      const made = await streamAt(13);
      await made.sink.recordGap({ cursor: eventId(13), from: 13, nodeOldestLedger: 5_000 });

      await made.sink.accept(page([event(14)], eventId(14), eventId(13)));

      expect(await row(made.streamKey)).toMatchObject({ cursor: eventId(14), status: "running", gap_from: null, gap_to: null, gap_detected_at: null });
    });

    it("writes nothing when the stored cursor is no longer the one the gap was found at, and says so", async () => {
      const made = await streamAt(15);
      await made.sink.accept(page([event(16)], eventId(16), eventId(15)));

      await made.sink.recordGap({ cursor: eventId(15), from: 15, nodeOldestLedger: 5_000 });

      expect(await row(made.streamKey)).toMatchObject({ cursor: eventId(16), status: "running" });
      expect(made.log.logs.messages).toContain("the gap was not recorded: the stored cursor is not the one it was found at");
    });

    it("refuses when this instance does not hold the stream lock", async () => {
      const made = make();
      await expect(made.sink.recordGap({ cursor: eventId(20), from: 20, nodeOldestLedger: 5_000 })).rejects.toBeInstanceOf(StreamLockLostError);
    });

    it("keeps a stream in a gap and a stream that runs apart: the database refuses a half-described state", async () => {
      const insert = (columns: string, values: string): Promise<unknown> =>
        db.pool.query(
          `INSERT INTO chain_cursors (stream_key, network, cursor, last_ledger, ${columns}) VALUES ('test:gap-check-${streamCounter++}', 'testnet', '${eventId(30)}', 30, ${values})`,
        );
      expect((await failure(insert("status", "'gap'")))?.constraint).toBe("chain_cursors_gap_state");
      expect((await failure(insert("status, gap_from", "'running', 30")))?.constraint).toBe("chain_cursors_gap_state");
      expect((await failure(insert("status, gap_from, gap_detected_at", "'running', 30, now()")))?.constraint).toBe("chain_cursors_gap_state");
      expect((await failure(insert("status, gap_from, gap_to, gap_detected_at", "'gap', 30, 30, now()")))?.constraint).toBe("chain_cursors_gap_ledgers");
      expect((await failure(insert("status, gap_from, gap_to, gap_detected_at", "'gap', 30, 20, now()")))?.constraint).toBe("chain_cursors_gap_ledgers");
      await insert("status, gap_from, gap_to, gap_detected_at", "'gap', 30, 31, now()");
      await insert("status, gap_from, gap_detected_at", "'gap', 30, now()"); // the node's window start may be unknown
    });
  });
});
