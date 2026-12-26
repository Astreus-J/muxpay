import {
  RpcAbortedError,
  RpcConfigError,
  RpcLimitError,
  RpcOutOfRangeError,
  RpcRequestError,
  RpcUnavailableError,
  sanitizeRemoteText,
  type RetryReason,
} from "./rpc-errors.js";
import type { RpcContractEvent } from "./sac-event.js";

/**
 * Typed JSON-RPC client for Stellar RPC with a per-call timeout, bounded retries with jitter and ordered failover.
 *
 * It speaks JSON-RPC over `fetch` rather than through the SDK's `rpc.Server`, for three measured reasons (VF-48):
 * the SDK reports failures in four unrelated shapes (an AxiosError, a bare `{code, message}` object, a TypeError
 * when the body is not JSON-RPC, a "fetch failed"), its timeout is per client rather than per call, and its
 * `getEvents` decodes and validates the events, which loses the raw XDR the event parser (S-03) reads and throws
 * on contracts it does not like. The SDK stays the tool for decoding XDR in the callers.
 *
 * Nothing here imports Nest. Logging goes through an injected interface.
 */

export interface RpcLogger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export interface RpcClientOptions {
  /** Ordered by preference: the first is used whenever it is healthy. */
  endpoints: readonly string[];
  /** Sent on every request, for example a provider key. Never logged. */
  headers?: Readonly<Record<string, string>>;
  /** Per attempt, in milliseconds. Default 10000. */
  timeoutMs?: number;
  /** Attempts per call, across endpoints. Default 4. */
  maxAttempts?: number;
  /** Consecutive failures that take an endpoint out of rotation. Default 3. */
  failoverAfter?: number;
  /** How long an endpoint stays out of rotation, in milliseconds. Default 30000. */
  cooldownMs?: number;
  /** Delay before a retry: exponential from `baseMs`, capped at `maxMs`, with jitter. Defaults 200 and 5000. */
  backoff?: { baseMs?: number; maxMs?: number };
  /** Plain http is refused for anything but loopback unless this is set. Default false. */
  allowInsecureHttp?: boolean;
  logger?: RpcLogger;
  /** Test seams. */
  fetch?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
  now?: () => number;
}

export interface CallOptions {
  signal?: AbortSignal;
}

export interface EventFilter {
  type?: "contract" | "system" | "diagnostic";
  /** At most 5 (VF-29). */
  contractIds?: string[];
  /** Base64 XDR segments, or `"*"` and `"**"` wildcards. */
  topics?: string[][];
}

/**
 * Either `startLedger` (and optionally `endLedger`, exclusive) or `cursor`. The node refuses to combine them
 * (VF-28), so the client does too, before any network call.
 */
export interface GetEventsRequest {
  startLedger?: number;
  endLedger?: number;
  cursor?: string;
  /** 1 to 10000. */
  limit?: number;
  /** At most 5 (VF-29). */
  filters: EventFilter[];
}

export interface GetEventsResponse {
  events: RpcContractEvent[];
  /**
   * Where to resume. Store it after every page, including an empty one: an empty page still advances it (VF-28).
   */
  cursor: string;
  latestLedger: number;
  oldestLedger: number;
  latestLedgerCloseTime?: string;
  oldestLedgerCloseTime?: string;
}

export interface GetHealthResponse {
  status: string;
  latestLedger: number;
  oldestLedger: number;
  ledgerRetentionWindow: number;
  latestLedgerCloseTime?: string;
  oldestLedgerCloseTime?: string;
}

export interface GetLatestLedgerResponse {
  id: string;
  protocolVersion: number;
  sequence: number;
  closeTime?: string;
}

export interface GetVersionInfoResponse {
  version: string;
  commitHash: string;
  buildTimestamp: string;
  captiveCoreVersion: string;
  protocolVersion: number;
}

export interface LedgerEntryResult {
  /** Base64 XDR `LedgerKey`. */
  key: string;
  /** Base64 XDR `LedgerEntryData`. */
  xdr: string;
  lastModifiedLedgerSeq: number;
  liveUntilLedgerSeq?: number;
}

export interface GetLedgerEntriesResponse {
  /** Keys with no live entry are simply absent. */
  entries: LedgerEntryResult[];
  latestLedger: number;
}

export interface EndpointStatus {
  /** `<index>:<origin>`. */
  endpoint: string;
  consecutiveFailures: number;
  /** True while the endpoint is out of rotation. */
  cooling: boolean;
}

