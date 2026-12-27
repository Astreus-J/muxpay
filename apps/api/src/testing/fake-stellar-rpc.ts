import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A Stellar RPC node in memory, for indexer tests. It answers `getHealth`, `getLatestLedger` and `getEvents` over HTTP
 * JSON-RPC and follows the behaviour measured against the public nodes (docs/research/technical-validation.md):
 * event ids are `<19-digit TOID>-<10-digit index>` (VF-27); the cursor of a full page is the last event id and that of
 * a short page is the end of the scanned span, so an empty page still advances it (VF-28); a cursor cannot be combined
 * with a ledger range; a start ledger or cursor outside the retention window is `-32600` (VF-29).
 *
 * Faults are scripted per method: the next calls answer an HTTP error, a JSON-RPC error, garbage, a hang or a dropped
 * connection, then the node behaves again.
 */

export interface FakeEventInput {
  ledger: number;
  contractId: string;
  /** Base64 XDR `ScVal`s. */
  topic: string[];
  /** Base64 XDR `ScVal`. */
  value: string;
  txHash?: string;
  transactionIndex?: number;
  operationIndex?: number;
  type?: "contract" | "system" | "diagnostic";
}

export interface FakeEvent {
  id: string;
  type: string;
  ledger: number;
  ledgerClosedAt: string;
  contractId: string;
  txHash: string;
  transactionIndex: number;
  operationIndex: number;
  topic: string[];
  value: string;
}

export type Fault = { http: number; body?: string } | { rpcError: { code: number; message: string; data?: unknown } } | "garbage" | "hang" | "drop";

export interface FakeRpcOptions {
  latestLedger: number;
  /** Ledgers kept. Default 120,960, the stock window of about 7 days (VF-26). */
  retentionLedgers?: number;
  /** Ledgers one `getEvents` call may scan. Default 10,000 (VF-29). */
  maxScanLedgers?: number;
}

export interface RecordedRequest {
  method: string;
  params: unknown;
}

const DEFAULT_RETENTION = 120_960;
const DEFAULT_MAX_SCAN = 10_000;
const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 10_000;
const MAX_FILTERS = 5;
const SECONDS_PER_LEDGER = 5;
const EPOCH_MS = Date.UTC(2026, 0, 1);
const EVENT_ID = /^(\d{19})-(\d{10})$/;
const LAST_EVENT_INDEX = 4_294_967_295;

class RpcFailure extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

/** Transaction Object ID: the ledger in the high 32 bits, then the transaction and operation (VF-27). */
const toid = (ledger: number, transactionIndex: number, operationIndex: number): bigint =>
  (BigInt(ledger) << 32n) | (BigInt(transactionIndex) << 12n) | BigInt(operationIndex);

const eventId = (id: bigint, index: number): string => `${id.toString().padStart(19, "0")}-${index.toString().padStart(10, "0")}`;
const ledgerOfEventId = (id: string): number => Number(BigInt(id.slice(0, 19)) >> 32n);
const closeTimeOf = (ledger: number): string => new Date(EPOCH_MS + ledger * SECONDS_PER_LEDGER * 1000).toISOString();
const unixCloseTimeOf = (ledger: number): string => String((EPOCH_MS + ledger * SECONDS_PER_LEDGER * 1000) / 1000);

interface EventFilterParams {
  type?: string;
  contractIds?: string[];
  topics?: string[][];
}

/** `*` matches one segment, `**` matches the rest (only as the last segment). */
function topicsMatch(pattern: string[], topic: string[]): boolean {
  for (const [i, segment] of pattern.entries()) {
    if (segment === "**") return true;
    if (i >= topic.length || (segment !== "*" && segment !== topic[i])) return false;
  }
  return pattern.length === topic.length;
}

