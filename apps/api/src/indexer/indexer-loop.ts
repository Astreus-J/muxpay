import {
  buildSacEventFilters,
  compareEventIds,
  isRpcError,
  ledgerOfEventId,
  RpcLimitError,
  RpcOutOfRangeError,
  SacFilterError,
  type CallOptions,
  type EndpointStatus,
  type EventFilter,
  type GetEventsRequest,
  type GetEventsResponse,
  type GetHealthResponse,
  type RpcContractEvent,
} from "@muxpay/stellar";
import { firstLedgerToRead } from "./cursor.js";
import { IndexerFatalError, StreamLockAbortedError } from "./stream-errors.js";

/**
 * The polling loop of the indexer (I-01): ask the node for the transfer and mint events of the registered SACs, hand
 * every page to the processing step in order, move on, and sleep with jitter once it has caught up with the tip.
 *
 * Rules that make it safe (indexer architecture, VF-27 to VF-29):
 *  - The cursor moves only after the processing step accepted the page. A failure anywhere leaves it where it was, so
 *    the same page is read again. Reading a page twice is harmless, losing one is not.
 *  - After the first page it resumes with the cursor alone, never with `startLedger` or `endLedger`.
 *  - An empty page still advances the cursor, by at most about 10,000 ledgers, so the loop keeps going until the
 *    cursor reaches the tip instead of assuming that "no events" means "caught up".
 *  - The set of registered SACs is read again every cycle.
 *
 * Storing the page is the sink's job (I-02, `PostgresPageSink`); the health endpoint that publishes `status()` is I-08.
 * What the loop does meanwhile is the safe thing: it never advances over an error and it retries.
 *
 * Gaps (I-06, T-03): when the node no longer serves the ledger the stream needs next, the loop stops where it is. It
 * never skips: only the `accept-gap` command, run by a person with the indexer stopped, moves a stream past ledgers
 * the node lacks. A gap is told apart from a node that merely lags (the same `-32600`, VF-50).
 *
 * Failures (I-07): every error is retried with a growing wait, and the cursor never moves on one. A node that answers
 * `-32001` (the scan was too heavy, VF-29) is not a failure yet: the loop asks again for a bounded span of ledgers,
 * halving it until the node accepts, and only gives up when one ledger is too much.
 */

/** What the loop needs from the node. `RpcClient` satisfies it. */
export interface EventSource {
  getEvents(request: GetEventsRequest, options?: CallOptions): Promise<GetEventsResponse>;
  getHealth(options?: CallOptions): Promise<GetHealthResponse>;
  /** Where each endpoint stands (failover, cooling down), when the source has more than one. `RpcClient` has it. */
  endpointStatus?(): EndpointStatus[];
}

/** The SACs to follow, read from the database. */
export interface AssetRegistry {
  /** Contract ids of the SACs of enabled assets of verified vaults on the indexer's network. */
  listSacContractIds(): Promise<string[]>;
}

/** One page, as the node returned it, with what the processing step needs to apply it. */
export interface EventPage {
  /** Raw events in the node's order. May be empty: the cursor still moved. */
  events: RpcContractEvent[];
  /** Where to resume once this page is applied. */
  cursor: string;
  /** The cursor this page was read from, or `null` on the first page of a new stream. */
  previousCursor: string | null;
  latestLedger: number;
  oldestLedger: number;
  /** The registry the request was built from, sorted. Matching must use this set, not a newer one. */
  contractIds: readonly string[];
}

/**
 * The processing step. `accept` must apply the page entirely or not at all, and may throw to ask for a retry.
 * The loop never starts the next page before it returns, and never interrupts it.
 */
export interface PageSink {
  /**
   * The stored cursor, or `null` for a stream that never ran. Called once, when the loop starts. A sink that needs
   * exclusive use of the stream takes it here and may wait for it; it must give up and reject with
   * `StreamLockAbortedError` when `signal` aborts.
   */
  resumeCursor(signal: AbortSignal): Promise<string | null>;
  accept(page: EventPage): Promise<void>;
  /**
   * Stores that the stream cannot advance because the node no longer serves the ledgers it needs (I-06), so that
   * monitoring and the `accept-gap` command can see it. Called once per gap, only for a stream that has a cursor. May
   * throw: the loop logs it and tries again at its next poll. A page that applies later clears the record.
   */
  recordGap?(gap: StreamGap): Promise<void>;
  /** Gives back what `resumeCursor` took. Called after the loop has stopped. */
  close?(): Promise<void>;
}

