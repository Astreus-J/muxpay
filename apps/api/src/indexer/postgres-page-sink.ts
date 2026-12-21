import { createHash } from "node:crypto";
import { ledgerOfEventId, type RpcContractEvent } from "@muxpay/stellar";
import pg from "pg";
import type { PrismaService } from "../database/prisma.service.js";
import { Prisma } from "../generated/prisma/client.js";
import type { EventPage, IndexerLogger, PageSink, StreamGap } from "./indexer-loop.js";
import type { NewEventsHandler } from "./new-events-handler.js";
import { CursorConflictError, StreamLockAbortedError, StreamLockLostError } from "./stream-errors.js";

const DEFAULT_LOCK_RETRY_MS = 2_000;
/** A page is up to 10,000 events and the handler's work with them; the Prisma default of 5 s is too short. */
const DEFAULT_TRANSACTION_TIMEOUT_MS = 60_000;
const LOCK_NAMESPACE = "muxpay.indexer:";

export interface PostgresPageSinkOptions {
  prisma: Pick<PrismaService, "$transaction" | "chainCursor">;
  /** Used to open the one connection that holds the stream lock for the life of the process. */
  databaseUrl: string;
  network: "testnet" | "mainnet";
  handler: NewEventsHandler;
  logger: IndexerLogger;
  /** One stream per network; `stellar:<network>:sac-events` unless a test needs another. */
  streamKey?: string;
  /** Wait between attempts to take a lock another instance holds. */
  lockRetryMs?: number;
  transactionTimeoutMs?: number;
}

/**
 * The processing step (I-02). A page is applied in one transaction: the raw events with `ON CONFLICT DO NOTHING`, the
 * handler for the events that were new, and the cursor, last. If any of them fails nothing of the page is stored.
 *
 * Single writer: a Postgres session advisory lock on a hash of the stream key, taken on a connection of its own and
 * held until `close()`. A second instance polls for it and processes nothing meanwhile. Because a session lock dies
 * with its connection without anyone being told, the cursor update also checks that the stored cursor is still the
 * one the page was read from (compare-and-swap); that holds even if the lock were lost unnoticed.
 */
export class PostgresPageSink implements PageSink {
  readonly streamKey: string;
  private readonly lockKey: string;
  private readonly lockRetryMs: number;
  private readonly timeoutMs: number;
  private lock: pg.Client | undefined;
  private lost = false;

  constructor(private readonly options: PostgresPageSinkOptions) {
    this.streamKey = options.streamKey ?? streamKeyOf(options.network);
    this.lockKey = lockKeyOf(this.streamKey);
    this.lockRetryMs = options.lockRetryMs ?? DEFAULT_LOCK_RETRY_MS;
    this.timeoutMs = options.transactionTimeoutMs ?? DEFAULT_TRANSACTION_TIMEOUT_MS;
  }

  /** Takes the stream lock, waiting for it if another instance holds it, then reads the stored cursor. */
  async resumeCursor(signal: AbortSignal): Promise<string | null> {
    await this.acquireLock(signal);
    const row = await this.options.prisma.chainCursor.findUnique({ where: { streamKey: this.streamKey } });
    return row?.cursor ?? null;
  }

  async accept(page: EventPage): Promise<void> {
    if (this.lock === undefined || this.lost) throw new StreamLockLostError(this.streamKey);
    const events = distinctById(page.events, this.options.logger);
    await this.options.prisma.$transaction(
      async (tx) => {
        const inserted = await this.insertRawEvents(tx, events);
        await this.reportConflicts(tx, events, inserted);
        const fresh = events.filter((event) => inserted.has(event.id));
        if (fresh.length > 0) await this.options.handler.handle(tx, { events: fresh, page });
        await this.moveCursor(tx, page);
      },
      { timeout: this.timeoutMs, maxWait: this.timeoutMs },
    );
  }

