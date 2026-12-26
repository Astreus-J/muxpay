import { StrKey } from "@stellar/stellar-sdk";
import {
  RpcAbortedError,
  RpcLimitError,
  RpcOutOfRangeError,
  RpcRequestError,
  RpcUnavailableError,
  SacFilterError,
  type CallOptions,
  type EndpointStatus,
  type GetEventsRequest,
  type GetEventsResponse,
  type GetHealthResponse,
  type RpcContractEvent,
} from "@muxpay/stellar";
import { describe, expect, it } from "vitest";
import { CursorConflictError, IndexerFatalError, StreamLockAbortedError, StreamLockLostError } from "./stream-errors.js";
import {
  IndexerLoop,
  type AssetRegistry,
  type EventPage,
  type EventSource,
  type IndexerLogger,
  type IndexerSettings,
  type PageSink,
  type StreamGap,
} from "./indexer-loop.js";

// ---------------------------------------------------------------------------------------------------------
// A chain in memory that answers like the public nodes measured in R-03 (VF-27 to VF-29): event ids are
// `<19-digit TOID>-<10-digit index>`, the cursor of a full page is its last id, the cursor of a short page is the end
// of the scanned span (so an empty page still moves it), one call scans at most 10,000 ledgers, a cursor cannot be
// combined with a ledger range, and a start outside the retention window is `-32600`. Everything is synthetic.
// ---------------------------------------------------------------------------------------------------------

const toid = (ledger: number): string => (BigInt(ledger) << 32n).toString().padStart(19, "0");
const idOf = (ledger: number, index: number): string => `${toid(ledger)}-${index.toString().padStart(10, "0")}`;
const contract = (n: number): string => StrKey.encodeContract(Buffer.from([n, ...new Array<number>(31).fill(9)]));

const A = contract(1);
const B = contract(2);

function eventAt(ledger: number, index: number, contractId = A): RpcContractEvent {
  return {
    id: idOf(ledger, index),
    type: "contract",
    ledger,
    ledgerClosedAt: "2026-12-18T00:00:00Z",
    contractId,
    txHash: `${ledger.toString(16).padStart(8, "0")}${index.toString(16).padStart(2, "0")}`.padEnd(64, "0"),
    topic: ["AAAADwAAAAh0cmFuc2Zlcg=="],
    value: "AAAACgAAAAAAAAAAAAAAAAAAAAE=",
  };
}

interface Call {
  method: "getEvents" | "getHealth";
  request?: GetEventsRequest;
  signal?: AbortSignal;
}

class SimNode implements EventSource {
  readonly calls: Call[] = [];
  /** Errors to throw on the next `getEvents` calls, in order. */
  readonly failures: Error[] = [];
  /** Called inside `getEvents`, before it answers. */
  onGetEvents: ((call: Call) => Promise<void> | void) | undefined;
  maxScan = 10_000;
  /** A scan of more ledgers than this is refused with -32001, as the public mainnet RPC does (VF-29). */
  heavy: number | undefined;
  /** A node that never refuses a ledger behind its window: it answers from the oldest one it has, without an error. */
  lax = false;
  /** What `endpointStatus` reports, as `RpcClient` does. */
  endpoints: EndpointStatus[] = [];

  constructor(
    public tip: number,
    public events: RpcContractEvent[] = [],
    public oldest = 2,
  ) {}

  get requests(): GetEventsRequest[] {
    return this.calls.flatMap((c) => (c.request === undefined ? [] : [c.request]));
  }

  endpointStatus(): EndpointStatus[] {
    return this.endpoints;
  }

  getHealth(options?: CallOptions): Promise<GetHealthResponse> {
    this.calls.push({ method: "getHealth", ...(options?.signal === undefined ? {} : { signal: options.signal }) });
    return Promise.resolve({ status: "healthy", latestLedger: this.tip, oldestLedger: this.oldest, ledgerRetentionWindow: this.tip - this.oldest + 1 });
  }

  async getEvents(request: GetEventsRequest, options?: CallOptions): Promise<GetEventsResponse> {
    const call: Call = { method: "getEvents", request, ...(options?.signal === undefined ? {} : { signal: options.signal }) };
    this.calls.push(call);
    await this.onGetEvents?.(call);
    if (options?.signal?.aborted === true) throw new RpcAbortedError();
    const failure = this.failures.shift();
    if (failure !== undefined) throw failure;

    if (request.cursor !== undefined && (request.startLedger !== undefined || request.endLedger !== undefined)) {
      throw new RpcRequestError("A cursor cannot be combined with startLedger or endLedger.");
    }
    const ids = new Set(request.filters.flatMap((f) => f.contractIds ?? []));
    const limit = request.limit ?? 100;
    // `after`: the first position to read, as an id; events strictly after the cursor, or from the start ledger on.
    const from = request.cursor !== undefined ? ledgerOf(request.cursor) : (request.startLedger ?? 0);
    if ((!this.lax && from < this.oldest) || from > this.tip) throw new RpcOutOfRangeError(this.oldest, this.tip, "0:http://node");
    const firstServed = Math.max(from, this.oldest);
    const bound = request.endLedger === undefined ? Number.POSITIVE_INFINITY : request.endLedger - 1; // endLedger is exclusive
    const lastScanned = Math.min(this.tip, from + this.maxScan - 1, bound);
    if (this.heavy !== undefined && lastScanned - from + 1 > this.heavy) throw new RpcLimitError("0:http://node");
    const pool = this.events
      .filter((e) => ids.has(e.contractId) && e.ledger >= firstServed && e.ledger <= lastScanned && (request.cursor === undefined || e.id > request.cursor))
      .sort((a, b) => (a.id < b.id ? -1 : 1));
    const page = pool.slice(0, limit);
    const full = pool.length > limit || page.length === limit;
    const last = page[page.length - 1];
    const cursor = full && last !== undefined ? last.id : `${toid(lastScanned)}-4294967295`;
    return { events: page, cursor, latestLedger: this.tip, oldestLedger: this.oldest };
  }
}

const ledgerOf = (id: string): number => Number(BigInt(id.slice(0, 19)) >> 32n);

class ListRegistry implements AssetRegistry {
  calls = 0;
  failures: Error[] = [];
  constructor(public ids: string[]) {}
  listSacContractIds(): Promise<string[]> {
    this.calls += 1;
    const failure = this.failures.shift();
    return failure === undefined ? Promise.resolve([...this.ids]) : Promise.reject(failure);
  }
}

class RecordingSink implements PageSink {
  readonly pages: EventPage[] = [];
  /** The cursor `resumeCursor` returns. */
  stored: string | null = null;
  resumed = 0;
  failures: Error[] = [];
  /** Runs while a page is being accepted, before it counts as applied. */
  during: ((page: EventPage) => Promise<void> | void) | undefined;

  /** Gaps the loop told the sink about, and errors to fail the next calls with. */
  gaps: StreamGap[] = [];
  recordGapFailures: Error[] = [];

  recordGap(gap: StreamGap): Promise<void> {
    const failure = this.recordGapFailures.shift();
    if (failure !== undefined) return Promise.reject(failure);
    this.gaps.push(gap);
    return Promise.resolve();
  }

  /** The signal the loop passed to the last `resumeCursor`. */
  resumeSignal: AbortSignal | undefined;
  /** Replaces `resumeCursor` for a test that needs it to wait or to fail. */
  resumeWith: ((signal: AbortSignal) => Promise<string | null>) | undefined;

  resumeCursor(signal: AbortSignal): Promise<string | null> {
    this.resumed += 1;
    this.resumeSignal = signal;
    return this.resumeWith?.(signal) ?? Promise.resolve(this.stored);
  }

  async accept(page: EventPage): Promise<void> {
    await this.during?.(page);
    const failure = this.failures.shift();
    if (failure !== undefined) throw failure;
    this.pages.push(page);
    this.stored = page.cursor;
  }

