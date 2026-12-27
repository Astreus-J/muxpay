import { inspect } from "node:util";
import { describe, expect, it, vi } from "vitest";
import {
  AuthenticationError,
  ConflictError,
  MuxPayApiError,
  MuxPayConnectionError,
  MuxPayError,
  NotFoundError,
  PermissionError,
  RateLimitError,
  ValidationError,
} from "./errors.js";
import {
  BACKOFF_BASE_MS,
  BACKOFF_CAP_MS,
  backoffMs,
  DEFAULT_MAX_RETRIES,
  DEFAULT_TIMEOUT_MS,
  HttpClient,
  MAX_RETRIES_LIMIT,
  MAX_RETRY_AFTER_MS,
  MAX_TIMEOUT_MS,
  parseRetryAfter,
  type FetchLike,
  type HttpClientOptions,
} from "./http.js";

const API_KEY = `mpk_0123456789ab_${"c".repeat(64)}`;
const BASE = "https://api.example.com";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

interface Call {
  url: string;
  init: RequestInit;
  headers: Record<string, string>;
}

type Reply = Response | Error | (() => Promise<Response>);

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const problem = (status: number, code: string, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify({ type: `urn:muxpay:problem:${code}`, title: "t", status, detail: `detail ${code}`, code, requestId: "body-req" }), {
    status,
    headers: { "content-type": "application/problem+json", ...headers },
  });

/** A fetch that answers from a script, one reply per call, and records what it was sent. */
function scripted(...replies: Reply[]) {
  const calls: Call[] = [];
  const fetch: FetchLike = (url, init) => {
    calls.push({ url, init, headers: { ...(init.headers as Record<string, string>) } });
    const reply = replies[Math.min(calls.length - 1, replies.length - 1)];
    if (reply === undefined) throw new Error("no reply scripted");
    if (reply instanceof Error) return Promise.reject(reply);
    if (typeof reply === "function") return reply();
    return Promise.resolve(reply.clone());
  };
  return { fetch, calls };
}

function client(fetch: FetchLike, options: Partial<HttpClientOptions> = {}) {
  const sleeps: number[] = [];
  const http = new HttpClient(
    { apiKey: API_KEY, baseUrl: BASE, fetch, ...options },
    {
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
      random: () => 0.5,
    },
  );
  return { http, sleeps };
}

async function failure(promise: Promise<unknown>): Promise<MuxPayError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof MuxPayError) return error;
    throw error;
  }
  throw new Error("expected the request to fail");
}