const MAX_EVENTS_LIMIT = 10_000;
const MAX_FILTERS = 5;
const MAX_CONTRACT_IDS = 5;
const MAX_LEDGER_KEYS = 200;
const LEDGER_RANGE = /startLedger must be within the ledger range: (\d+) - (\d+)/;

/** A response that does not have the shape JSON-RPC and the method promise. Retryable: a proxy's page, a truncated body. */
class InvalidResponse extends Error {}

type Failure = { retry: true; reason: RetryReason; retryAfterMs?: number };
type Attempt = { ok: true; result: unknown } | { ok: false; failure: Failure };

interface EndpointState {
  url: string;
  label: string;
  consecutiveFailures: number;
  coolingUntil: number;
}

export class RpcClient {
  private readonly endpoints: EndpointState[];
  private readonly headers: Record<string, string>;
  private readonly timeoutMs: number;
  private readonly maxAttempts: number;
  private readonly failoverAfter: number;
  private readonly cooldownMs: number;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly logger: RpcLogger | undefined;
  private readonly fetchFn: typeof fetch;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly random: () => number;
  private readonly now: () => number;
  private lastUsed = -1;

  constructor(options: RpcClientOptions) {
    if (options.endpoints.length === 0) throw new RpcConfigError("At least one RPC endpoint is required.");
    const seen = new Set<string>();
    this.endpoints = options.endpoints.map((raw, index) => {
      let url: URL;
      try {
        url = new URL(raw);
      } catch {
        // The text may hold a key, so it is not repeated.
        throw new RpcConfigError(`RPC endpoint #${index} is not a valid URL.`);
      }
      const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
      if (url.protocol !== "https:" && !(url.protocol === "http:" && (loopback || options.allowInsecureHttp === true))) {
        throw new RpcConfigError(`RPC endpoint #${index} must use https (http is allowed only for loopback or with allowInsecureHttp).`);
      }
      if (seen.has(url.href)) throw new RpcConfigError(`RPC endpoint #${index} is listed twice.`);
      seen.add(url.href);
      return { url: url.href, label: `${index}:${url.origin}`, consecutiveFailures: 0, coolingUntil: 0 };
    });
    this.headers = { ...(options.headers ?? {}), "content-type": "application/json" };
    this.timeoutMs = positiveInt("timeoutMs", options.timeoutMs ?? 10_000);
    this.maxAttempts = positiveInt("maxAttempts", options.maxAttempts ?? 4);
    this.failoverAfter = positiveInt("failoverAfter", options.failoverAfter ?? 3);
    this.cooldownMs = positiveInt("cooldownMs", options.cooldownMs ?? 30_000);
    this.backoffBaseMs = positiveInt("backoff.baseMs", options.backoff?.baseMs ?? 200);
    this.backoffMaxMs = positiveInt("backoff.maxMs", options.backoff?.maxMs ?? 5_000);
    if (this.backoffMaxMs < this.backoffBaseMs) throw new RpcConfigError("backoff.maxMs must not be below backoff.baseMs.");
    this.logger = options.logger;
    this.fetchFn = options.fetch ?? fetch;
    this.sleepFn = options.sleep ?? defaultSleep;
    this.random = options.random ?? Math.random;
    this.now = options.now ?? Date.now;
  }

  getHealth(options?: CallOptions): Promise<GetHealthResponse> {
    return this.call("getHealth", undefined, parseHealth, options);
  }

  getLatestLedger(options?: CallOptions): Promise<GetLatestLedgerResponse> {
    return this.call("getLatestLedger", undefined, parseLatestLedger, options);
  }

  getVersionInfo(options?: CallOptions): Promise<GetVersionInfoResponse> {
    return this.call("getVersionInfo", undefined, parseVersionInfo, options);
  }

  /** `keys` are base64 XDR `LedgerKey`s, at most 200 per call. */
  async getLedgerEntries(keys: readonly string[], options?: CallOptions): Promise<GetLedgerEntriesResponse> {
    if (keys.length === 0 || keys.length > MAX_LEDGER_KEYS || keys.some((k) => typeof k !== "string" || k.length === 0)) {
      throw new RpcRequestError(`getLedgerEntries takes 1 to ${MAX_LEDGER_KEYS} non-empty keys.`);
    }
    return this.call("getLedgerEntries", { keys }, parseLedgerEntries, options);
  }

  async getEvents(request: GetEventsRequest, options?: CallOptions): Promise<GetEventsResponse> {
    return this.call("getEvents", buildEventsParams(request), parseEvents, options);
  }

