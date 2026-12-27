import type { ProblemDetails } from "@muxpay/shared";
import { apiErrorFor, MuxPayConnectionError, MuxPayError, type MuxPayApiError } from "./errors.js";

export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_RETRIES = 2;
export const MAX_TIMEOUT_MS = 600_000;
export const MAX_RETRIES_LIMIT = 10;
/** First retry waits about this long; each further retry doubles it, up to BACKOFF_CAP_MS. */
export const BACKOFF_BASE_MS = 500;
export const BACKOFF_CAP_MS = 8_000;
/** A Retry-After longer than this is not waited for: the error goes back to the caller instead. */
export const MAX_RETRY_AFTER_MS = 60_000;

/** The API's versioned prefix; resource paths are relative to it. */
const API_PREFIX = "/v1";
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
/** Hosts where plain http is allowed, so the key never crosses a network unencrypted. */
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
/** Visible ASCII only, so a caller's key cannot inject a header line. */
const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,255}$/;
const API_KEY = /^[\x21-\x7e]+$/;
const HTTP_DATE = /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface HttpClientOptions {
  /** Secret API key (`mpk_...`). Kept in a private field; never part of an error or a log. */
  readonly apiKey: string;
  /** Where the API lives, for example `https://api.example.com`. Required: there is no default host. */
  readonly baseUrl: string;
  /** Per attempt, in milliseconds. Default 10 000. */
  readonly timeoutMs?: number | undefined;
  /** Retries after the first attempt, for network errors, timeouts, 429 and 5xx. Default 2. */
  readonly maxRetries?: number | undefined;
  /** Replaces the global `fetch`, for tests or a custom agent. */
  readonly fetch?: FetchLike | undefined;
}

/** Test seams: how to wait, the random source of the jitter, and how ids are made. */
export interface HttpClientInternals {
  readonly sleep?: (ms: number) => Promise<void>;
  readonly random?: () => number;
  readonly uuid?: () => string;
}

export type Query = Readonly<Record<string, string | number | boolean | undefined>>;

export interface RequestOptions {
  readonly method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  /** Relative to `/v1`, starting with `/`, for example `/customers`. */
  readonly path: string;
  readonly query?: Query | undefined;
  readonly body?: unknown;
  /**
   * Mutating calls get a generated key when this is omitted. The same key is sent on every retry.
   * `false` sends none, for the routes that refuse the header (`POST /webhook-endpoints`); the call is
   * then retried only after a `429`, because repeating it after any other failure could run it twice.
   */
  readonly idempotencyKey?: string | false | undefined;
}

function checkRange(name: string, value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new MuxPayError(`${name} must be a whole number from ${min} to ${max}.`);
  }
  return value;
}

function checkBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new MuxPayError("baseUrl must be an absolute URL, for example https://api.example.com.");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname))) {
    throw new MuxPayError("baseUrl must use https; plain http is allowed only for localhost.");
  }
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    throw new MuxPayError("baseUrl must not contain credentials, a query or a fragment.");
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/**
 * Seconds or an HTTP date, as milliseconds from now; undefined when absent or unreadable.
 * Exported for tests.
 */
export function parseRetryAfter(header: string | null, now: number): number | undefined {
  if (header === null) return undefined;
  const value = header.trim();
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  // Only the HTTP date form (`Wed, 21 Oct 2026 07:28:00 GMT`): Date.parse also reads "1.5" as a date.
  if (!HTTP_DATE.test(value)) return undefined;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

/** Exponential backoff with jitter: a random wait between half and all of base × 2^attempt, capped. */
export function backoffMs(retry: number, random: () => number): number {
  const ceiling = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** retry);
  return ceiling / 2 + (random() * ceiling) / 2;
}

function isProblem(value: unknown): value is ProblemDetails {
  return typeof value === "object" && value !== null && typeof (value as { code?: unknown }).code === "string";
}

/**
 * When a failed attempt may be sent again: `always` when the server refused it before running it (429),
 * `if-repeatable` when it may have run (network error, timeout, 5xx).
 */
type Retry = "always" | "if-repeatable" | "never";

/** The outcome of one attempt: a value, or an error and when trying again is safe and useful. */
type Attempt = { ok: true; value: unknown } | { ok: false; error: MuxPayError; retry: Retry; waitMs?: number | undefined };

/**
 * The SDK's HTTP layer (K-02): bearer auth, a request id, a per-attempt timeout, retries with
 * backoff that honour Retry-After, one Idempotency-Key reused across the retries of a mutating
 * call (or none, when the route refuses it), and API errors mapped to the typed hierarchy. Resources (K-03, K-04) are built on it.
 */
export class HttpClient {
  readonly #apiKey: string;
  readonly baseUrl: string;
  readonly timeoutMs: number;
  readonly maxRetries: number;
  readonly #fetch: FetchLike;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #random: () => number;
  readonly #uuid: () => string;