export interface IndexerSettings {
  /** Events per request, 1 to 10,000. */
  pageLimit: number;
  /** Wait between requests once caught up, before jitter. */
  pollIntervalMs: number;
  /** First request of a new stream. Without it the stream starts at the node's latest ledger. */
  startLedger?: number | undefined;
  /** Wait after a failure grows from `baseMs` and doubles to `maxMs`. Defaults: 1 s and 30 s. */
  errorBackoff?: { baseMs: number; maxMs: number };
}

export interface IndexerLogger {
  debug(fields: Record<string, unknown>, message: string): void;
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
  error(fields: Record<string, unknown>, message: string): void;
}

/** Timing and randomness, replaceable in tests. */
export interface IndexerTimers {
  /** Resolves after `ms`, or as soon as the signal aborts. Never rejects. */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  /** Uniform in [0, 1). */
  random(): number;
}

export type IndexerState =
  /** Not started, or reading the stored cursor. */
  | "starting"
  /** More pages are waiting; the next request goes out at once. */
  | "catching_up"
  /** At the tip; waiting for the next poll. */
  | "caught_up"
  /** The registry is empty, so there is nothing to ask for and the cursor stays where it is. */
  | "no_assets"
  /** The last attempt failed; waiting before the next one. */
  | "backing_off"
  /** The node does not serve the ledger the stream needs (VF-29). The cursor does not move. */
  | "gap"
  | "stopped"
  /** Ended by an error that retrying cannot fix. */
  | "failed";

/** What the node can no longer serve, as the loop found out. */
export interface StreamGap {
  /** The stored cursor the stream is stopped at. */
  cursor: string;
  /** The first ledger the stream needs and the node no longer has. */
  from: number;
  /** The oldest ledger the node serves, when it said so. */
  nodeOldestLedger: number | null;
}

export interface GapStatus {
  from: number;
  nodeOldestLedger: number | null;
  detectedAt: Date;
}

/** The ledger the stream needs next is older than the node's window (T-03). Never skipped: the stream stops here. */
export class StreamGapError extends Error {
  override readonly name = "StreamGapError";

  constructor(
    readonly from: number,
    readonly nodeOldestLedger: number | null,
    readonly nodeLatestLedger: number | null,
  ) {
    super("The node no longer serves the ledger the stream needs next.");
  }
}

export interface IndexerStatus {
  state: IndexerState;
  cursor: string | null;
  /** The node's tip as of the last answer. */
  latestLedger: number | null;
  consecutiveFailures: number;
  /** Set while the stream is stopped at a retention gap (state `gap`). */
  gap: GapStatus | null;
  /** Ledgers per request while the node refuses heavier scans (`-32001`); `null` when requests are not bounded. */
  scanWindow: number | null;
  /** The RPC endpoints and which are out of rotation, when the source reports them. */
  endpoints: EndpointStatus[];
}

/** A node that returned a cursor behind the one it was given. The page is not applied. */
export class CursorRegressionError extends Error {
  override readonly name = "CursorRegressionError";

  constructor(
    readonly from: string,
    readonly to: string,
  ) {
    super("The node returned a cursor behind the one it was asked to resume from.");
  }
}

const MAX_PAGE_LIMIT = 10_000;
const MAX_ERROR_TEXT = 300;
const DEFAULT_BACKOFF = { baseMs: 1_000, maxMs: 30_000 };
/** The poll interval is stretched by up to this fraction, so replicas started together drift apart. */
const POLL_JITTER = 0.2;
/** One call scans at most about 10,000 ledgers (VF-29); after `-32001` the first bounded try is half of it. */
const MAX_SCAN_WINDOW = 10_000;
const FIRST_SCAN_WINDOW = MAX_SCAN_WINDOW / 2;
/** Successful requests at one window size before it is doubled again, so a size the node just refused is not retried at once. */
const SUCCESSES_TO_GROW = 3;

