/**
 * Errors of the RPC client. A caller decides what to do from `kind` alone:
 *
 *   unavailable   every retry failed (network, timeout, 5xx, 429, garbage answer). Safe to try again later.
 *   out_of_range  the ledger or cursor asked for is outside the node's window. Not retried: it is the gap signal (VF-29).
 *   limit         the node refused the request as too heavy. Not retried: shrink the ledger span and ask again (VF-29).
 *   request       the request itself is wrong or refused (bad params, unknown method, 401/403/404, redirect). Not retried.
 *   aborted       the caller's AbortSignal fired.
 *
 * Messages never contain an endpoint URL beyond its origin (a provider key often lives in the path), request
 * parameters or headers.
 */
export type RpcErrorKind = "unavailable" | "out_of_range" | "limit" | "request" | "aborted";

/** Why one attempt failed in a way that is worth retrying. */
export type RetryReason = "timeout" | "network" | "http_408" | "http_429" | "http_5xx" | "rpc_internal" | "invalid_response";

export abstract class RpcError extends Error {
  abstract readonly kind: RpcErrorKind;
  /** The endpoint that produced the failure, as `<index>:<origin>`. Absent when no request was sent. */
  readonly endpoint: string | undefined;

  protected constructor(message: string, endpoint?: string) {
    super(message);
    this.name = new.target.name;
    this.endpoint = endpoint;
  }
}

export class RpcUnavailableError extends RpcError {
  readonly kind = "unavailable";
  readonly attempts: number;
  /** Why the last attempt failed. */
  readonly reason: RetryReason;
  /** Endpoints that were tried, in order, as `<index>:<origin>`. */
  readonly endpointsTried: readonly string[];

  constructor(attempts: number, reason: RetryReason, endpointsTried: readonly string[]) {
    super(`RPC unavailable after ${attempts} attempt${attempts === 1 ? "" : "s"} (last failure: ${reason})`, endpointsTried[endpointsTried.length - 1]);
    this.attempts = attempts;
    this.reason = reason;
    this.endpointsTried = endpointsTried;
  }
}

export class RpcOutOfRangeError extends RpcError {
  readonly kind = "out_of_range";
  /** The node's oldest ledger, when its message said so. */
  readonly oldestLedger: number | null;
  /** The node's latest ledger, when its message said so. */
  readonly latestLedger: number | null;

  constructor(oldestLedger: number | null, latestLedger: number | null, endpoint: string) {
    super(
      oldestLedger === null || latestLedger === null
        ? "The requested ledger or cursor is outside the node's range"
        : `The requested ledger or cursor is outside the node's range ${oldestLedger} - ${latestLedger}`,
      endpoint,
    );
    this.oldestLedger = oldestLedger;
    this.latestLedger = latestLedger;
  }
}

export class RpcLimitError extends RpcError {
  readonly kind = "limit";

  constructor(endpoint: string) {
    super("The node refused the request as exceeding its processing limit; ask for a smaller ledger span", endpoint);
  }
}

export class RpcRequestError extends RpcError {
  readonly kind = "request";
  /** JSON-RPC error code, when the node sent one. */
  readonly code: number | null;
  readonly httpStatus: number | null;
  /** The node's own text, truncated and stripped of control characters. */
  readonly detail: string;

  constructor(detail: string, opts: { code?: number; httpStatus?: number; endpoint?: string } = {}) {
    super(`RPC request rejected: ${detail}`, opts.endpoint);
    this.code = opts.code ?? null;
    this.httpStatus = opts.httpStatus ?? null;
    this.detail = detail;
  }
}

export class RpcAbortedError extends RpcError {
  readonly kind = "aborted";

  constructor() {
    super("The RPC call was aborted by the caller");
  }
}

/** The client was configured with something unusable. Thrown by the constructor, never by a call. */
export class RpcConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RpcConfigError";
  }
}

export function isRpcError(value: unknown): value is RpcError {
  return value instanceof RpcError;
}

/** Text that came from the network, made safe to put in an error or a log line. */
export function sanitizeRemoteText(value: unknown, max = 200): string {
  const text = typeof value === "string" ? value : "";
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}...` : clean;
}