  get events(): RpcContractEvent[] {
    return this.pages.flatMap((p) => p.events);
  }
}

interface LogLine {
  level: "debug" | "info" | "warn" | "error";
  fields: Record<string, unknown>;
  message: string;
}

class Logs implements IndexerLogger {
  readonly lines: LogLine[] = [];
  debug = (fields: Record<string, unknown>, message: string): void => void this.lines.push({ level: "debug", fields, message });
  info = (fields: Record<string, unknown>, message: string): void => void this.lines.push({ level: "info", fields, message });
  warn = (fields: Record<string, unknown>, message: string): void => void this.lines.push({ level: "warn", fields, message });
  error = (fields: Record<string, unknown>, message: string): void => void this.lines.push({ level: "error", fields, message });
  of(level: LogLine["level"]): LogLine[] {
    return this.lines.filter((l) => l.level === level);
  }
}

interface Harness {
  node: SimNode;
  registry: ListRegistry;
  sink: RecordingSink;
  logs: Logs;
  loop: IndexerLoop;
  /** Durations the loop asked to sleep, in order. */
  sleeps: number[];
  /** Runs at every sleep; stop the loop from here to end a test. */
  onSleep: { current: (ms: number, count: number) => Promise<void> | void };
  /** The value `random()` returns. */
  random: { current: number };
}

function harness(options: { tip?: number; events?: RpcContractEvent[]; ids?: string[]; settings?: Partial<IndexerSettings> } = {}): Harness {
  const node = new SimNode(options.tip ?? 100, options.events ?? []);
  const registry = new ListRegistry(options.ids ?? [A]);
  const sink = new RecordingSink();
  const logs = new Logs();
  const sleeps: number[] = [];
  const onSleep: Harness["onSleep"] = { current: () => undefined };
  const random = { current: 0 };
  const settings: IndexerSettings = { pageLimit: 1000, pollIntervalMs: 2000, startLedger: 2, ...options.settings };
  const loop = new IndexerLoop(node, registry, sink, settings, logs, {
    random: () => random.current,
    sleep: async (ms, signal) => {
      sleeps.push(ms);
      await onSleep.current(ms, sleeps.length);
      // a real sleep ends early on abort; the fake ends at once, and yields so awaiting code runs in between
      if (!signal.aborted) await new Promise((resolve) => setImmediate(resolve));
    },
  });
  return { node, registry, sink, logs, loop, sleeps, onSleep, random };
}

/** Runs until the loop has slept `times` times, then stops it. */
async function runUntilSleeps(h: Harness, times: number): Promise<void> {
  h.onSleep.current = (_ms, count) => {
    if (count >= times) void h.loop.stop();
  };
  await h.loop.run();
}

// ---------------------------------------------------------------------------------------------------------

describe("paging", () => {
  it("pages through a multi-page result in order and hands every event to the processing step once", async () => {
    const events = Array.from({ length: 2_500 }, (_, i) => eventAt(10 + Math.floor(i / 5), i % 5));
    const h = harness({ tip: 600, events });

    await runUntilSleeps(h, 1);

    expect(h.sink.pages.map((p) => p.events.length)).toEqual([1000, 1000, 500]);
    expect(h.sink.events.map((e) => e.id)).toEqual(events.map((e) => e.id));
    expect(new Set(h.sink.events.map((e) => e.id)).size).toBe(2_500);
    // it asked once more only to learn that nothing else was there? No: the short last page ends at the tip.
    expect(h.node.requests).toHaveLength(3);
    expect(h.sleeps).toHaveLength(1);
  });

  it("chains the pages: each starts from the cursor of the one before, and the first has no previous cursor", async () => {
    const events = Array.from({ length: 2_500 }, (_, i) => eventAt(10 + Math.floor(i / 5), i % 5));
    const h = harness({ tip: 600, events });

    await runUntilSleeps(h, 1);

    const pages = h.sink.pages;
    expect(pages[0]?.previousCursor).toBeNull();
    expect(pages[1]?.previousCursor).toBe(pages[0]?.cursor);
    expect(pages[2]?.previousCursor).toBe(pages[1]?.cursor);
    expect(h.node.requests[1]?.cursor).toBe(pages[0]?.cursor);
    expect(h.node.requests[2]?.cursor).toBe(pages[1]?.cursor);
  });

  it("starts a new stream at the configured ledger, then resumes with the cursor alone", async () => {
    const h = harness({ tip: 600, events: [eventAt(50, 0), eventAt(51, 0)], settings: { startLedger: 40 } });

    await runUntilSleeps(h, 1);

    const [first, second] = h.node.requests;
    expect(first).toMatchObject({ startLedger: 40, limit: 1000 });
    expect(first?.cursor).toBeUndefined();
    expect(h.node.calls.some((c) => c.method === "getHealth")).toBe(false);
    expect(second).toBeUndefined();
    for (const request of h.node.requests.slice(1)) {
      expect(request.startLedger).toBeUndefined();
      expect(request.endLedger).toBeUndefined();
    }
  });

  it("never combines the cursor with a ledger range on any later request", async () => {
    const h = harness({ tip: 25_000, events: [eventAt(5, 0)], settings: { startLedger: 2 } });

    await runUntilSleeps(h, 1);

    expect(h.node.requests.length).toBeGreaterThan(2);
    for (const request of h.node.requests.slice(1)) {
      expect(request.cursor).toBeDefined();
      expect(request.startLedger).toBeUndefined();
      expect(request.endLedger).toBeUndefined();
    }
  });

  it("starts at the node's latest ledger when no start ledger is configured", async () => {
    const h = harness({ tip: 777, events: [eventAt(700, 0), eventAt(777, 0)], settings: { startLedger: undefined } });

    await runUntilSleeps(h, 1);

    expect(h.node.calls.filter((c) => c.method === "getHealth")).toHaveLength(1);
    expect(h.node.requests[0]?.startLedger).toBe(777);
    expect(h.sink.events.map((e) => e.ledger)).toEqual([777]);
  });

  it("resumes from the cursor the processing step stored, without asking the node for its tip", async () => {
    const events = [eventAt(10, 0), eventAt(11, 0), eventAt(12, 0)];
    const h = harness({ tip: 100, events });
    h.sink.stored = events[0]?.id ?? "";

    await runUntilSleeps(h, 1);

    expect(h.sink.resumed).toBe(1);
    expect(h.node.calls.some((c) => c.method === "getHealth")).toBe(false);
    expect(h.node.requests[0]).toMatchObject({ cursor: events[0]?.id });
    expect(h.sink.events.map((e) => e.id)).toEqual([events[1]?.id, events[2]?.id]);
  });

  it("keeps going through empty pages until the cursor reaches the tip, without sleeping in between (VF-28)", async () => {
    const h = harness({ tip: 35_000, events: [eventAt(100, 0), eventAt(34_990, 0)], settings: { startLedger: 2 } });

    await runUntilSleeps(h, 1);

    // 2..10001, 10002..20001, 20002..30001, 30002..35000: four calls, three of them with no events at their end
    expect(h.node.requests).toHaveLength(4);
    expect(h.sink.pages.map((p) => p.events.length)).toEqual([1, 0, 0, 1]);
    expect(h.sink.events.map((e) => e.ledger)).toEqual([100, 34_990]);
    expect(h.sleeps).toHaveLength(1);
    expect(h.sink.pages.at(-1)?.cursor.startsWith(toid(35_000))).toBe(true);
  });

  it("hands over an empty page too, so the cursor is checkpointed (VF-28)", async () => {
    const h = harness({ tip: 100, events: [] });
    h.sink.stored = idOf(5, 0);

    await runUntilSleeps(h, 1);

    expect(h.sink.pages).toHaveLength(1);
    expect(h.sink.pages[0]?.events).toEqual([]);
    expect(ledgerOf(h.sink.pages[0]?.cursor ?? "")).toBe(100);
  });

  it("treats a full page as a sign of more and a short page at the tip as caught up", async () => {
    const events = Array.from({ length: 3 }, (_, i) => eventAt(10, i));
    const h = harness({ tip: 100, events, settings: { pageLimit: 3 } });

    await runUntilSleeps(h, 1);

    // the first page is exactly full, so the loop asks again; the second is empty and at the tip
    expect(h.sink.pages.map((p) => p.events.length)).toEqual([3, 0]);
    expect(h.sleeps).toHaveLength(1);
  });

  it("asks again after a full page that ends in the tip ledger, because more events of that ledger may follow", async () => {
    const events = Array.from({ length: 3 }, (_, i) => eventAt(100, i));
    const h = harness({ tip: 100, events, settings: { pageLimit: 3 } });

    await runUntilSleeps(h, 1);

    expect(h.node.requests).toHaveLength(2);
    expect(h.sink.pages.map((p) => p.events.length)).toEqual([3, 0]);
  });

  it("does not spin on a cursor that stopped moving before the tip", async () => {
    const h = harness({ tip: 1_000 });
    const stuck = idOf(5, 4294967295);
    h.sink.stored = stuck;
    h.node.getEvents = (request) => Promise.resolve({ events: [], cursor: request.cursor ?? stuck, latestLedger: 1_000, oldestLedger: 2 });

    await runUntilSleeps(h, 2);

    // one request per poll, not a burst: every request is followed by a sleep
    expect(h.sink.pages.length).toBe(2);
    expect(h.sleeps).toHaveLength(2);
  });

  it("does not spin on a cursor it cannot read", async () => {
    const h = harness({ tip: 1_000 });
    h.sink.stored = "opaque-cursor";
    h.node.getEvents = () => Promise.resolve({ events: [], cursor: "opaque-cursor-2", latestLedger: 1_000, oldestLedger: 2 });

    await runUntilSleeps(h, 2);

    expect(h.sink.pages.length).toBe(2);
    expect(h.sleeps).toHaveLength(2);
  });

  it("picks up events that arrive after it caught up", async () => {
    const h = harness({ tip: 100, events: [eventAt(90, 0)] });
    h.sink.stored = idOf(80, 0);
    h.onSleep.current = (_ms, count) => {
      if (count === 1) {
        h.node.tip = 110;
        h.node.events.push(eventAt(105, 0));
      }
      if (count === 2) void h.loop.stop();
    };

    await h.loop.run();

    expect(h.sink.events.map((e) => e.ledger)).toEqual([90, 105]);
  });

  it("sends the limit from the settings", async () => {
    const h = harness({ tip: 100, settings: { pageLimit: 250 } });
    await runUntilSleeps(h, 1);
    expect(h.node.requests.every((r) => r.limit === 250)).toBe(true);
  });
});