/**
 * A bounded request that continues from an event id starts in that event's ledger (a cursor and a ledger range cannot
 * be combined, VF-28), so the node sends the ledger's earlier events again. They were applied with the page that ended
 * at the cursor; the page carries only what comes after it.
 */
function eventsAfter(cursor: string | null, events: RpcContractEvent[]): RpcContractEvent[] {
  if (cursor === null) return events;
  return events.filter((event) => compareEventIds(event.id, cursor) !== -1 && compareEventIds(event.id, cursor) !== 0);
}

const defaultTimers: IndexerTimers = {
  random: () => Math.random(),
  sleep: (ms, signal) =>
    new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      const done = (): void => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener("abort", done, { once: true });
    }),
};

export class IndexerLoop {
  private readonly stopSignal = new AbortController();
  private readonly timers: IndexerTimers;
  private readonly backoff: { baseMs: number; maxMs: number };
  private current = { state: "starting" as IndexerState, cursor: null as string | null, latestLedger: null as number | null, consecutiveFailures: 0 };
  /** Ledgers per request after the node refused a heavier scan; `null` while requests are not bounded. */
  private scanWindow: number | null = null;
  private windowSuccesses = 0;
  private gap: GapStatus | null = null;
  /** Whether the sink was told about the current gap. */
  private gapRecorded = false;
  private started: Promise<void> | undefined;
  private contractKey = "";

  constructor(
    private readonly source: EventSource,
    private readonly registry: AssetRegistry,
    private readonly sink: PageSink,
    private readonly settings: IndexerSettings,
    private readonly logger: IndexerLogger,
    timers: Partial<IndexerTimers> = {},
  ) {
    const { pageLimit, pollIntervalMs, startLedger } = settings;
    if (!Number.isSafeInteger(pageLimit) || pageLimit < 1 || pageLimit > MAX_PAGE_LIMIT) {
      throw new RangeError(`pageLimit must be an integer from 1 to ${MAX_PAGE_LIMIT}.`);
    }
    if (!Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) throw new RangeError("pollIntervalMs must be positive.");
    if (startLedger !== undefined && (!Number.isSafeInteger(startLedger) || startLedger < 1)) {
      throw new RangeError("startLedger must be a positive integer.");
    }
    this.backoff = settings.errorBackoff ?? DEFAULT_BACKOFF;
    this.timers = { ...defaultTimers, ...timers };
  }

  /** A copy of the current state, for health and metrics. */
  status(): IndexerStatus {
    return { ...this.current, gap: this.gap === null ? null : { ...this.gap }, scanWindow: this.scanWindow, endpoints: this.source.endpointStatus?.() ?? [] };
  }

  /**
   * Runs until `stop()` is called, then resolves. Rejects only for an error that retrying cannot fix: a registry that
   * does not fit one request (`SacFilterError`), or a lost stream lock or moved cursor (`IndexerFatalError`). Everything else is logged and retried with a growing wait.
   */
  run(): Promise<void> {
    this.started ??= this.loop();
    return this.started;
  }

  /**
   * Asks the loop to end and waits for it. A request still on its way is abandoned (nothing was applied, so nothing is
   * lost); a page the processing step already holds is finished first, and the cursor moves with it.
   */
  async stop(): Promise<void> {
    this.stopSignal.abort();
    if (this.started === undefined) return void this.setState("stopped");
    await this.started.catch(() => undefined);
  }

  // --- the loop ----------------------------------------------------------------------------------------