  /** Where each endpoint stands, for metrics and logs. */
  endpointStatus(): EndpointStatus[] {
    const now = this.now();
    return this.endpoints.map((e) => ({ endpoint: e.label, consecutiveFailures: e.consecutiveFailures, cooling: e.coolingUntil > now }));
  }

  private async call<T>(method: string, params: unknown, parse: (result: unknown) => T, options?: CallOptions): Promise<T> {
    const signal = options?.signal;
    const tried: string[] = [];
    let reason: RetryReason = "network";
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      if (signal?.aborted) throw new RpcAbortedError();
      const endpoint = this.pick();
      if (tried[tried.length - 1] !== endpoint.label) tried.push(endpoint.label);
      if (this.lastUsed !== -1 && this.endpoints[this.lastUsed] !== endpoint)
        this.logger?.info("rpc endpoint switched", { from: this.endpoints[this.lastUsed]?.label, to: endpoint.label });
      this.lastUsed = this.endpoints.indexOf(endpoint);

      const outcome = await this.attemptOnce(endpoint, method, params, signal);
      if (outcome.ok) {
        try {
          const parsed = parse(outcome.result);
          endpoint.consecutiveFailures = 0;
          endpoint.coolingUntil = 0;
          return parsed;
        } catch (error) {
          if (!(error instanceof InvalidResponse)) throw error;
          this.recordFailure(endpoint);
          reason = "invalid_response";
          this.logger?.warn("rpc attempt failed", { method, endpoint: endpoint.label, attempt, reason, detail: sanitizeRemoteText(error.message) });
          if (attempt < this.maxAttempts) await this.backoff(attempt, undefined, signal);
          continue;
        }
      }
      reason = outcome.failure.reason;
      this.recordFailure(endpoint);
      this.logger?.warn("rpc attempt failed", { method, endpoint: endpoint.label, attempt, reason });
      if (attempt < this.maxAttempts) await this.backoff(attempt, outcome.failure.retryAfterMs, signal);
    }
    throw new RpcUnavailableError(this.maxAttempts, reason, tried);
  }

  /** One HTTP round trip. Returns the JSON-RPC result, a retryable failure, or throws a typed non-retryable error. */
  private async attemptOnce(endpoint: EndpointState, method: string, params: unknown, userSignal: AbortSignal | undefined): Promise<Attempt> {
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const signal = userSignal === undefined ? timeoutSignal : AbortSignal.any([timeoutSignal, userSignal]);
    let status: number;
    let retryAfter: string | null;
    let text: string;
    try {
      const response = await this.fetchFn(endpoint.url, {
        method: "POST",
        headers: this.headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params === undefined ? {} : { params }) }),
        signal,
        // A redirect would carry the headers (a provider key) to another origin.
        redirect: "manual",
      });
      status = response.status;
      retryAfter = response.headers.get("retry-after");
      text = await response.text();
    } catch {
      if (userSignal?.aborted === true) throw new RpcAbortedError();
      return { ok: false, failure: { retry: true, reason: timeoutSignal.aborted ? "timeout" : "network" } };
    }

    if (status >= 300 && status < 400)
      throw new RpcRequestError("The endpoint redirects; configure the final URL.", { httpStatus: status, endpoint: endpoint.label });
    if (status === 408) return { ok: false, failure: { retry: true, reason: "http_408" } };
    if (status === 429) return { ok: false, failure: withRetryAfter({ retry: true, reason: "http_429" }, retryAfter, this.now()) };
    if (status >= 500) return { ok: false, failure: withRetryAfter({ retry: true, reason: "http_5xx" }, retryAfter, this.now()) };
    if (status < 200 || status >= 300) throw new RpcRequestError(`HTTP ${status}`, { httpStatus: status, endpoint: endpoint.label });

    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return { ok: false, failure: { retry: true, reason: "invalid_response" } };
    }
    if (!isObject(body)) return { ok: false, failure: { retry: true, reason: "invalid_response" } };

    if ("error" in body) {
      const error = body["error"];
      if (!isObject(error) || typeof error["code"] !== "number" || typeof error["message"] !== "string")
        return { ok: false, failure: { retry: true, reason: "invalid_response" } };
      const code = error["code"];
      const message = error["message"];
      // An internal error means the node is struggling: it counts against the endpoint.
      if (code === -32603) return { ok: false, failure: { retry: true, reason: "rpc_internal" } };
      // Any other JSON-RPC answer means the node is up, whatever it said.
      endpoint.consecutiveFailures = 0;
      endpoint.coolingUntil = 0;
      if (code === -32001) throw new RpcLimitError(endpoint.label);
      if (code === -32600) {
        const range = LEDGER_RANGE.exec(message);
        if (range !== null) throw new RpcOutOfRangeError(Number(range[1]), Number(range[2]), endpoint.label);
      }
      throw new RpcRequestError(sanitizeRemoteText(message), { code, endpoint: endpoint.label });
    }
    if (!("result" in body)) return { ok: false, failure: { retry: true, reason: "invalid_response" } };
    return { ok: true, result: body["result"] };
  }

  /** The most preferred endpoint that is in rotation; if all are cooling, the one that comes back first. */
  private pick(): EndpointState {
    const now = this.now();
    const ready = this.endpoints.find((e) => e.coolingUntil <= now);
    if (ready !== undefined) return ready;
    return this.endpoints.reduce((best, e) => (e.coolingUntil < best.coolingUntil ? e : best));
  }

  private recordFailure(endpoint: EndpointState): void {
    endpoint.consecutiveFailures++;
    if (endpoint.consecutiveFailures >= this.failoverAfter) {
      const wasCooling = endpoint.coolingUntil > this.now();
      endpoint.coolingUntil = this.now() + this.cooldownMs;
      if (!wasCooling)
        this.logger?.warn("rpc endpoint out of rotation", {
          endpoint: endpoint.label,
          consecutiveFailures: endpoint.consecutiveFailures,
          cooldownMs: this.cooldownMs,
        });
    }
  }

  private async backoff(attempt: number, retryAfterMs: number | undefined, signal: AbortSignal | undefined): Promise<void> {
    const ceiling = Math.min(this.backoffMaxMs, this.backoffBaseMs * 2 ** (attempt - 1));
    // Half fixed, half random: retries never fire back to back, and clients do not retry in step.
    const jittered = Math.floor(ceiling / 2 + this.random() * (ceiling / 2));
    const delay = Math.max(jittered, Math.min(retryAfterMs ?? 0, this.backoffMaxMs));
    try {
      await this.sleepFn(delay, signal);
    } catch {
      if (signal?.aborted === true) throw new RpcAbortedError();
      throw new RpcRequestError("The sleep used between retries failed.");
    }
    if (signal?.aborted === true) throw new RpcAbortedError();
  }
}