describe("polling", () => {
  it("sleeps the poll interval stretched by up to 20% when caught up", async () => {
    for (const [random, expected] of [
      [0, 2000],
      [0.5, 2200],
      [0.99, 2396],
    ] as const) {
      const h = harness({ tip: 100 });
      h.random.current = random;
      await runUntilSleeps(h, 1);
      expect(h.sleeps[0]).toBeCloseTo(expected, 6);
    }
  });

  it("does not sleep while pages are waiting", async () => {
    const events = Array.from({ length: 30 }, (_, i) => eventAt(10, i));
    const h = harness({ tip: 100, events, settings: { pageLimit: 10 } });
    await runUntilSleeps(h, 1);
    // 10, 10, 10 and an empty one: four pages, one sleep, at the end
    expect(h.sink.pages).toHaveLength(4);
    expect(h.sleeps).toHaveLength(1);
  });

  it("reports catching up while pages wait and caught up at the tip", async () => {
    const events = Array.from({ length: 30 }, (_, i) => eventAt(10, i));
    const h = harness({ tip: 100, events, settings: { pageLimit: 10 } });
    const seen: string[] = [];
    h.sink.during = () => void seen.push(h.loop.status().state);

    await runUntilSleeps(h, 1);

    expect(h.loop.status()).toMatchObject({ state: "stopped", latestLedger: 100, consecutiveFailures: 0 });
    expect(h.logs.of("info").some((l) => l.fields["to"] === "catching_up")).toBe(true);
    expect(h.logs.of("info").some((l) => l.fields["to"] === "caught_up")).toBe(true);
  });
});

describe("the registry", () => {
  it("is read again every cycle and every request uses the set read for it", async () => {
    const events = [eventAt(10, 0, A), eventAt(11, 0, B), eventAt(12, 0, B)];
    const h = harness({ tip: 100, events, ids: [A], settings: { pageLimit: 1, startLedger: 2 } });
    h.sink.during = (page) => {
      if (page.previousCursor === null) h.registry.ids = [B, A, B];
    };

    await runUntilSleeps(h, 1);

    const sets = h.node.requests.map((r) => r.filters.flatMap((f) => f.contractIds ?? []).sort());
    expect(sets[0]).toEqual([A]);
    expect(sets[1]).toEqual([A, B].sort());
    expect(h.sink.pages[0]?.contractIds).toEqual([A]);
    expect(h.sink.pages[1]?.contractIds).toEqual([A, B].sort());
    expect(h.registry.calls).toBe(h.node.requests.length);
    expect(h.sink.events.map((e) => e.ledger)).toEqual([10, 11, 12]);
  });

  it("asks for transfer, mint, burn and clawback of the registered contracts, at most five contracts per filter", async () => {
    const ids = Array.from({ length: 12 }, (_, i) => contract(i + 1));
    const h = harness({ tip: 100, ids });
    await runUntilSleeps(h, 1);
    const filters = h.node.requests[0]?.filters ?? [];
    expect(filters.map((f) => f.contractIds?.length)).toEqual([5, 5, 2]);
    expect(filters.every((f) => f.topics?.length === 4)).toBe(true);
  });

  it("does nothing while no asset is registered: no request, no cursor change", async () => {
    const h = harness({ tip: 100, ids: [] });
    h.sink.stored = idOf(5, 0);

    await runUntilSleeps(h, 3);

    expect(h.node.calls).toEqual([]);
    expect(h.sink.pages).toEqual([]);
    expect(h.sleeps).toHaveLength(3);
  });

  it("starts as soon as an asset is registered", async () => {
    const h = harness({ tip: 100, ids: [], events: [eventAt(100, 0)] });
    h.onSleep.current = (_ms, count) => {
      if (count === 1) h.registry.ids = [A];
      if (count === 2) void h.loop.stop();
    };

    await h.loop.run();

    expect(h.sink.events.map((e) => e.ledger)).toEqual([100]);
  });

  it("stops with an error when the registry does not fit one request, before asking the node", async () => {
    const h = harness({ ids: Array.from({ length: 26 }, (_, i) => contract(i + 1)) });

    await expect(h.loop.run()).rejects.toBeInstanceOf(SacFilterError);

    expect(h.node.calls).toEqual([]);
    expect(h.loop.status().state).toBe("failed");
    expect(h.logs.of("error")[0]?.fields["reason"]).toBe("too_many_contracts");
  });

  it("stops with an error on a registry row that is not a contract address", async () => {
    const h = harness({ ids: [A, "GNOTACONTRACT"] });
    await expect(h.loop.run()).rejects.toMatchObject({ reason: "invalid_contract_id" });
    expect(h.node.calls).toEqual([]);
  });
});