describe("HttpClient options", () => {
  const make = (options: Partial<HttpClientOptions>) => () => new HttpClient({ apiKey: API_KEY, baseUrl: BASE, fetch: vi.fn(), ...options });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["with a space", "mpk_a b"],
    ["with a newline", "mpk_a\nInjected: 1"],
    ["not a string", 42],
  ])("refuses an API key that is %s", (_name, apiKey) => {
    expect(make({ apiKey: apiKey as string })).toThrow(/apiKey is required/);
  });

  it.each([
    ["https://api.example.com", "https://api.example.com/v1/x"],
    ["https://api.example.com/", "https://api.example.com/v1/x"],
    ["https://api.example.com/base//", "https://api.example.com/base/v1/x"],
    ["http://localhost:3000", "http://localhost:3000/v1/x"],
    ["http://127.0.0.1:3000", "http://127.0.0.1:3000/v1/x"],
    ["http://[::1]:3000", "http://[::1]:3000/v1/x"],
  ])("joins the base URL %s and /v1", async (baseUrl, expected) => {
    const { fetch, calls } = scripted(json(200, {}));
    await new HttpClient({ apiKey: API_KEY, baseUrl, fetch }).request({ method: "GET", path: "/x" });
    expect(calls[0]?.url).toBe(expected);
  });

  it.each([
    ["not a URL", "api.example.com", /absolute URL/],
    ["plain http to a remote host", "http://api.example.com", /must use https/],
    ["plain http to a name that only starts with localhost", "http://localhost.example.com", /must use https/],
    ["another scheme", "ftp://api.example.com", /must use https/],
    ["credentials", "https://user:pass@api.example.com", /credentials, a query or a fragment/],
    ["a query", "https://api.example.com/?a=1", /credentials, a query or a fragment/],
    ["a fragment", "https://api.example.com/#x", /credentials, a query or a fragment/],
  ])("refuses a base URL with %s", (_name, baseUrl, message) => {
    expect(make({ baseUrl })).toThrow(message);
  });

  it("requires a base URL: there is no default host", () => {
    expect(make({ baseUrl: undefined as unknown as string })).toThrow(/baseUrl is required/);
  });

  it("defaults to a 10 s timeout and 2 retries", () => {
    const http = new HttpClient({ apiKey: API_KEY, baseUrl: BASE, fetch: vi.fn() });
    expect([http.timeoutMs, http.maxRetries]).toEqual([DEFAULT_TIMEOUT_MS, DEFAULT_MAX_RETRIES]);
    expect([DEFAULT_TIMEOUT_MS, DEFAULT_MAX_RETRIES]).toEqual([10_000, 2]);
  });

  it.each([
    ["timeoutMs", 1, MAX_TIMEOUT_MS],
    ["maxRetries", 0, MAX_RETRIES_LIMIT],
  ] as const)("accepts %s from %i to %i and nothing else", (name, min, max) => {
    expect(make({ [name]: min })).not.toThrow();
    expect(make({ [name]: max })).not.toThrow();
    for (const bad of [min - 1, max + 1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(make({ [name]: bad }), `${name}=${bad}`).toThrow(new RegExp(`${name} must be a whole number from ${min} to ${max}`));
    }
  });

  it("uses the global fetch when none is passed, and refuses to start without one", () => {
    const original = globalThis.fetch;
    try {
      vi.stubGlobal("fetch", undefined);
      expect(() => new HttpClient({ apiKey: API_KEY, baseUrl: BASE })).toThrow(/No fetch is available/);
    } finally {
      vi.stubGlobal("fetch", original);
    }
    expect(() => new HttpClient({ apiKey: API_KEY, baseUrl: BASE })).not.toThrow();
  });

  it("calls fetch as a plain function, because a browser's fetch refuses another object as `this`", async () => {
    // What a browser does: `fetch` only works with the window (or nothing) as `this`.
    const seen: unknown[] = [];
    function browserLikeFetch(this: unknown): Promise<Response> {
      seen.push(this);
      if (this !== undefined && this !== globalThis) throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation");
      return Promise.resolve(new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));
    }
    const http = new HttpClient({ apiKey: API_KEY, baseUrl: BASE, fetch: browserLikeFetch });
    await expect(http.request({ method: "GET", path: "/payments" })).resolves.toEqual({});
    expect(seen).toHaveLength(1);

    const original = globalThis.fetch;
    try {
      vi.stubGlobal("fetch", browserLikeFetch);
      await expect(new HttpClient({ apiKey: API_KEY, baseUrl: BASE }).request({ method: "GET", path: "/payments" })).resolves.toEqual({});
    } finally {
      vi.stubGlobal("fetch", original);
    }
  });

  it("keeps the API key out of every way of printing the client", () => {
    const http = new HttpClient({ apiKey: API_KEY, baseUrl: BASE, fetch: vi.fn() });
    expect(JSON.stringify(http)).not.toContain(API_KEY);
    expect(inspect(http, { depth: 5, showHidden: true })).not.toContain(API_KEY);
    expect(Object.values(http).map(String).join(" ")).not.toContain(API_KEY);
  });

  it("keeps the API key out of the errors it raises", () => {
    for (const build of [make({ baseUrl: "http://api.example.com" }), make({ timeoutMs: 0 }), make({ apiKey: `${API_KEY} ` })]) {
      expect(build).toThrow(MuxPayError);
      try {
        build();
      } catch (error) {
        expect(String(error)).not.toContain(API_KEY);
      }
    }
  });
});