  private async loop(): Promise<void> {
    const signal = this.stopSignal.signal;
    let resumed = false;
    while (!signal.aborted) {
      try {
        if (!resumed) {
          this.current.cursor = await this.sink.resumeCursor(signal);
          resumed = true;
          this.logger.info({ cursor: this.current.cursor, startLedger: this.settings.startLedger ?? null }, "indexer started");
        }
        const next = await this.cycle(signal);
        this.current.consecutiveFailures = 0;
        if (next === "more") continue;
        await this.timers.sleep(this.pollDelay(), signal);
      } catch (error) {
        if (error instanceof SacFilterError) {
          this.setState("failed");
          this.logger.error({ reason: error.reason }, error.message);
          throw error;
        }
        if (error instanceof IndexerFatalError) {
          this.setState("failed");
          this.logger.error({ kind: error.name, cursor: this.current.cursor }, error.message);
          throw error;
        }
        if (signal.aborted && error instanceof StreamLockAbortedError) break;
        if (signal.aborted && isRpcError(error) && error.kind === "aborted") break;
        const gap = this.asGap(error);
        if (gap !== null) {
          // Not a failure to retry harder: the stream stops where it is and looks again at the poll pace.
          await this.enterGap(gap);
          if (signal.aborted) break;
          await this.timers.sleep(this.pollDelay(), signal);
          continue;
        }
        this.current.consecutiveFailures += 1;
        this.report(error);
        if (signal.aborted) break;
        await this.timers.sleep(this.errorDelay(), signal);
      }
    }
    this.setState("stopped");
    this.logger.info({ cursor: this.current.cursor }, "indexer stopped");
  }

  /** One request and, if the node answered, one page applied. Returns whether another page is waiting. */
  private async cycle(signal: AbortSignal): Promise<"more" | "idle"> {
    const contractIds = [...new Set(await this.registry.listSacContractIds())].sort();
    this.noteRegistry(contractIds);
    if (contractIds.length === 0) {
      this.setState("no_assets");
      return "idle";
    }
    const filters = buildSacEventFilters(contractIds);
    const previous = this.current.cursor;
    const page = await this.fetchPage(previous, filters, signal);
    if (page === null) {
      // The window starts beyond the node's tip: nothing to read until it moves.
      this.setState("caught_up");
      return "idle";
    }
    if (previous !== null && compareEventIds(page.cursor, previous) === -1) throw new CursorRegressionError(previous, page.cursor);
    // Every answer says where the node's window starts. A node that answered but starts after the ledger the stream
    // needs has skipped what lies in between: the page is not applied (T-03, never skip silently).
    const needed = this.neededLedger();
    if (needed !== null && needed < page.oldestLedger) throw new StreamGapError(needed, page.oldestLedger, page.latestLedger);

    // From here on the page belongs to the processing step: it is neither interrupted nor skipped.
    await this.sink.accept({
      events: eventsAfter(previous, page.events),
      cursor: page.cursor,
      previousCursor: previous,
      latestLedger: page.latestLedger,
      oldestLedger: page.oldestLedger,
      contractIds,
    });
    this.current.cursor = page.cursor;
    this.current.latestLedger = page.latestLedger;
    this.leaveGap();

    const more = this.hasMore(page, previous);
    this.setState(more ? "catching_up" : "caught_up");
    this.logger.debug({ events: page.events.length, cursor: page.cursor, latestLedger: page.latestLedger, more }, "page applied");
    return more ? "more" : "idle";
  }

  /**
   * Asks the node for the next page. A `-32001` is answered by asking again for fewer ledgers, within this cycle and
   * without counting as a failure; the size that worked is kept and grows back after a few successes. Returns `null`
   * when a bounded request would start beyond the node's tip.
   */
  private async fetchPage(cursor: string | null, filters: EventFilter[], signal: AbortSignal): Promise<GetEventsResponse | null> {
    for (;;) {
      const request = await this.requestFrom(cursor, filters, signal);
      if (request === null) return null;
      try {
        const page = await this.source.getEvents(request, { signal });
        this.noteScanSucceeded();
        return page;
      } catch (error) {
        if (error instanceof RpcLimitError) {
          this.shrinkScanWindow(error);
        } else if (error instanceof RpcOutOfRangeError && request.cursor !== undefined && this.cursorEdgeFallback(error)) {
          continue;
        } else {
          throw error;
        }
      }
    }
  }