describe("the sink's lock and its fatal errors", () => {
  /** Resolves when the signal aborts, as a sink waiting for a lock another instance holds does. */
  const waitsForLock = (signal: AbortSignal): Promise<string | null> =>
    new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new StreamLockAbortedError()), { once: true }));

  it("passes the loop's stop signal to the sink, which gets to give up a wait when the loop is stopped", async () => {
    const h = harness();
    h.sink.resumeWith = waitsForLock;
    const running = h.loop.run();
    await new Promise((resolve) => setImmediate(resolve));
    expect(h.node.calls).toEqual([]); // nothing is read while the lock is not held
    expect(h.sink.resumeSignal?.aborted).toBe(false);

    await h.loop.stop();
    await running;

    expect(h.sink.resumeSignal?.aborted).toBe(true);
    expect(h.loop.status().state).toBe("stopped");
    expect(h.logs.of("error")).toEqual([]); // a wait ended by the stop is not a failure
    expect(h.node.calls).toEqual([]);
  });

  it("a wait for the lock that ends while the loop was not asked to stop is a failure like any other: retried", async () => {
    const h = harness();
    let tries = 0;
    h.sink.resumeWith = (): Promise<string | null> => (++tries === 1 ? Promise.reject(new StreamLockAbortedError()) : Promise.resolve(null));

    await runUntilSleeps(h, 2);

    expect(tries).toBe(2);
    expect(h.sink.pages.length).toBeGreaterThan(0);
  });

  it("a connection error while taking the lock is retried with the backoff, and nothing is read meanwhile", async () => {
    const h = harness();
    let tries = 0;
    h.sink.resumeWith = (): Promise<string | null> => (++tries <= 2 ? Promise.reject(new Error("connect ECONNREFUSED")) : Promise.resolve(null));

    await runUntilSleeps(h, 3);

    expect(tries).toBe(3);
    expect(h.logs.of("error").map((l) => l.fields["kind"])).toEqual(["other", "other"]);
    expect(h.sink.pages.length).toBeGreaterThan(0);
  });

  const fatal: [string, () => IndexerFatalError][] = [
    ["the stream lock is lost", () => new StreamLockLostError("stellar:testnet:sac-events")],
    ["another writer moved the cursor", () => new CursorConflictError("stellar:testnet:sac-events", null)],
  ];

  it.each(fatal)("ends the loop with the error, without retrying, when %s", async (_name, makeError) => {
    const h = harness({ events: [eventAt(10, 0)] });
    const error = makeError();
    h.sink.failures = [error];

    await expect(h.loop.run()).rejects.toBe(error);

    expect(h.loop.status().state).toBe("failed");
    expect(h.sleeps).toEqual([]); // no wait, no second attempt
    expect(h.node.requests).toHaveLength(1);
    expect(h.logs.of("error")).toHaveLength(1);
    expect(h.logs.of("error")[0]?.fields["kind"]).toBe(error.name);
  });

  it("a fatal error from the sink's first call also ends the loop before anything is read", async () => {
    const h = harness();
    h.sink.resumeWith = (): Promise<string | null> => Promise.reject(new StreamLockLostError("stellar:testnet:sac-events"));

    await expect(h.loop.run()).rejects.toBeInstanceOf(StreamLockLostError);

    expect(h.node.calls).toEqual([]);
  });
});

describe("failures", () => {
  const transient: [string, () => unknown][] = [
    ["the node is unavailable", () => new RpcUnavailableError(4, "timeout", ["0:http://node"])],
    ["the node rejects the request", () => new RpcRequestError("rejected", { httpStatus: 403, endpoint: "0:http://node" })],
  ];

  it.each(transient)("keeps the cursor and reads the same page again when %s", async (_name, makeError) => {
    const events = Array.from({ length: 30 }, (_, i) => eventAt(10, i));
    const h = harness({ tip: 100, events, settings: { pageLimit: 10 } });
    let left = 2; // the request for the second page fails twice
    h.node.onGetEvents = (call) => {
      if (call.request?.cursor !== undefined && left > 0) {
        left -= 1;
        throw makeError();
      }
    };

    await runUntilSleeps(h, 3);

    expect(h.sink.events.map((e) => e.id)).toEqual(events.map((e) => e.id));
    const secondPageRequests = h.node.requests.filter((r) => r.cursor === h.sink.pages[0]?.cursor);
    expect(secondPageRequests).toHaveLength(3); // two failures and the success, all from the same cursor
    expect(h.sink.pages[1]?.previousCursor).toBe(h.sink.pages[0]?.cursor);
    expect(h.logs.of("error")).toHaveLength(2);
  });

  it("reads the same page again when the processing step fails, and never loses or repeats an event", async () => {
    const events = Array.from({ length: 30 }, (_, i) => eventAt(10, i));
    const h = harness({ tip: 100, events, settings: { pageLimit: 10 } });
    let armed = true;
    h.sink.during = (page) => {
      if (page.previousCursor !== null && armed) {
        armed = false;
        throw new Error("deadlock detected");
      }
    };

    await runUntilSleeps(h, 2);

    expect(h.sink.events.map((e) => e.id)).toEqual(events.map((e) => e.id));
    expect(h.sink.pages[1]?.previousCursor).toBe(h.sink.pages[0]?.cursor);
    expect(h.logs.of("error")).toHaveLength(1);
    expect(h.logs.of("error")[0]?.fields).toMatchObject({ kind: "other", failures: 1 });
  });

  it("retries when the registry cannot be read, and when the first call to the node fails", async () => {
    const h = harness({ tip: 100, events: [eventAt(100, 0)] });
    h.registry.failures = [new Error("connection refused")];
    h.node.failures.push(new RpcUnavailableError(4, "network", ["0:http://node"]));

    await runUntilSleeps(h, 3);

    expect(h.sink.events.map((e) => e.ledger)).toEqual([100]);
    expect(h.logs.of("error")).toHaveLength(2);
  });

  it("retries when the node's tip cannot be read on the first run", async () => {
    const h = harness({ tip: 100, events: [eventAt(100, 0)] });
    let failed = false;
    const health = h.node.getHealth.bind(h.node);
    h.node.getHealth = (options) => {
      if (failed) return health(options);
      failed = true;
      return Promise.reject(new RpcUnavailableError(4, "timeout", ["0:http://node"]));
    };

    await runUntilSleeps(h, 2);

    expect(h.sink.events.map((e) => e.ledger)).toEqual([100]);
  });

  it("waits longer after each failure, from 1 s up to 30 s, and starts over after a success", async () => {
    const h = harness({ tip: 100, events: [eventAt(100, 0)] });
    h.random.current = 1; // the top of each step
    for (let i = 0; i < 8; i++) h.node.failures.push(new RpcUnavailableError(4, "timeout", ["0:http://node"]));

    await runUntilSleeps(h, 9);

    expect(h.sleeps.slice(0, 8)).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
    expect(h.sleeps[8]).toBe(2400); // caught up: the poll interval, not a backoff
    expect(h.loop.status().consecutiveFailures).toBe(0);
  });

  it("randomises the wait between half of the step and the whole step", async () => {
    for (const [random, expected] of [
      [0, 500],
      [0.5, 750],
      [1, 1000],
    ] as const) {
      const h = harness({ tip: 100 });
      h.random.current = random;
      h.node.failures.push(new RpcUnavailableError(4, "timeout", ["0:http://node"]));
      await runUntilSleeps(h, 1);
      expect(h.sleeps[0]).toBeCloseTo(expected, 6);
    }
  });

  it("honours a custom backoff", async () => {
    const h = harness({ tip: 100, settings: { errorBackoff: { baseMs: 100, maxMs: 300 } } });
    h.random.current = 1;
    for (let i = 0; i < 4; i++) h.node.failures.push(new RpcUnavailableError(4, "timeout", ["0:http://node"]));
    await runUntilSleeps(h, 4);
    expect(h.sleeps).toEqual([100, 200, 300, 300]);
  });

  it("refuses a page whose cursor is behind the one it asked to resume from", async () => {
    const h = harness({ tip: 100 });
    h.sink.stored = idOf(50, 0);
    let first = true;
    h.node.getEvents = () => {
      const cursor = first ? idOf(40, 0) : idOf(100, 4294967295);
      first = false;
      return Promise.resolve({ events: [eventAt(41, 0)], cursor, latestLedger: 100, oldestLedger: 2 });
    };

    await runUntilSleeps(h, 2);

    expect(h.sink.pages).toHaveLength(1); // the regressing page was never applied
    expect(h.sink.pages[0]?.cursor).toBe(idOf(100, 4294967295));
    expect(h.logs.of("error")[0]?.fields).toMatchObject({ kind: "cursor_regression" });
  });

  it("accepts a page whose cursor equals the one it asked to resume from", async () => {
    const h = harness({ tip: 100 });
    h.sink.stored = idOf(100, 4294967295);
    await runUntilSleeps(h, 1);
    expect(h.sink.pages).toHaveLength(1);
    expect(h.logs.of("error")).toEqual([]);
  });

  it("logs a short message for a processing error, never more than a few hundred characters", async () => {
    const h = harness({ tip: 100 });
    h.sink.failures = [new Error(`insert failed ${"x".repeat(5_000)}`)];
    await runUntilSleeps(h, 2);
    const detail = String(h.logs.of("error")[0]?.fields["error"]);
    expect(detail.startsWith("Error: insert failed")).toBe(true);
    expect(detail.length).toBeLessThanOrEqual(300);
  });

  it("counts consecutive failures and resets them on success", async () => {
    const h = harness({ tip: 100 });
    h.node.failures.push(new RpcUnavailableError(4, "timeout", ["0:http://node"]), new RpcUnavailableError(4, "timeout", ["0:http://node"]));
    const counts: number[] = [];
    h.onSleep.current = (_ms, count) => {
      counts.push(h.loop.status().consecutiveFailures);
      if (count === 3) void h.loop.stop();
    };
    await h.loop.run();
    expect(counts).toEqual([1, 2, 0]);
  });
});