describe("request headers and body", () => {
  it("sends the bearer key, Accept and a UUID request id on a read, without body or Idempotency-Key", async () => {
    const { fetch, calls } = scripted(json(200, { ok: true }));
    await client(fetch).http.request({ method: "GET", path: "/customers" });
    const { headers, init } = calls[0] as Call;
    expect(Object.keys(headers).sort()).toEqual(["Accept", "Authorization", "X-Request-Id"]);
    expect(headers["Authorization"]).toBe(`Bearer ${API_KEY}`);
    expect(headers["Accept"]).toBe("application/json");
    expect(headers["X-Request-Id"]).toMatch(UUID);
    expect(init.method).toBe("GET");
    expect(init.body).toBeUndefined();
  });

  it("sends JSON with its content type, and a generated Idempotency-Key on every mutating method", async () => {
    for (const method of ["POST", "PATCH", "PUT", "DELETE"] as const) {
      const { fetch, calls } = scripted(json(200, {}));
      await client(fetch).http.request({ method, path: "/customers", body: { name: "Acme", n: 1 } });
      const { headers, init } = calls[0] as Call;
      expect(headers["Idempotency-Key"], method).toMatch(UUID);
      expect(headers["Content-Type"], method).toBe("application/json");
      expect(init.body, method).toBe('{"name":"Acme","n":1}');
      expect(headers["Idempotency-Key"], method).not.toBe(headers["X-Request-Id"]);
    }
  });

  it("omits Content-Type when there is no body", async () => {
    const { fetch, calls } = scripted(new Response(null, { status: 204 }));
    await client(fetch).http.request({ method: "DELETE", path: "/webhook-endpoints/1" });
    expect(calls[0]?.headers["Content-Type"]).toBeUndefined();
    expect(calls[0]?.init.body).toBeUndefined();
  });

  it("uses the caller's Idempotency-Key", async () => {
    const { fetch, calls } = scripted(json(201, {}));
    await client(fetch).http.request({ method: "POST", path: "/destinations", body: {}, idempotencyKey: "order-42" });
    expect(calls[0]?.headers["Idempotency-Key"]).toBe("order-42");
  });

  it("accepts an Idempotency-Key of 1 to 255 visible ASCII characters and nothing else", async () => {
    const { fetch } = scripted(json(201, {}));
    const { http } = client(fetch);
    for (const good of ["k", "~".repeat(255), "!#$%&'*+-.^_`|~0aZ"]) {
      await expect(http.request({ method: "POST", path: "/x", idempotencyKey: good })).resolves.toEqual({});
    }
    for (const bad of ["", "k".repeat(256), "a b", "a\nb", "a\rb", "café"]) {
      await expect(http.request({ method: "POST", path: "/x", idempotencyKey: bad }), JSON.stringify(bad)).rejects.toThrow(/idempotencyKey must be/);
    }
  });

  it("sends no Idempotency-Key when the call opts out with false", async () => {
    for (const method of ["POST", "PATCH", "PUT", "DELETE"] as const) {
      const { fetch, calls } = scripted(json(201, {}));
      await client(fetch).http.request({ method, path: "/webhook-endpoints", body: {}, idempotencyKey: false });
      expect(Object.keys(calls[0]?.headers ?? {}).sort(), method).toEqual(["Accept", "Authorization", "Content-Type", "X-Request-Id"]);
    }
  });

  it("encodes the query and skips undefined values", async () => {
    const { fetch, calls } = scripted(json(200, {}));
    await client(fetch).http.request({ method: "GET", path: "/payments", query: { customerId: "a b&c", limit: 20, live: false, cursor: undefined } });
    expect(calls[0]?.url).toBe("https://api.example.com/v1/payments?customerId=a+b%26c&limit=20&live=false");
  });

  it("refuses a path that does not start with /", async () => {
    const { fetch, calls } = scripted(json(200, {}));
    await expect(client(fetch).http.request({ method: "GET", path: "customers" })).rejects.toThrow(/path must start with/);
    expect(calls).toHaveLength(0);
  });

  it("gives every call its own request id and Idempotency-Key", async () => {
    const { fetch, calls } = scripted(json(201, {}));
    const { http } = client(fetch);
    await http.request({ method: "POST", path: "/x" });
    await http.request({ method: "POST", path: "/x" });
    expect(calls[0]?.headers["X-Request-Id"]).not.toBe(calls[1]?.headers["X-Request-Id"]);
    expect(calls[0]?.headers["Idempotency-Key"]).not.toBe(calls[1]?.headers["Idempotency-Key"]);
  });
});