// --- request building --------------------------------------------------------------------------------------

function buildEventsParams(request: GetEventsRequest): Record<string, unknown> {
  const { startLedger, endLedger, cursor, limit, filters } = request;
  const bad = (detail: string): never => {
    throw new RpcRequestError(detail);
  };
  const isLedger = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  if (cursor !== undefined && (startLedger !== undefined || endLedger !== undefined)) bad("A cursor cannot be combined with startLedger or endLedger.");
  if (cursor === undefined && startLedger === undefined) bad("Either startLedger or cursor is required.");
  if (cursor !== undefined && (typeof cursor !== "string" || cursor.length === 0)) bad("cursor must be a non-empty string.");
  if (startLedger !== undefined && !isLedger(startLedger)) bad("startLedger must be a non-negative integer.");
  if (endLedger !== undefined && !isLedger(endLedger)) bad("endLedger must be a non-negative integer.");
  if (endLedger !== undefined && startLedger !== undefined && endLedger < startLedger) bad("endLedger must not be below startLedger.");
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_EVENTS_LIMIT))
    bad(`limit must be an integer from 1 to ${MAX_EVENTS_LIMIT}.`);
  if (!Array.isArray(filters)) bad("filters must be an array.");
  if (filters.length > MAX_FILTERS) bad(`At most ${MAX_FILTERS} filters per call.`);
  for (const filter of filters) {
    if ((filter.contractIds?.length ?? 0) > MAX_CONTRACT_IDS) bad(`At most ${MAX_CONTRACT_IDS} contract ids per filter.`);
  }
  const pagination: Record<string, unknown> = {};
  if (cursor !== undefined) pagination["cursor"] = cursor;
  if (limit !== undefined) pagination["limit"] = limit;
  return {
    ...(startLedger === undefined ? {} : { startLedger }),
    ...(endLedger === undefined ? {} : { endLedger }),
    filters,
    ...(Object.keys(pagination).length === 0 ? {} : { pagination }),
  };
}

// --- response parsing ------------------------------------------------------------------------------------

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireObject(value: unknown, what: string): Record<string, unknown> {
  if (!isObject(value)) throw new InvalidResponse(`${what} is not an object`);
  return value;
}

function reqString(o: Record<string, unknown>, key: string): string {
  const v = o[key];
  if (typeof v !== "string") throw new InvalidResponse(`${key} is not a string`);
  return v;
}