  constructor(options: HttpClientOptions, internals: HttpClientInternals = {}) {
    if (typeof options.apiKey !== "string" || !API_KEY.test(options.apiKey)) {
      throw new MuxPayError("apiKey is required: a non-empty key without spaces or control characters.");
    }
    if (typeof options.baseUrl !== "string") throw new MuxPayError("baseUrl is required.");
    const fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof fetchImpl !== "function") throw new MuxPayError("No fetch is available: pass one in the fetch option.");

    this.#apiKey = options.apiKey;
    this.baseUrl = checkBaseUrl(options.baseUrl);
    this.timeoutMs = checkRange("timeoutMs", options.timeoutMs, DEFAULT_TIMEOUT_MS, 1, MAX_TIMEOUT_MS);
    this.maxRetries = checkRange("maxRetries", options.maxRetries, DEFAULT_MAX_RETRIES, 0, MAX_RETRIES_LIMIT);
    // Called as a plain function, never as a method of this client: a browser's `fetch` throws "Illegal invocation" when it
    // is called with another object as `this`, which `this.#fetch(...)` would be. Node's fetch does not care, so only a real
    // browser showed it.
    this.#fetch = (input, init) => fetchImpl(input, init);
    this.#sleep = internals.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.#random = internals.random ?? Math.random;
    this.#uuid = internals.uuid ?? (() => globalThis.crypto.randomUUID());
  }

  /** Sends one call, retrying where it is safe. Resolves with the parsed JSON body (undefined for 204). */
  async request<T>(options: RequestOptions): Promise<T> {
    if (!options.path.startsWith("/")) throw new MuxPayError("path must start with /.");
    if (options.idempotencyKey !== undefined && options.idempotencyKey !== false && !IDEMPOTENCY_KEY.test(options.idempotencyKey)) {
      throw new MuxPayError("idempotencyKey must be 1 to 255 visible ASCII characters.");
    }
    const url = this.#url(options.path, options.query);
    const headers: Record<string, string> = {
      Accept: "application/json",
      Authorization: `Bearer ${this.#apiKey}`,
      "X-Request-Id": this.#uuid(),
    };
    const read = READ_METHODS.has(options.method);
    if (!read && options.idempotencyKey !== false) headers["Idempotency-Key"] = options.idempotencyKey ?? this.#uuid();
    const repeatable = read || options.idempotencyKey !== false;
    const body = options.body === undefined ? undefined : JSON.stringify(options.body);
    if (body !== undefined) headers["Content-Type"] = "application/json";

    for (let retry = 0; ; retry++) {
      const attempt = await this.#attempt(url, { method: options.method, headers, ...(body === undefined ? {} : { body }) });
      if (attempt.ok) return attempt.value as T;
      const retryable = attempt.retry === "always" || (attempt.retry === "if-repeatable" && repeatable);
      if (!retryable || retry >= this.maxRetries) throw attempt.error;
      if (attempt.waitMs !== undefined && attempt.waitMs > MAX_RETRY_AFTER_MS) throw attempt.error;
      await this.#sleep(attempt.waitMs ?? backoffMs(retry, this.#random));
    }
  }

  #url(path: string, query: Query | undefined): string {
    const url = new URL(`${this.baseUrl}${API_PREFIX}${path}`);
    for (const [name, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(name, String(value));
    }
    return url.toString();
  }

  async #attempt(url: string, init: RequestInit): Promise<Attempt> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      let response: Response;
      let text: string;
      try {
        response = await this.#fetch(url, { ...init, signal: controller.signal });
        text = await response.text();
      } catch (cause) {
        const timedOut = controller.signal.aborted;
        const message = timedOut ? `The request timed out after ${this.timeoutMs} ms.` : "The request failed before a response arrived.";
        return { ok: false, error: new MuxPayConnectionError(message, { cause, timedOut }), retry: "if-repeatable" };
      }
      return response.ok ? this.#success(response, text) : this.#failure(response, text);
    } finally {
      clearTimeout(timer);
    }
  }

  #success(response: Response, text: string): Attempt {
    if (response.status === 204 || text === "") return { ok: true, value: undefined };
    try {
      return { ok: true, value: JSON.parse(text) as unknown };
    } catch {
      return { ok: false, error: new MuxPayError(`The MuxPay API answered ${response.status} with a body that is not JSON.`), retry: "never" };
    }
  }

  #failure(response: Response, text: string): Attempt {
    let parsed: unknown;
    try {
      parsed = text === "" ? undefined : (JSON.parse(text) as unknown);
    } catch {
      parsed = undefined;
    }
    const waitMs = parseRetryAfter(response.headers.get("retry-after"), Date.now());
    const error: MuxPayApiError = apiErrorFor({
      status: response.status,
      problem: isProblem(parsed) ? parsed : undefined,
      requestId: response.headers.get("x-request-id") ?? undefined,
      retryAfter: waitMs === undefined ? undefined : Math.ceil(waitMs / 1000),
    });
    const retry: Retry = response.status === 429 ? "always" : response.status >= 500 ? "if-repeatable" : "never";
    return { ok: false, error, retry, waitMs };
  }
}