  /**
   * Marks the stream as stopped at a gap (I-06). Only the row whose cursor is the one the gap was found at: if the
   * cursor moved meanwhile, nothing is written. The cursor itself is never touched.
   */
  async recordGap(gap: StreamGap): Promise<void> {
    if (this.lock === undefined || this.lost) throw new StreamLockLostError(this.streamKey);
    const marked = await this.options.prisma.chainCursor.updateMany({
      where: { streamKey: this.streamKey, cursor: gap.cursor },
      data: { status: "gap", gapFrom: gap.from, gapTo: gap.nodeOldestLedger, gapDetectedAt: new Date() },
    });
    if (marked.count !== 1)
      this.options.logger.warn({ streamKey: this.streamKey }, "the gap was not recorded: the stored cursor is not the one it was found at");
  }

  /** Ends the lock connection, which releases the lock. Safe to call twice. */
  async close(): Promise<void> {
    const client = this.lock;
    this.lock = undefined;
    if (client !== undefined) await client.end().catch(() => undefined);
  }

  // --- the lock ----------------------------------------------------------------------------------------

  private async acquireLock(signal: AbortSignal): Promise<void> {
    if (this.lock !== undefined) return;
    const client = new pg.Client({ connectionString: this.options.databaseUrl, keepAlive: true, application_name: "muxpay-indexer" });
    // An idle connection that the server ends reports it as an 'error' event; without a listener that would crash the process.
    client.on("error", (error) => this.noteLockLost(error));
    client.on("end", () => this.noteLockLost());
    try {
      await client.connect();
      let announced = false;
      while (!(await this.tryLock(client))) {
        if (!announced) {
          this.options.logger.warn({ streamKey: this.streamKey }, "another instance holds the stream lock; waiting, nothing is processed meanwhile");
          announced = true;
        }
        await pause(this.lockRetryMs, signal);
        if (signal.aborted) throw new StreamLockAbortedError();
      }
    } catch (error) {
      await client.end().catch(() => undefined);
      throw error;
    }
    this.lock = client;
    this.lost = false;
    this.options.logger.info({ streamKey: this.streamKey }, "stream lock taken");
  }

  private async tryLock(client: pg.Client): Promise<boolean> {
    const result = await client.query<{ locked: boolean }>("SELECT pg_try_advisory_lock($1::bigint) AS locked", [this.lockKey]);
    return result.rows[0]?.locked === true;
  }

  private noteLockLost(error?: Error): void {
    // `lock` is cleared first by close() and is not set yet while waiting, so neither of those is reported as a loss.
    if (this.lock === undefined || this.lost) return;
    this.lost = true;
    this.options.logger.error({ streamKey: this.streamKey, error: error?.message }, "the connection holding the stream lock ended");
  }

  // --- one page ----------------------------------------------------------------------------------------

  /** Returns the ids of the events that were new. The statement is atomic and the batch is one round trip. */
  private async insertRawEvents(tx: Prisma.TransactionClient, events: RpcContractEvent[]): Promise<Set<string>> {
    if (events.length === 0) return new Set();
    const closedAt = events.map((event) => isoOf(event));
    const rows = await tx.$queryRaw<{ event_id: string }[]>`
      INSERT INTO raw_events (network, event_id, ledger, closed_at, tx_hash, contract_id, topics, value)
      SELECT ${this.options.network}::network, e.event_id, e.ledger, e.closed_at::timestamptz, e.tx_hash, e.contract_id, e.topics::jsonb, e.value
      FROM unnest(
        ${events.map((event) => event.id)}::text[],
        ${events.map((event) => event.ledger)}::int[],
        ${closedAt}::text[],
        ${events.map((event) => event.txHash)}::text[],
        ${events.map((event) => event.contractId)}::text[],
        ${events.map((event) => JSON.stringify(event.topic))}::text[],
        ${events.map((event) => event.value)}::text[]
      ) AS e(event_id, ledger, closed_at, tx_hash, contract_id, topics, value)
      ON CONFLICT (network, event_id) DO NOTHING
      RETURNING event_id`;
    return new Set(rows.map((row) => row.event_id));
  }