  private async requestFrom(cursor: string | null, filters: EventFilter[], signal: AbortSignal): Promise<GetEventsRequest | null> {
    const limit = this.settings.pageLimit;
    if (this.scanWindow === null) {
      if (cursor !== null) return { cursor, limit, filters };
      const startLedger = this.settings.startLedger ?? (await this.source.getHealth({ signal })).latestLedger;
      return { startLedger, limit, filters };
    }
    // A cursor cannot be combined with a ledger range (VF-28), so the bounded request names the ledger the cursor leads to.
    const startLedger =
      cursor === null
        ? (this.settings.startLedger ?? (await this.source.getHealth({ signal })).latestLedger)
        : (firstLedgerToRead(cursor) ?? this.fail("The stored cursor is not an event id."));
    // Asking beyond the tip is an error the node reports like a retention gap (VF-50), so the tip is checked first.
    let tip = this.current.latestLedger;
    if (tip === null || startLedger > tip) {
      tip = (await this.source.getHealth({ signal })).latestLedger;
      this.current.latestLedger = tip;
    }
    if (startLedger > tip) return null;
    // `endLedger` is exclusive, and one beyond the tip is accepted (VF-50).
    return { startLedger, endLedger: startLedger + this.scanWindow, limit, filters };
  }

  private fail(message: string): never {
    throw new RangeError(message);
  }

  /**
   * The node judges a cursor by *its* ledger (VF-51): the cursor that ends ledger `W - 1` is refused when the window
   * starts at `W`, although the ledger the stream needs, `W`, is still there. Asking for it by ledger works, so the
   * stream is not stopped (and a ledger not given up) for that one step. Returns whether to ask again that way.
   */
  private cursorEdgeFallback(error: RpcOutOfRangeError): boolean {
    const needed = this.neededLedger();
    if (needed === null || error.oldestLedger === null || error.latestLedger === null) return false;
    if (needed < error.oldestLedger || needed > error.latestLedger) return false;
    this.scanWindow ??= FIRST_SCAN_WINDOW;
    this.windowSuccesses = 0;
    this.logger.info(
      { cursor: this.current.cursor, neededLedger: needed, nodeOldestLedger: error.oldestLedger },
      "the node refused the cursor at the edge of its window; asking by ledger",
    );
    return true;
  }

  private shrinkScanWindow(error: RpcLimitError): void {
    const current = this.scanWindow;
    if (current === 1) throw error; // one ledger is too much for this node: a failure, with the usual backoff
    this.scanWindow = current === null ? FIRST_SCAN_WINDOW : Math.floor(current / 2);
    this.windowSuccesses = 0;
    this.logger.warn(
      { ledgersPerRequest: this.scanWindow, cursor: this.current.cursor },
      "the node refused the span as too heavy (-32001); asking for fewer ledgers",
    );
  }

  private noteScanSucceeded(): void {
    if (this.scanWindow === null) return;
    this.windowSuccesses += 1;
    if (this.windowSuccesses < SUCCESSES_TO_GROW) return;
    this.windowSuccesses = 0;
    const doubled = this.scanWindow * 2;
    this.scanWindow = doubled > MAX_SCAN_WINDOW ? null : doubled;
    this.logger.info(
      { ledgersPerRequest: this.scanWindow },
      this.scanWindow === null ? "requests are no longer bounded" : "asking for more ledgers per request again",
    );
  }

  /**
   * A full page may have more behind it. A short page ends where the node stopped scanning (VF-28), which is the tip
   * only when it says so; before that the next request continues from there. A cursor that did not move on an empty
   * page would loop without end, so it counts as caught up.
   */
  private hasMore(page: GetEventsResponse, previous: string | null): boolean {
    if (page.events.length >= this.settings.pageLimit) return true;
    if (previous !== null && page.cursor === previous) return false;
    const ledger = ledgerOfEventId(page.cursor);
    return ledger !== null && ledger < page.latestLedger;
  }

  // --- waiting and reporting ---------------------------------------------------------------------------

  private pollDelay(): number {
    return this.settings.pollIntervalMs * (1 + POLL_JITTER * this.timers.random());
  }