describe("responses", () => {
  it("resolves with the parsed JSON body", async () => {
    const { fetch } = scripted(json(200, { id: "c1", amount: "250000000" }));
    await expect(client(fetch).http.request({ method: "GET", path: "/x" })).resolves.toEqual({ id: "c1", amount: "250000000" });
  });

  it("resolves with undefined for 204 and for an empty body", async () => {
    for (const response of [new Response(null, { status: 204 }), new Response("", { status: 200 })]) {
      const { fetch } = scripted(response);
      await expect(client(fetch).http.request({ method: "DELETE", path: "/x" })).resolves.toBeUndefined();
    }
  });

  it("fails without retrying when a success body is not JSON", async () => {
    const { fetch, calls } = scripted(new Response("<html>", { status: 200 }));
    const error = await failure(client(fetch).http.request({ method: "GET", path: "/x" }));
    expect(error.constructor).toBe(MuxPayError);
    expect(error.message).toMatch(/200 with a body that is not JSON/);
    expect(calls).toHaveLength(1);
  });

  it.each([
    [400, "bad_request", MuxPayApiError],
    [400, "validation_failed", ValidationError],
    [401, "unauthorized", AuthenticationError],
    [403, "forbidden", PermissionError],
    [404, "not_found", NotFoundError],
    [409, "conflict", ConflictError],
    [422, "idempotency_key_reuse", ValidationError],
  ] as const)("maps %i %s to its error class and does not retry it", async (status, code, ErrorClass) => {
    const { fetch, calls } = scripted(problem(status, code, { "x-request-id": "hdr-req" }));
    const { http, sleeps } = client(fetch);
    const error = await failure(http.request({ method: "POST", path: "/x", body: {} }));
    expect(error).toBeInstanceOf(ErrorClass);
    expect(error).toMatchObject({ status, code, requestId: "hdr-req", message: `detail ${code}` });
    expect(calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it("keeps the problem body and falls back to the body's request id", async () => {
    const { fetch } = scripted(problem(404, "not_found"));
    const error = (await failure(client(fetch).http.request({ method: "GET", path: "/x" }))) as MuxPayApiError;
    expect(error.requestId).toBe("body-req");
    expect(error.problem?.type).toBe("urn:muxpay:problem:not_found");
  });

  it("uses the status when the error body is not a problem", async () => {
    for (const response of [new Response("oops", { status: 404 }), json(404, { message: "no code" }), new Response("", { status: 404 })]) {
      const { fetch } = scripted(response);
      const error = (await failure(client(fetch).http.request({ method: "GET", path: "/x" }))) as MuxPayApiError;
      expect(error).toBeInstanceOf(NotFoundError);
      expect(error.code).toBe("not_found");
      expect(error.problem).toBeUndefined();
    }
  });
});

describe("retries", () => {
  it("reuses the same Idempotency-Key and request id on every retry of one call", async () => {
    const { fetch, calls } = scripted(problem(503, "service_unavailable"), new TypeError("socket hang up"), json(201, { id: "d1" }));
    await expect(client(fetch).http.request({ method: "POST", path: "/destinations", body: { customerId: "c" } })).resolves.toEqual({ id: "d1" });
    expect(calls).toHaveLength(3);
    const keys = new Set(calls.map((c) => c.headers["Idempotency-Key"]));
    const ids = new Set(calls.map((c) => c.headers["X-Request-Id"]));
    expect(keys.size).toBe(1);
    expect(ids.size).toBe(1);
    expect([...keys][0]).toMatch(UUID);
    expect(new Set(calls.map((c) => c.init.body))).toEqual(new Set(['{"customerId":"c"}']));
  });

  it("reuses the caller's Idempotency-Key on retries", async () => {
    const { fetch, calls } = scripted(problem(500, "internal_error"), json(201, {}));
    await client(fetch).http.request({ method: "POST", path: "/x", idempotencyKey: "order-42" });
    expect(calls.map((c) => c.headers["Idempotency-Key"])).toEqual(["order-42", "order-42"]);
  });

  it.each([429, 500, 502, 503, 504])("retries %i", async (status) => {
    const { fetch, calls } = scripted(new Response("", { status }), json(200, { ok: 1 }));
    await expect(client(fetch).http.request({ method: "GET", path: "/x" })).resolves.toEqual({ ok: 1 });
    expect(calls).toHaveLength(2);
  });

  it("retries a network error and a failure while reading the body", async () => {
    const broken = () =>
      Promise.resolve({ ok: true, status: 200, headers: new Headers(), text: () => Promise.reject(new TypeError("reset")) } as unknown as Response);
    const { fetch, calls } = scripted(new TypeError("fetch failed"), broken, json(200, { ok: 1 }));
    await expect(client(fetch).http.request({ method: "GET", path: "/x" })).resolves.toEqual({ ok: 1 });
    expect(calls).toHaveLength(3);
  });

  describe("of a mutating call sent without an Idempotency-Key", () => {
    const create = { method: "POST", path: "/webhook-endpoints", body: {}, idempotencyKey: false } as const;

    it.each([500, 502, 503, 504])("does not retry %i, even with Retry-After: the first attempt may have run", async (status) => {
      const { fetch, calls } = scripted(new Response("", { status, headers: { "retry-after": "1" } }), json(201, {}));
      const { http, sleeps } = client(fetch);
      expect(await failure(http.request(create))).toMatchObject({ status });
      expect(calls).toHaveLength(1);
      expect(sleeps).toEqual([]);
    });

    it("does not retry a network error or a failure while reading the body", async () => {
      const broken = () =>
        Promise.resolve({ ok: true, status: 201, headers: new Headers(), text: () => Promise.reject(new TypeError("reset")) } as unknown as Response);
      for (const reply of [new TypeError("fetch failed"), broken]) {
        const { fetch, calls } = scripted(reply, json(201, {}));
        expect(await failure(client(fetch).http.request(create))).toMatchObject({ timedOut: false });
        expect(calls).toHaveLength(1);
      }
    });

    it("does not retry a timeout", async () => {
      let calls = 0;
      const fetch: FetchLike = (_url, init) => {
        calls++;
        return new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
      };
      const error = await failure(client(fetch, { timeoutMs: 5 }).http.request(create));
      expect(error).toBeInstanceOf(MuxPayConnectionError);
      expect(error).toMatchObject({ timedOut: true });
      expect(calls).toBe(1);
    });

    it("retries a 429, which was refused before running, and still sends no key", async () => {
      const { fetch, calls } = scripted(problem(429, "rate_limited", { "retry-after": "2" }), json(201, { id: "w1" }));
      const { http, sleeps } = client(fetch);
      await expect(http.request(create)).resolves.toEqual({ id: "w1" });
      expect(calls).toHaveLength(2);
      expect(sleeps).toEqual([2000]);
      for (const call of calls) expect(call.headers).not.toHaveProperty("Idempotency-Key");
    });

    it("stops when a 5xx follows a retried 429", async () => {
      const { fetch, calls } = scripted(problem(429, "rate_limited"), problem(500, "internal_error"), json(201, {}));
      expect(await failure(client(fetch).http.request(create))).toMatchObject({ status: 500 });
      expect(calls).toHaveLength(2);
    });
  });

  it("still retries a read that passes idempotencyKey false", async () => {
    const { fetch, calls } = scripted(new Response("", { status: 503 }), json(200, { ok: 1 }));
    await expect(client(fetch).http.request({ method: "GET", path: "/x", idempotencyKey: false })).resolves.toEqual({ ok: 1 });
    expect(calls).toHaveLength(2);
  });

  it("stops after maxRetries and throws the last error", async () => {
    const { fetch, calls } = scripted(problem(500, "internal_error"), problem(502, "internal_error"), problem(503, "service_unavailable"));
    const error = (await failure(client(fetch).http.request({ method: "GET", path: "/x" }))) as MuxPayApiError;
    expect(calls).toHaveLength(DEFAULT_MAX_RETRIES + 1);
    expect(error.status).toBe(503);
  });

  it.each([0, 1, 4])("makes maxRetries + 1 attempts at most (maxRetries %i)", async (maxRetries) => {
    const { fetch, calls } = scripted(new Response("", { status: 500 }));
    await failure(client(fetch, { maxRetries }).http.request({ method: "GET", path: "/x" }));
    expect(calls).toHaveLength(maxRetries + 1);
  });

  it("waits with exponential backoff and jitter between attempts", async () => {
    const { fetch } = scripted(new Response("", { status: 500 }));
    const { http, sleeps } = client(fetch, { maxRetries: 6 });
    await failure(http.request({ method: "GET", path: "/x" }));
    // random() = 0.5 lands at three quarters of each ceiling: 500, 1000, 2000, 4000, 8000, 8000.
    expect(sleeps).toEqual([375, 750, 1500, 3000, 6000, 6000]);
  });

  it("honours Retry-After in seconds instead of the backoff", async () => {
    const { fetch, calls } = scripted(problem(429, "rate_limited", { "retry-after": "3" }), json(200, {}));
    const { http, sleeps } = client(fetch);
    await http.request({ method: "GET", path: "/x" });
    expect(sleeps).toEqual([3000]);
    expect(calls).toHaveLength(2);
  });

  it("honours Retry-After on a 503 too", async () => {
    const { fetch } = scripted(problem(503, "service_unavailable", { "retry-after": "2" }), json(200, {}));
    const { http, sleeps } = client(fetch);
    await http.request({ method: "GET", path: "/x" });
    expect(sleeps).toEqual([2000]);
  });

  it("waits up to 60 s for Retry-After and gives the error back past that", async () => {
    const at60 = scripted(problem(429, "rate_limited", { "retry-after": "60" }), json(200, {}));
    const waited = client(at60.fetch);
    await waited.http.request({ method: "GET", path: "/x" });
    expect(waited.sleeps).toEqual([MAX_RETRY_AFTER_MS]);

    const at61 = scripted(problem(429, "rate_limited", { "retry-after": "61" }));
    const refused = client(at61.fetch);
    const error = await failure(refused.http.request({ method: "GET", path: "/x" }));
    expect(error).toBeInstanceOf(RateLimitError);
    expect((error as RateLimitError).retryAfter).toBe(61);
    expect(at61.calls).toHaveLength(1);
    expect(refused.sleeps).toEqual([]);
  });

  it("puts Retry-After on the final RateLimitError", async () => {
    const { fetch } = scripted(problem(429, "rate_limited", { "retry-after": "5" }));
    const error = (await failure(client(fetch, { maxRetries: 0 }).http.request({ method: "GET", path: "/x" }))) as RateLimitError;
    expect(error).toBeInstanceOf(RateLimitError);
    expect(error.retryAfter).toBe(5);
  });

  it("times out an attempt, marks the error as a timeout and retries it", async () => {
    const hang: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    const calls: number[] = [];
    const counting: FetchLike = (url, init) => {
      calls.push(1);
      return hang(url, init);
    };
    const error = await failure(client(counting, { timeoutMs: 20, maxRetries: 1 }).http.request({ method: "GET", path: "/x" }));
    expect(error).toBeInstanceOf(MuxPayConnectionError);
    expect((error as MuxPayConnectionError).timedOut).toBe(true);
    expect(error.message).toBe("The request timed out after 20 ms.");
    expect(calls).toHaveLength(2);
  });

  it("reports a network failure as a connection error that is not a timeout", async () => {
    const cause = new TypeError("fetch failed");
    const { fetch } = scripted(cause);
    const error = (await failure(client(fetch, { maxRetries: 0 }).http.request({ method: "GET", path: "/x" }))) as MuxPayConnectionError;
    expect(error).toBeInstanceOf(MuxPayConnectionError);
    expect(error.timedOut).toBe(false);
    expect(error.cause).toBe(cause);
  });

  it("keeps the API key out of every error message", async () => {
    const replies = [problem(401, "unauthorized"), new TypeError("fetch failed"), new Response("<html>", { status: 200 }), new Response("", { status: 500 })];
    for (const reply of replies) {
      const { fetch } = scripted(reply);
      const error = await failure(client(fetch, { maxRetries: 0 }).http.request({ method: "GET", path: "/x" }));
      expect(`${error.message} ${error.stack ?? ""} ${JSON.stringify(error)}`).not.toContain(API_KEY);
    }
  });
});

describe("parseRetryAfter", () => {
  const now = Date.parse("2026-12-18T12:00:00Z");

  it.each([
    ["0", 0],
    ["5", 5000],
    [" 7 ", 7000],
    ["Fri, 18 Dec 2026 12:00:30 GMT", 30_000],
    ["Fri, 18 Dec 2026 11:59:00 GMT", 0],
  ])("reads %j as %i ms", (header, ms) => {
    expect(parseRetryAfter(header, now)).toBe(ms);
  });

  it.each([null, "", "1.5", "-1", "soon", "2026-12-18T12:00:30Z", "Fri, 18 Dec 2026 12:00:30"])("ignores %j", (header) => {
    expect(parseRetryAfter(header, now)).toBeUndefined();
  });
});

describe("backoffMs", () => {
  it("spans half to all of base × 2^retry, capped", () => {
    expect([backoffMs(0, () => 0), backoffMs(0, () => 1)]).toEqual([BACKOFF_BASE_MS / 2, BACKOFF_BASE_MS]);
    expect([backoffMs(3, () => 0), backoffMs(3, () => 1)]).toEqual([2000, 4000]);
    expect([backoffMs(4, () => 0), backoffMs(4, () => 1)]).toEqual([BACKOFF_CAP_MS / 2, BACKOFF_CAP_MS]);
    expect(backoffMs(30, () => 1)).toBe(BACKOFF_CAP_MS);
    expect([BACKOFF_BASE_MS, BACKOFF_CAP_MS, MAX_RETRY_AFTER_MS]).toEqual([500, 8000, 60_000]);
  });
});

describe("edges that are easy to get wrong", () => {
  it.each(["ftp://localhost", "ws://localhost:3000", "https://:secret@api.example.com"])("refuses the base URL %s", (baseUrl) => {
    expect(() => new HttpClient({ apiKey: API_KEY, baseUrl, fetch: vi.fn() })).toThrow(MuxPayError);
  });

  it.each([430, 431, 451, 499])("does not retry %i: only 429 among the 4xx is retried", async (status) => {
    const { fetch, calls } = scripted(new Response("", { status }));
    const error = await failure(client(fetch).http.request({ method: "GET", path: "/x" }));
    expect(error).toBeInstanceOf(MuxPayApiError);
    expect(calls).toHaveLength(1);
  });

  it("leaves no timer running after a call, so it never keeps the process alive", async () => {
    vi.useFakeTimers();
    try {
      const { fetch } = scripted(json(200, {}), new TypeError("fetch failed"));
      const { http } = client(fetch, { maxRetries: 0 });
      await http.request({ method: "GET", path: "/x" });
      expect(vi.getTimerCount()).toBe(0);
      await failure(http.request({ method: "GET", path: "/x" }));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