const matchesFilter = (event: FakeEvent, filter: EventFilterParams): boolean =>
  (filter.type === undefined || filter.type === event.type) &&
  (filter.contractIds === undefined || filter.contractIds.length === 0 || filter.contractIds.includes(event.contractId)) &&
  (filter.topics === undefined || filter.topics.length === 0 || filter.topics.some((pattern) => topicsMatch(pattern, event.topic)));

export class FakeStellarRpc {
  /** Every request received, in order, faults included. */
  readonly requests: RecordedRequest[] = [];
  /** `http://127.0.0.1:<port>/`, once started. */
  url = "";

  private readonly events: FakeEvent[] = [];
  private readonly faults = new Map<string, Fault[]>();
  private readonly indexInOperation = new Map<bigint, number>();
  private latestLedger: number;
  private readonly retentionLedgers: number;
  private readonly maxScanLedgers: number;
  private server: Server | undefined;

  private constructor(options: FakeRpcOptions) {
    this.latestLedger = options.latestLedger;
    this.retentionLedgers = options.retentionLedgers ?? DEFAULT_RETENTION;
    this.maxScanLedgers = options.maxScanLedgers ?? DEFAULT_MAX_SCAN;
  }

  static async start(options: FakeRpcOptions): Promise<FakeStellarRpc> {
    const rpc = new FakeStellarRpc(options);
    const server = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk: Buffer) => (raw += chunk.toString()));
      req.on("end", () => rpc.handle(raw, () => req.socket.destroy(), res));
    });
    rpc.server = server;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    rpc.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    return rpc;
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  /** The oldest ledger the node still serves. */
  get oldestLedger(): number {
    return Math.max(2, this.latestLedger - this.retentionLedgers + 1);
  }

  /** The latest closed ledger. */
  get tip(): number {
    return this.latestLedger;
  }

  /** Closes ledgers up to `ledger`; the retention window moves with it. */
  advanceTo(ledger: number): void {
    this.latestLedger = Math.max(this.latestLedger, ledger);
  }

  /** Records an event, assigning its id as the node would. Closes its ledger if the tip is behind. */
  addEvent(input: FakeEventInput): FakeEvent {
    const transactionIndex = input.transactionIndex ?? 0;
    const operationIndex = input.operationIndex ?? 0;
    const id = toid(input.ledger, transactionIndex, operationIndex);
    const index = this.indexInOperation.get(id) ?? 0;
    this.indexInOperation.set(id, index + 1);
    const event: FakeEvent = {
      id: eventId(id, index),
      type: input.type ?? "contract",
      ledger: input.ledger,
      ledgerClosedAt: closeTimeOf(input.ledger),
      contractId: input.contractId,
      txHash: input.txHash ?? id.toString(16).padStart(64, "0"),
      transactionIndex,
      operationIndex,
      topic: input.topic,
      value: input.value,
    };
    this.events.push(event);
    this.events.sort((a, b) => (a.id < b.id ? -1 : 1));
    this.advanceTo(input.ledger);
    return event;
  }

  /** The next `times` calls of `method` (or of any method, with `"*"`) fail with `fault`. */
  fail(method: string, fault: Fault, times = 1): void {
    this.faults.set(method, [...(this.faults.get(method) ?? []), ...Array.from({ length: times }, () => fault)]);
  }

  callsTo(method: string): RecordedRequest[] {
    return this.requests.filter((request) => request.method === method);
  }

  private nextFault(method: string): Fault | undefined {
    for (const key of [method, "*"]) {
      const fault = this.faults.get(key)?.shift();
      if (fault !== undefined) return fault;
    }
    return undefined;
  }

  private handle(raw: string, dropConnection: () => void, res: ServerResponse): void {
    let call: { method?: string; params?: unknown; id?: unknown } = {};
    try {
      call = JSON.parse(raw) as typeof call;
    } catch {
      // an unreadable body is answered as an unknown method below
    }
    const method = call.method ?? "";
    this.requests.push({ method, params: call.params });

    const fault = this.nextFault(method);
    if (fault === "hang") return;
    if (fault === "drop") return dropConnection();
    if (fault === "garbage") return void res.writeHead(200, { "content-type": "text/html" }).end("<html>bad gateway</html>");
    if (fault !== undefined && "http" in fault) return void res.writeHead(fault.http, { "content-type": "application/json" }).end(fault.body ?? "");

    const send = (payload: object): void =>
      void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: call.id ?? 1, ...payload }));
    if (fault !== undefined) return send({ error: fault.rpcError });
    try {
      send({ result: this.answer(method, call.params) });
    } catch (err) {
      if (!(err instanceof RpcFailure)) throw err;
      send({ error: { code: err.code, message: err.message, ...(err.data === undefined ? {} : { data: err.data }) } });
    }
  }

  private answer(method: string, params: unknown): object {
    switch (method) {
      case "getHealth":
        return {
          status: "healthy",
          latestLedger: this.latestLedger,
          latestLedgerCloseTime: unixCloseTimeOf(this.latestLedger),
          oldestLedger: this.oldestLedger,
          oldestLedgerCloseTime: unixCloseTimeOf(this.oldestLedger),
          ledgerRetentionWindow: this.retentionLedgers,
        };
      case "getLatestLedger":
        return {
          id: this.latestLedger.toString(16).padStart(64, "0"),
          protocolVersion: 30,
          sequence: this.latestLedger,
          closeTime: unixCloseTimeOf(this.latestLedger),
        };
      case "getEvents":
        return this.getEvents((params ?? {}) as Record<string, unknown>);
      default:
        throw new RpcFailure(-32601, "method not found", method);
    }
  }

  private outOfRange(): RpcFailure {
    return new RpcFailure(-32600, `startLedger must be within the ledger range: ${this.oldestLedger} - ${this.latestLedger}`);
  }

  private getEvents(params: Record<string, unknown>): object {
    const { startLedger, endLedger, filters = [] } = params as { startLedger?: number; endLedger?: number; filters?: EventFilterParams[] };
    const { cursor, limit = DEFAULT_PAGE_SIZE } = (params["pagination"] ?? {}) as { cursor?: string; limit?: number };
    if (limit > MAX_PAGE_SIZE) throw new RpcFailure(-32602, "limit must not exceed 10000");
    if (filters.length > MAX_FILTERS) throw new RpcFailure(-32602, "filters must not exceed 5");
    if (cursor !== undefined && (startLedger !== undefined || endLedger !== undefined))
      throw new RpcFailure(-32602, "ledger ranges and cursor cannot both be set");
    if (cursor !== undefined && !EVENT_ID.test(cursor)) throw new RpcFailure(-32602, "invalid parameters", `invalid event id ${cursor}`);

    const from = cursor === undefined ? (startLedger ?? this.latestLedger) : ledgerOfEventId(cursor);
    if (from < this.oldestLedger || from > this.latestLedger) throw this.outOfRange();
    // The scan ends at the requested end (exclusive), the tip, or the most one call may scan, whichever comes first.
    const to = Math.min(endLedger ?? this.latestLedger + 1, this.latestLedger + 1, from + this.maxScanLedgers);

    const matching = this.events.filter(
      (event) =>
        event.ledger >= from &&
        event.ledger < to &&
        (cursor === undefined || event.id > cursor) &&
        (filters.length === 0 || filters.some((filter) => matchesFilter(event, filter))),
    );
    const page = matching.slice(0, limit);
    const last = page.at(-1);
    const endOfSpan = eventId((BigInt(to) << 32n) - 1n, LAST_EVENT_INDEX);
    return {
      events: page,
      cursor: page.length === limit && last !== undefined ? last.id : endOfSpan,
      latestLedger: this.latestLedger,
      latestLedgerCloseTime: unixCloseTimeOf(this.latestLedger),
      oldestLedger: this.oldestLedger,
      oldestLedgerCloseTime: unixCloseTimeOf(this.oldestLedger),
    };
  }
}