describe("shutdown", () => {
  it("ends at once when stopped while waiting for the next poll, without another request", async () => {
    const h = harness({ tip: 100 });
    h.onSleep.current = () => {
      void h.loop.stop();
    };

    await h.loop.run();

    expect(h.node.requests).toHaveLength(1);
    expect(h.loop.status().state).toBe("stopped");
  });

  it("finishes the page being applied before it exits, and the cursor moves with it", async () => {
    const events = Array.from({ length: 30 }, (_, i) => eventAt(10, i));
    const h = harness({ tip: 100, events, settings: { pageLimit: 10 } });
    const release = deferred();
    const applying = deferred();
    h.sink.during = async (page) => {
      if (page.previousCursor === null) return;
      applying.resolve();
      await release.promise;
    };

    const running = h.loop.run();
    await applying.promise; // the second page is inside accept()
    let stopped = false;
    const stopping = h.loop.stop().then(() => (stopped = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stopped).toBe(false); // stop waits for the page

    release.resolve();
    await Promise.all([running, stopping]);

    expect(h.sink.pages).toHaveLength(2);
    expect(h.sink.events.map((e) => e.id)).toEqual(events.slice(0, 20).map((e) => e.id));
    expect(h.loop.status()).toMatchObject({ state: "stopped", cursor: h.sink.pages[1]?.cursor });
    expect(h.node.requests).toHaveLength(2); // nothing was requested after stop
  });

  it("abandons a request still on its way: nothing is applied and the cursor stays", async () => {
    const h = harness({ tip: 100, events: [eventAt(90, 0)] });
    h.sink.stored = idOf(80, 0);
    const inFlight = deferred();
    h.node.onGetEvents = async (call) => {
      inFlight.resolve();
      await new Promise<void>((resolve) => call.signal?.addEventListener("abort", () => resolve(), { once: true }));
    };

    const running = h.loop.run();
    await inFlight.promise;
    await h.loop.stop();
    await running;

    expect(h.sink.pages).toEqual([]);
    expect(h.sink.stored).toBe(idOf(80, 0));
    expect(h.logs.of("error")).toEqual([]);
    expect(h.loop.status()).toMatchObject({ state: "stopped", cursor: idOf(80, 0) });
  });

  it("gives the request a signal that stop() aborts", async () => {
    const h = harness({ tip: 100 });
    h.sink.stored = idOf(80, 0);
    await runUntilSleeps(h, 1);
    expect(h.node.calls.find((c) => c.method === "getEvents")?.signal).toBeInstanceOf(AbortSignal);
    expect(h.node.calls.find((c) => c.method === "getEvents")?.signal?.aborted).toBe(true);
  });

  it("does not request anything when stopped before it started", async () => {
    const h = harness({ tip: 100 });
    await h.loop.stop();
    await h.loop.run();
    expect(h.node.calls).toEqual([]);
    expect(h.sink.resumed).toBe(0);
    expect(h.loop.status().state).toBe("stopped");
  });

  it("can be stopped twice", async () => {
    const h = harness({ tip: 100 });
    h.onSleep.current = () => {
      void h.loop.stop();
      void h.loop.stop();
    };
    await h.loop.run();
    await h.loop.stop();
    expect(h.loop.status().state).toBe("stopped");
  });

  it("returns the same promise when run() is called twice and starts one loop", async () => {
    const h = harness({ tip: 100 });
    h.onSleep.current = () => {
      void h.loop.stop();
    };
    const first = h.loop.run();
    const second = h.loop.run();
    expect(second).toBe(first);
    await first;
    expect(h.sink.resumed).toBe(1);
  });

  it("does not hide a processing error that happens during shutdown", async () => {
    const h = harness({ tip: 100, events: [eventAt(90, 0)] });
    h.sink.stored = idOf(80, 0);
    h.sink.during = () => {
      void h.loop.stop();
      throw new Error("disk full");
    };

    await h.loop.run();

    expect(h.sink.pages).toEqual([]);
    expect(h.logs.of("error")[0]?.fields["error"]).toContain("disk full");
  });
});

describe("a node that refuses a heavy scan (-32001, VF-29)", () => {
  const spanOf = (r: GetEventsRequest): number | null => (r.startLedger === undefined || r.endLedger === undefined ? null : r.endLedger - r.startLedger);

  it("asks again for half the span, then half again, within the same cycle and without counting a failure", async () => {
    const events = [100, 3_000, 7_000, 12_000, 19_000].map((ledger) => eventAt(ledger, 0));
    const h = harness({ tip: 20_000, events });
    h.node.heavy = 3_000;

    await runUntilSleeps(h, 1);

    expect(h.node.requests.slice(0, 3)).toMatchObject([{ startLedger: 2 }, { startLedger: 2, endLedger: 5_002 }, { startLedger: 2, endLedger: 2_502 }]);
    expect(h.node.requests[0]?.endLedger).toBeUndefined();
    expect(h.sink.events.map((e) => e.id)).toEqual(events.map((e) => e.id));
    expect(h.loop.status().consecutiveFailures).toBe(0);
    expect(h.logs.of("error")).toEqual([]);
    expect(h.logs.of("warn")[0]?.fields).toMatchObject({ ledgersPerRequest: 5_000 });
    // the tip is read once, when the first bounded request is built; after that every page carries it
    expect(h.node.calls.filter((c) => c.method === "getHealth")).toHaveLength(1);
    // the only sleep is the poll once caught up: no backoff happened in between
    expect(h.sleeps).toHaveLength(1);
  });

  it("never combines a cursor with a ledger range, and continues each bounded request where the last one ended", async () => {
    const h = harness({ tip: 20_000, events: [eventAt(100, 0), eventAt(9_000, 0)] });
    h.node.heavy = 3_000;

    await runUntilSleeps(h, 1);

    expect(h.node.requests.every((r) => r.cursor === undefined || (r.startLedger === undefined && r.endLedger === undefined))).toBe(true);
    const bounded = h.node.requests.filter((r) => r.endLedger !== undefined && spanOf(r) === 2_500);
    // each accepted bounded request starts in the ledger after the one the page before it ended in
    const accepted = h.sink.pages.map((p) => p.cursor);
    expect(bounded[1]?.startLedger).toBe(ledgerOf(accepted[0] ?? "") + 1);
    expect(h.sink.pages.at(-1)?.cursor).toBe(`${toid(20_000)}-4294967295`);
  });

  it("keeps the smaller span for the pages that follow and tries a larger one again after three successes", async () => {
    const h = harness({ tip: 200_000, events: [eventAt(500, 0)] });
    h.node.heavy = 3_000;

    await runUntilSleeps(h, 1);

    const spans = h.node.requests.map(spanOf).slice(0, 10);
    // unbounded and 5000 are refused; 2500 works three times; 5000 is tried again and refused; and so on
    expect(spans).toEqual([null, 5_000, 2_500, 2_500, 2_500, 5_000, 2_500, 2_500, 2_500, 5_000]);
  });

  it("goes back to plain cursor requests once the node takes the full span again", async () => {
    const h = harness({ tip: 400_000, events: [eventAt(500, 0)] });
    h.node.heavy = 3_000;
    let first = true;
    h.node.onGetEvents = () => {
      // the node recovers after its first refusals
      if (!first && h.node.heavy !== undefined && h.node.requests.length > 3) h.node.heavy = undefined;
      first = false;
    };

    await runUntilSleeps(h, 1);

    const spans = h.node.requests.map(spanOf);
    // refused twice, then three successes at each size before the next one is tried: 2500, 5000, 10000, and plain cursors
    expect(spans.slice(0, 12)).toEqual([null, 5_000, 2_500, 2_500, 2_500, 5_000, 5_000, 5_000, 10_000, 10_000, 10_000, null]);
    expect(spans.slice(11).every((span) => span === null)).toBe(true);
    expect(h.node.requests.at(-1)?.cursor).toBeDefined();
    expect(h.loop.status().scanWindow).toBeNull();
    expect(h.logs.of("info").some((l) => l.message === "requests are no longer bounded")).toBe(true);
  });

  it("gives up only when a single ledger is too much, and then backs off like any failure", async () => {
    const h = harness({ tip: 20_000, events: [eventAt(100, 0)] });
    h.node.heavy = 0;
    h.onSleep.current = (_ms, count) => {
      if (count === 1) h.node.heavy = undefined; // the node recovers while the loop waits
      if (count === 2) void h.loop.stop();
    };

    await h.loop.run();

    const spans = h.node.requests.map(spanOf);
    expect(spans.slice(0, 14)).toEqual([null, 5_000, 2_500, 1_250, 625, 312, 156, 78, 39, 19, 9, 4, 2, 1]);
    expect(h.logs.of("error")).toHaveLength(1);
    expect(h.logs.of("error")[0]?.fields).toMatchObject({ kind: "limit", failures: 1 });
    expect(h.sleeps[0]).toBeGreaterThanOrEqual(500);
    expect(h.sleeps[0]).toBeLessThanOrEqual(1_000);
    expect(h.sink.events.map((e) => e.id)).toEqual([eventAt(100, 0).id]); // nothing lost: it read on once the node could
  });

  it("starts a bounded request from the ledger the stored cursor leads to", async () => {
    for (const [stored, firstLedger] of [
      [`${toid(5_000)}-4294967295`, 5_001], // the end of a ledger: continue in the next
      [idOf(5_000, 7), 5_000], // an event: its own ledger again, whose earlier events are stored already
    ] as const) {
      const h = harness({ tip: 20_000 });
      h.node.heavy = 9_000;
      h.sink.stored = stored;
      await runUntilSleeps(h, 1);
      expect(h.node.requests[0]).toMatchObject({ cursor: stored });
      expect(h.node.requests[1]).toMatchObject({ startLedger: firstLedger, endLedger: firstLedger + 5_000 });
    }
  });

  it("does not ask beyond the tip while bounded, and picks up what arrives after", async () => {
    const h = harness({ tip: 100, events: [] });
    h.node.heavy = 5;
    const seen: number[] = [];
    h.onSleep.current = (_ms, count) => {
      seen.push(h.node.requests.length);
      if (count === 3) {
        h.node.tip = 110;
        h.node.events.push(eventAt(105, 0));
      }
      if (count === 6) void h.loop.stop();
    };

    await h.loop.run();

    // idle at the tip for two polls: no request at all, only the tip is read (VF-50: a start beyond it is an error)
    expect(seen[1]).toBe(seen[0]);
    expect(seen[2]).toBe(seen[0]);
    expect(h.node.calls.filter((c) => c.method === "getHealth").length).toBeGreaterThan(0);
    expect(h.node.requests.every((r) => r.startLedger === undefined || r.startLedger <= 100 || r.startLedger <= h.node.tip)).toBe(true);
    expect(h.sink.events.map((e) => e.id)).toEqual([eventAt(105, 0).id]);
    expect(h.logs.of("error")).toEqual([]);
  });
});

describe("the span after a refusal (-32001), continued", () => {
  const spanOf = (r: GetEventsRequest): number | null => (r.startLedger === undefined || r.endLedger === undefined ? null : r.endLedger - r.startLedger);

  it("waits for three successes at the smaller span, even when the refusal came after one or two at the larger", async () => {
    const h = harness({ tip: 200_000, events: [eventAt(500, 0)] });
    h.node.heavy = 3_000;
    h.node.onGetEvents = () => {
      // the node gets busier just as the third request at 2500 goes out: two successes were counted at that size
      if (h.node.requests.length === 5) h.node.heavy = 1_500;
    };

    await runUntilSleeps(h, 1);

    expect(h.node.requests.map(spanOf).slice(0, 9)).toEqual([null, 5_000, 2_500, 2_500, 2_500, 1_250, 1_250, 1_250, 2_500]);
  });

  it("learns the tip when a bounded request would start beyond it, and does not ask the node for events", async () => {
    const h = harness({ tip: 100 });
    h.node.heavy = 0; // even the one-ledger scan from the cursor is refused, so the loop goes bounded
    h.sink.stored = `${toid(100)}-4294967295`; // the end of the tip's ledger: the next ledger to read is 101
    let whileWaiting: ReturnType<IndexerLoop["status"]> | undefined;
    h.onSleep.current = () => {
      whileWaiting = h.loop.status();
      void h.loop.stop();
    };

    await h.loop.run();

    expect(h.node.requests).toHaveLength(1); // the refused cursor request; nothing bounded went out
    expect(h.node.requests[0]).toMatchObject({ cursor: `${toid(100)}-4294967295` });
    expect(whileWaiting).toMatchObject({ state: "caught_up", latestLedger: 100, consecutiveFailures: 0, scanWindow: 5_000 });
    expect(h.node.calls.filter((c) => c.method === "getHealth")).toHaveLength(1);
  });
});

describe("a retention gap (I-06, T-03)", () => {
  const stored = idOf(1_000, 4_294_967_295); // the end of ledger 1000: the stream needs 1001

  it("stops at the gap: no page is applied, the cursor stays, the sink is told once, and the node is asked once per poll", async () => {
    const h = harness({ tip: 500_000, events: [eventAt(1_500, 0), eventAt(499_000, 0)] });
    h.node.oldest = 380_000;
    h.sink.stored = stored;
    const states: string[] = [];
    h.onSleep.current = (_ms, count) => {
      states.push(h.loop.status().state);
      if (count === 3) void h.loop.stop();
    };

    await h.loop.run();

    expect(states).toEqual(["gap", "gap", "gap"]);
    expect(h.sink.pages).toEqual([]);
    expect(h.sink.gaps).toEqual([{ cursor: stored, from: 1_001, nodeOldestLedger: 380_000 }]);
    expect(h.node.requests.map((r) => r.cursor)).toEqual([stored, stored, stored]);
    // it waits at the poll pace, not the growing backoff, and a gap is not a failed attempt
    expect(h.sleeps).toEqual([2_000, 2_000, 2_000]);
    expect(h.loop.status().consecutiveFailures).toBe(0);
    expect(h.loop.status().gap).toMatchObject({ from: 1_001, nodeOldestLedger: 380_000 });
    expect(h.logs.of("error")).toHaveLength(1); // once, not at every poll
    expect(h.logs.of("error")[0]?.message).toContain("GAP");
  });

  it("goes on from the same cursor when the node serves it again: nothing in between is skipped, and the gap is cleared", async () => {
    const events = [eventAt(1_500, 0), eventAt(30_000, 0), eventAt(499_000, 0)];
    const h = harness({ tip: 500_000, events });
    h.node.oldest = 380_000;
    h.sink.stored = stored;
    h.onSleep.current = (_ms, count) => {
      if (count === 2) h.node.oldest = 2; // a node with a longer window answers (a failover, an archive)
      if (count === 4) void h.loop.stop();
    };

    await h.loop.run();

    expect(h.sink.events.map((e) => e.id)).toEqual(events.map((e) => e.id));
    expect(h.sink.pages[0]?.previousCursor).toBe(stored);
    expect(h.loop.status().gap).toBeNull();
    expect(h.sink.gaps).toHaveLength(1);
    expect(h.logs.of("info").some((l) => l.message.includes("gap is over"))).toBe(true);
  });

  it("records a second gap too, after the first one was over", async () => {
    const h = harness({ tip: 500_000, events: [] });
    h.node.oldest = 380_000;
    h.sink.stored = stored;
    h.onSleep.current = (_ms, count) => {
      if (count === 2) h.node.oldest = 2; // the first gap ends: the stream reads on to the tip
      if (count === 5) {
        h.node.tip = 900_000; // a long outage later, the window has moved past the cursor again
        h.node.oldest = 800_000;
      }
      if (count === 8) void h.loop.stop();
    };

    await h.loop.run();

    expect(h.sink.gaps).toEqual([
      { cursor: stored, from: 1_001, nodeOldestLedger: 380_000 },
      { cursor: `${toid(500_000)}-4294967295`, from: 500_001, nodeOldestLedger: 800_000 },
    ]);
    expect(h.logs.of("error").filter((l) => l.message.includes("GAP"))).toHaveLength(2);
    expect(h.logs.of("info").filter((l) => l.message.includes("gap is over"))).toHaveLength(1);
  });

  it("treats a node that answers without an error but starts after the ledger the stream needs as a gap, and does not apply the page", async () => {
    const h = harness({ tip: 500_000, events: [eventAt(1_500, 0), eventAt(499_000, 0)] });
    h.node.oldest = 380_000;
    h.node.lax = true; // it serves from its oldest ledger, silently leaving out everything before
    h.sink.stored = stored;

    await runUntilSleeps(h, 2);

    expect(h.sink.pages).toEqual([]);
    expect(h.sink.events).toEqual([]);
    expect(h.sink.gaps).toEqual([{ cursor: stored, from: 1_001, nodeOldestLedger: 380_000 }]);
    expect(h.node.requests.length).toBe(2); // it did ask, and judged each answer by the window it announced
  });

  it("at the very edge, where the node refuses the cursor but still has the ledger the stream needs, asks by ledger and loses nothing (VF-51)", async () => {
    const h = harness({ tip: 500_000, events: [eventAt(1_001, 0), eventAt(1_002, 0)] });
    h.node.oldest = 1_001; // the cursor ends ledger 1000, which is just outside; ledger 1001 is the first one served
    h.sink.stored = stored;

    await runUntilSleeps(h, 1);

    expect(h.sink.gaps).toEqual([]);
    expect(h.sink.events.map((e) => e.id)).toEqual([eventAt(1_001, 0).id, eventAt(1_002, 0).id]);
    expect(h.node.requests[0]).toMatchObject({ cursor: stored });
    expect(h.node.requests[1]).toMatchObject({ startLedger: 1_001 });
    expect(h.logs.of("error")).toEqual([]);
    expect(h.loop.status().consecutiveFailures).toBe(0);
  });

  it("does not use that fallback when the ledger it needs is gone: that is the gap", async () => {
    const h = harness({ tip: 500_000, events: [eventAt(1_001, 0)] });
    h.node.oldest = 1_002; // ledger 1001 is outside the window
    h.sink.stored = stored;

    await runUntilSleeps(h, 1);

    expect(h.sink.gaps).toEqual([{ cursor: stored, from: 1_001, nodeOldestLedger: 1_002 }]);
    expect(h.sink.events).toEqual([]);
  });

  it("at the edge, also when the ledger the stream needs is the node's latest one", async () => {
    const h = harness({ tip: 1_001, events: [eventAt(1_001, 0)] });
    h.node.oldest = 1_001;
    h.sink.stored = stored;

    await runUntilSleeps(h, 1);

    expect(h.sink.gaps).toEqual([]);
    expect(h.sink.events.map((e) => e.id)).toEqual([eventAt(1_001, 0).id]);
  });

  it("asks by ledger only once for a request: a bounded request the node refuses is a failure with backoff, never a loop", async () => {
    const h = harness({ tip: 500_000, events: [] });
    h.sink.stored = stored;
    h.node.onGetEvents = (call) => {
      // the cursor request is refused as heavy; every bounded one is then refused as out of range, though the ledger is inside the window
      if (h.node.requests.length > 40) throw new Error("runaway: the same request was repeated without waiting");
      if (call.request?.cursor !== undefined) throw new RpcLimitError("0:http://node");
      throw new RpcOutOfRangeError(2, 500_000, "0:http://node");
    };

    await runUntilSleeps(h, 1);

    expect(h.node.requests.length).toBeLessThan(5);
    expect(h.sink.gaps).toEqual([]);
    expect(h.loop.status().consecutiveFailures).toBeGreaterThan(0);
    expect(h.logs.of("error")[0]?.fields).toMatchObject({ kind: "out_of_range" });
  });

  it("a bounded request refused at exactly the ledger the stream needs, with that ledger still in the window, is not a gap", async () => {
    const h = harness({ tip: 500_000, events: [] });
    h.sink.stored = stored;
    h.node.onGetEvents = (call) => {
      if (call.request?.cursor !== undefined) throw new RpcLimitError("0:http://node");
      throw new RpcOutOfRangeError(1_001, 500_000, "0:http://node"); // the window starts at the needed ledger
    };

    await runUntilSleeps(h, 1);

    expect(h.sink.gaps).toEqual([]);
    expect(h.loop.status().gap).toBeNull();
    expect(h.logs.of("error")[0]?.fields).toMatchObject({ kind: "out_of_range" });
  });

  it.each([
    ["only the tip", null, 500_000],
    ["only the start of the window", 380_000, null],
  ])("is a gap when the node's message gave %s: the edge fallback needs both", async (_name, oldest, latest) => {
    const h = harness({ tip: 500_000 });
    h.sink.stored = stored;
    h.node.failures.push(new RpcOutOfRangeError(oldest, latest, "0:http://node"));

    await runUntilSleeps(h, 1);

    expect(h.sink.gaps).toEqual([{ cursor: stored, from: 1_001, nodeOldestLedger: oldest }]);
    expect(h.sink.pages).toEqual([]);
  });

  it("is not a gap when the ledger the stream needs is ahead of the node's tip: a lagging node is an ordinary failure", async () => {
    const h = harness({ tip: 500, events: [] });
    h.sink.stored = idOf(900, 4_294_967_295);
    const states: string[] = [];
    h.onSleep.current = (_ms, count) => {
      states.push(h.loop.status().state);
      if (count === 2) void h.loop.stop();
    };

    await h.loop.run();

    expect(states).toEqual(["backing_off", "backing_off"]);
    expect(h.sink.gaps).toEqual([]);
    expect(h.loop.status().gap).toBeNull();
    expect(h.loop.status().consecutiveFailures).toBe(2);
    expect(h.logs.of("error")[0]?.fields).toMatchObject({ kind: "out_of_range" });
  });

  it("is a gap when the node refuses without saying its window: the stream does not guess", async () => {
    const h = harness({ tip: 500_000 });
    h.sink.stored = stored;
    h.node.failures.push(new RpcOutOfRangeError(null, null, "0:http://node"));

    await runUntilSleeps(h, 1);

    expect(h.sink.gaps).toEqual([{ cursor: stored, from: 1_001, nodeOldestLedger: null }]);
    expect(h.sink.pages).toEqual([]);
  });

  it("with no stored cursor and a start ledger the node no longer has, stops and says what to change, and records nothing", async () => {
    const h = harness({ tip: 500_000, settings: { startLedger: 2 } });
    h.node.oldest = 100;

    await runUntilSleeps(h, 2);

    expect(h.sink.pages).toEqual([]);
    expect(h.sink.gaps).toEqual([]); // there is no stream row to mark
    expect(h.loop.status()).toMatchObject({ state: "stopped", gap: { from: 2, nodeOldestLedger: 100 } });
    expect(h.logs.of("error")).toHaveLength(1);
    expect(h.logs.of("error")[0]?.message).toContain("INDEXER_START_LEDGER");
  });

  it("tries again to record the gap when the sink fails, at the next poll, and keeps the stream stopped meanwhile", async () => {
    const h = harness({ tip: 500_000 });
    h.node.oldest = 380_000;
    h.sink.stored = stored;
    h.sink.recordGapFailures.push(new Error("connection reset"), new Error("connection reset"));

    await runUntilSleeps(h, 3);

    expect(h.sink.gaps).toEqual([{ cursor: stored, from: 1_001, nodeOldestLedger: 380_000 }]);
    expect(h.logs.of("error").filter((l) => l.message.includes("could not record the gap"))).toHaveLength(2);
    expect(h.sink.pages).toEqual([]);
  });

  it("works with a sink that cannot record gaps: the state is still gap and nothing is applied", async () => {
    const h = harness({ tip: 500_000 });
    h.node.oldest = 380_000;
    h.sink.stored = stored;
    (h.sink as { recordGap?: unknown }).recordGap = undefined;

    await runUntilSleeps(h, 2);

    expect(h.loop.status().gap).toMatchObject({ from: 1_001 });
    expect(h.sink.pages).toEqual([]);
  });

  it("a gap inside a bounded request is found the same way, from the ledger the bounded range starts at", async () => {
    const h = harness({ tip: 500_000, events: [] });
    h.sink.stored = stored;
    h.node.oldest = 380_000;
    h.node.heavy = 0; // the request from the cursor is refused as heavy, then the bounded ones are refused as out of range

    await runUntilSleeps(h, 1);

    expect(h.sink.gaps).toEqual([{ cursor: stored, from: 1_001, nodeOldestLedger: 380_000 }]);
  });
});

describe("the loop's status for health (I-07)", () => {
  it("reports the bounded span while the node refuses heavier scans, and none otherwise", async () => {
    const h = harness({ tip: 20_000 });
    h.node.heavy = 3_000;
    expect(h.loop.status().scanWindow).toBeNull();
    const seen: (number | null)[] = [];
    h.sink.during = () => void seen.push(h.loop.status().scanWindow);

    await runUntilSleeps(h, 1);

    expect(seen[0]).toBe(2_500);
  });

  it("passes on where the RPC endpoints stand, and an empty list for a source that has no failover", () => {
    const withEndpoints = harness({ tip: 100 });
    withEndpoints.node.endpoints = [
      { endpoint: "0:https://a.example", consecutiveFailures: 3, cooling: true },
      { endpoint: "1:https://b.example", consecutiveFailures: 0, cooling: false },
    ];
    expect(withEndpoints.loop.status().endpoints).toEqual([
      { endpoint: "0:https://a.example", consecutiveFailures: 3, cooling: true },
      { endpoint: "1:https://b.example", consecutiveFailures: 0, cooling: false },
    ]);
    const plain = harness({ tip: 100 });
    const source: EventSource = { getEvents: (r, o) => plain.node.getEvents(r, o), getHealth: (o) => plain.node.getHealth(o) };
    const loop = new IndexerLoop(source, plain.registry, plain.sink, { pageLimit: 10, pollIntervalMs: 1000 }, plain.logs);
    expect(loop.status().endpoints).toEqual([]);
  });
});

describe("fault injection: failures, then recovery, give the complete event set (I-07)", () => {
  /** A small deterministic generator, so a failing seed can be replayed. */
  function lcg(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
      return state / 2 ** 32;
    };
  }
  const faults: (() => Error)[] = [
    () => new RpcUnavailableError(4, "timeout", ["0:http://node"]),
    () => new RpcUnavailableError(4, "http_5xx", ["0:http://node", "1:http://backup"]),
    () => new RpcLimitError("0:http://node"),
    () => new RpcRequestError("rejected", { httpStatus: 429, endpoint: "0:http://node" }),
  ];

  it.each(Array.from({ length: 25 }, (_, i) => i + 1))("seed %i: every event once, in order, and the cursor only ever moves forward", async (seed) => {
    const random = lcg(seed);
    const events = Array.from({ length: 120 }, (_, i) => eventAt(10 + Math.floor(i / 3) * 7, i % 3));
    const h = harness({ tip: 1_000, events, settings: { pageLimit: 10 } });
    h.node.onGetEvents = () => {
      if (random() < 0.4) throw (faults[Math.floor(random() * faults.length)] ?? faults[0]!)();
    };
    h.sink.during = () => {
      if (random() < 0.2) throw new Error("connection reset");
    };
    const cursorsSeen: string[] = [];
    h.onSleep.current = () => void cursorsSeen.push(h.loop.status().cursor ?? "");
    // enough polls for the stream to reach the tip, however the faults fall
    await runUntilSleeps(h, 400);

    expect(h.sink.events.map((e) => e.id)).toEqual(events.map((e) => e.id));
    const cursors = h.sink.pages.map((p) => p.cursor);
    expect(cursors).toEqual([...cursors].sort());
    expect(h.sink.pages.map((p) => p.previousCursor)).toEqual([null, ...cursors.slice(0, -1)]);
    expect(h.sink.pages.at(-1)?.cursor).toBe(`${toid(1_000)}-4294967295`);
    // no wait was ever longer than the cap, or shorter than half of the first step
    expect(Math.max(...h.sleeps)).toBeLessThanOrEqual(30_000);
    expect(h.logs.of("error").length).toBeGreaterThan(0); // the faults did happen
  });
});

describe("settings", () => {
  const make = (settings: IndexerSettings): IndexerLoop => {
    const h = harness();
    return new IndexerLoop(h.node, h.registry, h.sink, settings, h.logs);
  };

  it.each([0, -1, 1.5, 10_001, Number.NaN])("refuses a page limit of %s", (pageLimit) => {
    expect(() => make({ pageLimit, pollIntervalMs: 1000 })).toThrow(RangeError);
  });

  it.each([0, -5, Number.NaN, Number.POSITIVE_INFINITY])("refuses a poll interval of %s", (pollIntervalMs) => {
    expect(() => make({ pageLimit: 10, pollIntervalMs })).toThrow(RangeError);
  });

  it.each([0, -1, 1.5])("refuses a start ledger of %s", (startLedger) => {
    expect(() => make({ pageLimit: 10, pollIntervalMs: 1000, startLedger })).toThrow(RangeError);
  });

  it("accepts the limits themselves", () => {
    expect(() => make({ pageLimit: 1, pollIntervalMs: 1, startLedger: 1 })).not.toThrow();
    expect(() => make({ pageLimit: 10_000, pollIntervalMs: 1000 })).not.toThrow();
  });
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