  /**
   * An event the database already held should be identical to the one the node sent now. If it is not, one of the two
   * is wrong (a reorganisation the protocol rules out, or a different network behind the endpoint). The stored row is
   * never overwritten and the page still proceeds: the alert is for a person to look at.
   */
  private async reportConflicts(tx: Prisma.TransactionClient, events: RpcContractEvent[], inserted: Set<string>): Promise<void> {
    const known = events.filter((event) => !inserted.has(event.id));
    if (known.length === 0) return;
    const rows = await tx.rawEvent.findMany({ where: { network: this.options.network, eventId: { in: known.map((event) => event.id) } } });
    const stored = new Map(rows.map((row) => [row.eventId, row]));
    for (const event of known) {
      const row = stored.get(event.id);
      if (row === undefined) continue;
      const differs = [
        row.txHash !== event.txHash && "txHash",
        row.contractId !== event.contractId && "contractId",
        row.value !== event.value && "value",
        JSON.stringify(row.topics) !== JSON.stringify(event.topic) && "topic",
        row.ledger !== event.ledger && "ledger",
      ].filter((field): field is string => field !== false);
      if (differs.length > 0) {
        this.options.logger.error(
          { eventId: event.id, fields: differs },
          "CRITICAL: an event the node sent again differs from the stored one; the stored row was kept",
        );
      }
    }
  }

  /**
   * Compare-and-swap: the stored cursor must still be the one this page was read from. The first page of a stream
   * inserts the row and fails if one exists already.
   */
  private async moveCursor(tx: Prisma.TransactionClient, page: EventPage): Promise<void> {
    const lastLedger = ledgerOfEventId(page.cursor);
    if (lastLedger === null) throw new RangeError("The page's cursor is not an event id.");
    const { network } = this.options;
    const moved =
      page.previousCursor === null
        ? await tx.chainCursor.createMany({
            data: [{ streamKey: this.streamKey, network, cursor: page.cursor, lastLedger, latestLedger: page.latestLedger }],
            skipDuplicates: true,
          })
        : await tx.chainCursor.updateMany({
            where: { streamKey: this.streamKey, cursor: page.previousCursor },
            // A page that applies means the node served what the stream needed: whatever gap was recorded is over.
            data: {
              cursor: page.cursor,
              lastLedger,
              latestLedger: page.latestLedger,
              updatedAt: new Date(),
              status: "running",
              gapFrom: null,
              gapTo: null,
              gapDetectedAt: null,
            },
          });
    if (moved.count !== 1) throw new CursorConflictError(this.streamKey, page.previousCursor);
  }
}

/** One stream per network (a second stream is post-MVP): the name `accept-gap` and the monitoring look for. */
export function streamKeyOf(network: "testnet" | "mainnet"): string {
  return `stellar:${network}:sac-events`;
}

/** A signed 64-bit integer from the stream key, the form `pg_try_advisory_lock(bigint)` takes. Stable across runs. */
export function lockKeyOf(streamKey: string): string {
  return createHash("sha256")
    .update(LOCK_NAMESPACE + streamKey)
    .digest()
    .readBigInt64BE(0)
    .toString();
}

/** The node should not repeat an id inside a page; if it does, the first copy wins, as it would in the database. */
function distinctById(events: RpcContractEvent[], logger: IndexerLogger): RpcContractEvent[] {
  const seen = new Set<string>();
  const out: RpcContractEvent[] = [];
  for (const event of events) {
    if (seen.has(event.id)) {
      logger.warn({ eventId: event.id }, "the node repeated an event id inside one page; the first copy is used");
      continue;
    }
    seen.add(event.id);
    out.push(event);
  }
  return out;
}

function isoOf(event: RpcContractEvent): string {
  const time = Date.parse(event.ledgerClosedAt);
  if (Number.isNaN(time)) throw new RangeError("An event has a ledgerClosedAt that is not a timestamp.");
  return new Date(time).toISOString();
}

/** Resolves after `ms`, or as soon as the signal aborts. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}