  /** Doubles from the base to the cap; the second half of each step is random, so retries do not line up. */
  private errorDelay(): number {
    const { baseMs, maxMs } = this.backoff;
    const ceiling = Math.min(maxMs, baseMs * 2 ** Math.min(this.current.consecutiveFailures - 1, 30));
    return ceiling / 2 + (ceiling / 2) * this.timers.random();
  }

  private report(error: unknown): void {
    const failures = this.current.consecutiveFailures;
    this.setState("backing_off");
    // RPC errors are already sanitised (S-01). Others come from the database or the processing step: name and a short message only.
    const kind = isRpcError(error) ? error.kind : error instanceof CursorRegressionError ? "cursor_regression" : "other";
    const detail = error instanceof Error ? `${error.name}: ${error.message}`.slice(0, MAX_ERROR_TEXT) : "unknown error";
    this.logger.error({ kind, failures, cursor: this.current.cursor, error: detail }, "indexer cycle failed; the same page will be read again");
  }

  // --- gaps (I-06) -------------------------------------------------------------------------------------

  /** The first ledger the next request has to scan: from the cursor, or from the configured start of a new stream. */
  private neededLedger(): number | null {
    const cursor = this.current.cursor;
    return cursor !== null ? firstLedgerToRead(cursor) : (this.settings.startLedger ?? null);
  }

  /**
   * A gap is the node saying the ledger the stream needs is *behind* its window. The same `-32600` also answers a
   * ledger *ahead* of the tip (VF-50), which is a lagging or wrong node, an ordinary failure.
   */
  private asGap(error: unknown): StreamGapError | null {
    if (error instanceof StreamGapError) return error;
    if (!(error instanceof RpcOutOfRangeError)) return null;
    const needed = this.neededLedger();
    if (needed === null) return null;
    if (error.oldestLedger !== null && needed >= error.oldestLedger) return null;
    return new StreamGapError(needed, error.oldestLedger, error.latestLedger);
  }

  private async enterGap(gap: StreamGapError): Promise<void> {
    const cursor = this.current.cursor;
    if (this.gap === null) {
      this.gap = { from: gap.from, nodeOldestLedger: gap.nodeOldestLedger, detectedAt: new Date() };
      const fields = { cursor, neededLedger: gap.from, nodeOldestLedger: gap.nodeOldestLedger, nodeLatestLedger: gap.nodeLatestLedger };
      this.logger.error(
        fields,
        cursor === null
          ? "the node does not serve the configured start ledger; set INDEXER_START_LEDGER within the node's range"
          : "GAP: the node no longer serves the ledger this stream needs; nothing is skipped, the stream waits for an operator (accept-gap) or a node that has the ledgers",
      );
    }
    this.setState("gap");
    if (cursor === null || this.gapRecorded || this.sink.recordGap === undefined) return;
    try {
      await this.sink.recordGap({ cursor, from: gap.from, nodeOldestLedger: gap.nodeOldestLedger });
      this.gapRecorded = true;
    } catch (error) {
      const detail = error instanceof Error ? `${error.name}: ${error.message}`.slice(0, MAX_ERROR_TEXT) : "unknown error";
      this.logger.error({ error: detail }, "could not record the gap; trying again at the next poll");
    }
  }

  private leaveGap(): void {
    if (this.gap === null) return;
    this.logger.info(
      { cursor: this.current.cursor, stoppedFor: Date.now() - this.gap.detectedAt.getTime() },
      "the node serves the stream's ledgers again; the gap is over",
    );
    this.gap = null;
    this.gapRecorded = false;
  }

  private setState(state: IndexerState): void {
    if (this.current.state === state) return;
    const from = this.current.state;
    this.current.state = state;
    if (state !== "backing_off" && state !== "gap") this.logger.info({ from, to: state, cursor: this.current.cursor }, "indexer state changed");
  }

  private noteRegistry(contractIds: readonly string[]): void {
    const key = contractIds.join(",");
    if (key === this.contractKey) return;
    this.logger.info({ before: this.contractKey === "" ? 0 : this.contractKey.split(",").length, after: contractIds.length }, "registered SACs changed");
    this.contractKey = key;
  }
}