function reqInt(o: Record<string, unknown>, key: string): number {
  const v = o[key];
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) throw new InvalidResponse(`${key} is not a non-negative integer`);
  return v;
}

function optString(o: Record<string, unknown>, key: string): string | undefined {
  const v = o[key];
  if (v === undefined) return undefined;
  if (typeof v !== "string") throw new InvalidResponse(`${key} is not a string`);
  return v;
}

function optInt(o: Record<string, unknown>, key: string): number | undefined {
  const v = o[key];
  if (v === undefined) return undefined;
  return reqInt(o, key);
}

/** Copies the optional fields that are present, so absent ones stay absent. */
function withOptional<T extends object>(base: T, extra: Record<string, string | number | undefined>): T {
  const out: object = { ...base };
  for (const [k, v] of Object.entries(extra)) if (v !== undefined) Object.assign(out, { [k]: v });
  return out as T;
}

function parseHealth(result: unknown): GetHealthResponse {
  const o = requireObject(result, "getHealth result");
  return withOptional(
    {
      status: reqString(o, "status"),
      latestLedger: reqInt(o, "latestLedger"),
      oldestLedger: reqInt(o, "oldestLedger"),
      ledgerRetentionWindow: reqInt(o, "ledgerRetentionWindow"),
    },
    { latestLedgerCloseTime: optString(o, "latestLedgerCloseTime"), oldestLedgerCloseTime: optString(o, "oldestLedgerCloseTime") },
  );
}

function parseLatestLedger(result: unknown): GetLatestLedgerResponse {
  const o = requireObject(result, "getLatestLedger result");
  return withOptional(
    { id: reqString(o, "id"), protocolVersion: reqInt(o, "protocolVersion"), sequence: reqInt(o, "sequence") },
    { closeTime: optString(o, "closeTime") },
  );
}

function parseVersionInfo(result: unknown): GetVersionInfoResponse {
  const o = requireObject(result, "getVersionInfo result");
  return {
    version: reqString(o, "version"),
    commitHash: reqString(o, "commitHash"),
    buildTimestamp: reqString(o, "buildTimestamp"),
    captiveCoreVersion: reqString(o, "captiveCoreVersion"),
    protocolVersion: reqInt(o, "protocolVersion"),
  };
}

function parseLedgerEntries(result: unknown): GetLedgerEntriesResponse {
  const o = requireObject(result, "getLedgerEntries result");
  const raw = o["entries"];
  // The node sends an empty list when none of the keys is live (VF-48); null is accepted too, defensively.
  if (raw !== null && !Array.isArray(raw)) throw new InvalidResponse("entries is not a list");
  const entries = (raw ?? []).map((item: unknown): LedgerEntryResult => {
    const e = requireObject(item, "a ledger entry");
    return withOptional(
      { key: reqString(e, "key"), xdr: reqString(e, "xdr"), lastModifiedLedgerSeq: reqInt(e, "lastModifiedLedgerSeq") },
      { liveUntilLedgerSeq: optInt(e, "liveUntilLedgerSeq") },
    );
  });
  return { entries, latestLedger: reqInt(o, "latestLedger") };
}

function parseEvents(result: unknown): GetEventsResponse {
  const o = requireObject(result, "getEvents result");
  const raw = o["events"];
  if (!Array.isArray(raw)) throw new InvalidResponse("events is not a list");
  // Only the envelope is checked. A bad event is the parser's to report (S-03), not a reason to lose its page.
  for (const event of raw as unknown[]) if (!isObject(event)) throw new InvalidResponse("an event is not an object");
  return withOptional(
    { events: raw as RpcContractEvent[], cursor: reqString(o, "cursor"), latestLedger: reqInt(o, "latestLedger"), oldestLedger: reqInt(o, "oldestLedger") },
    { latestLedgerCloseTime: optString(o, "latestLedgerCloseTime"), oldestLedgerCloseTime: optString(o, "oldestLedgerCloseTime") },
  );
}

// --- small helpers -----------------------------------------------------------------------------------------

function positiveInt(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new RpcConfigError(`${name} must be a positive integer.`);
  return value;
}

function withRetryAfter(failure: Failure, header: string | null, now: number): Failure {
  if (header === null) return failure;
  const seconds = /^\d+$/.test(header.trim()) ? Number(header.trim()) : Number.NaN;
  const ms = Number.isNaN(seconds) ? Date.parse(header) - now : seconds * 1000;
  return Number.isFinite(ms) && ms > 0 ? { ...failure, retryAfterMs: ms } : failure;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) return reject(new Error("aborted"));
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
