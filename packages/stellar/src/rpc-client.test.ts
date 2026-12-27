import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { Address, xdr } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { RpcClient, type RpcClientOptions, type RpcLogger } from "./rpc-client.js";
import { isRpcError, RpcAbortedError, RpcConfigError, RpcLimitError, RpcOutOfRangeError, RpcRequestError, RpcUnavailableError } from "./rpc-errors.js";
import { parseSacEvent } from "./sac-event.js";

// ---------------------------------------------------------------------------------------------------------
// A real HTTP server on loopback plays the node, so the client's own fetch, timeout and abort code runs.
// Real bodies come from fixtures/rpc-responses-testnet.json (captured by scripts/spikes/s01-capture-rpc.mjs);
// everything else is synthetic and says so.
// ---------------------------------------------------------------------------------------------------------

type Reply = { status?: number; headers?: Record<string, string>; body?: string } | "hang" | "drop";
interface Seen {
  method: string;
  params: unknown;
  headers: IncomingHttpHeaders;
}

class FakeNode {
  readonly seen: Seen[] = [];
  private server: Server | undefined;
  url = "";
  constructor(private readonly handler: (request: Seen, n: number) => Reply) {}

  async start(): Promise<this> {
    this.server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c: Buffer) => (raw += c.toString()));
      req.on("end", () => {
        let parsed: { method?: string; params?: unknown } = {};
        try {
          parsed = JSON.parse(raw) as typeof parsed;
        } catch {
          // keep the empty request
        }
        const seen: Seen = { method: parsed.method ?? "", params: parsed.params, headers: req.headers };
        this.seen.push(seen);
        const reply = this.handler(seen, this.seen.length);
        if (reply === "hang") return;
        if (reply === "drop") return void req.socket.destroy();
        res.writeHead(reply.status ?? 200, { "content-type": "application/json", ...(reply.headers ?? {}) });
        res.end(reply.body ?? "");
      });
    });
    await new Promise<void>((resolve) => this.server?.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.server?.address() as AddressInfo).port}/`;
    return this;
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }
}

const body = (value: unknown): Reply => ({ body: JSON.stringify(value) });
const ok = (result: unknown): Reply => body({ jsonrpc: "2.0", id: 1, result });
const rpcError = (code: number, message: string, data?: unknown): Reply =>
  body({ jsonrpc: "2.0", id: 1, error: { code, message, ...(data === undefined ? {} : { data }) } });

interface CapturedBody {
  httpStatus: number;
  body: { result?: unknown; error?: unknown };
}
const fixture = JSON.parse(readFileSync(fileURLToPath(new URL("../fixtures/rpc-responses-testnet.json", import.meta.url)), "utf8")) as {
  capturedAtLedger: number;
  nativeSacContractId: string;
  ledgerEntryKey: string;
  results: Record<"getHealth" | "getLatestLedger" | "getVersionInfo" | "getLedgerEntries" | "getEvents", CapturedBody>;
  errors: Record<"startLedgerBelowWindow" | "startLedgerAboveTip" | "cursorWithRange" | "malformedCursor" | "limitTooLarge" | "unknownMethod", CapturedBody>;
};
const real = (name: keyof typeof fixture.results): Reply => ok(fixture.results[name].body.result);
const realError = (name: keyof typeof fixture.errors): Reply => body({ jsonrpc: "2.0", id: 1, error: fixture.errors[name].body.error });

const nodes: FakeNode[] = [];
async function node(handler: (request: Seen, n: number) => Reply): Promise<FakeNode> {
  const n = await new FakeNode(handler).start();
  nodes.push(n);
  return n;
}
afterEach(async () => {
  await Promise.all(nodes.splice(0).map((n) => n.stop()));
});

interface Logged {
  level: string;
  message: string;
  fields: Record<string, unknown> | undefined;
}
function memoryLogger(): { logger: RpcLogger; logged: Logged[] } {
  const logged: Logged[] = [];
  const at = (level: string) => (message: string, fields?: Record<string, unknown>) => void logged.push({ level, message, fields });
  return { logger: { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") }, logged };
}

/** A client with no real waiting between retries. `delays` records what it would have waited. */
function client(endpoints: string[], over: Partial<RpcClientOptions> = {}): { rpc: RpcClient; delays: number[] } {
  const delays: number[] = [];
  const rpc = new RpcClient({
    endpoints,
    sleep: (ms) => {
      delays.push(ms);
      return Promise.resolve();
    },
    random: () => 0.5,
    ...over,
  });
  return { rpc, delays };
}

const failure = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to fail");
};

// ---------------------------------------------------------------------------------------------------------

describe("against real testnet responses", () => {
  it("reads health, latest ledger, version and ledger entries", async () => {
    const n = await node((r) => ok(fixture.results[r.method as keyof typeof fixture.results]?.body.result));
    const { rpc } = client([n.url]);
    expect(await rpc.getHealth()).toMatchObject({ status: "healthy", latestLedger: 6316025, oldestLedger: 6195066, ledgerRetentionWindow: 120960 });
    const latest = await rpc.getLatestLedger();
    expect(latest).toMatchObject({ protocolVersion: 30, sequence: 6316025 });
    expect(latest.id).toMatch(/^[0-9a-f]{64}$/);
    const version = await rpc.getVersionInfo();
    expect(version.protocolVersion).toBe(30);
    expect(version.version).toMatch(/^\d+\.\d+\.\d+/);
    const entries = await rpc.getLedgerEntries([fixture.ledgerEntryKey]);
    expect(entries.latestLedger).toBe(6316025);
    expect(entries.entries).toHaveLength(1);
    // The entry decodes with the SDK and is the native asset's contract instance: the key we asked for.
    const entry = entries.entries[0];
    expect(entry?.key).toBe(fixture.ledgerEntryKey);
    const data = xdr.LedgerEntryData.fromXdr(entry?.xdr ?? "", "base64");
    expect(data.type).toBe("contractData");
    if (data.type === "contractData") expect(Address.fromScAddress(data.contractData.contract).toString()).toBe(fixture.nativeSacContractId);
    // Calls with no parameters send none.
    expect(n.seen[0]).toMatchObject({ method: "getHealth", params: undefined });
  });

  it("returns real events untouched, and the S-03 parser reads them", async () => {
    const n = await node(() => real("getEvents"));
    const { rpc } = client([n.url]);
    const page = await rpc.getEvents({
      startLedger: 6315825,
      endLedger: 6315925,
      filters: [{ type: "contract", contractIds: [fixture.nativeSacContractId] }],
      limit: 2,
    });
    const rawEvents = (fixture.results.getEvents.body.result as { events: unknown[] }).events;
    expect(page.events).toEqual(rawEvents);
    expect(page.cursor).toMatch(/^\d{19}-\d{10}$/);
    expect(page).toMatchObject({ latestLedger: 6316025, oldestLedger: 6195066 });
    expect(page.events.length).toBeGreaterThan(0);
    for (const event of page.events)
      expect(["parsed", "ignored", "unrecognized"]).toContain(parseSacEvent(event, new Set([fixture.nativeSacContractId])).status);
  });

  it("maps a startLedger below the window and above the tip to the typed gap error, with the node's own range", async () => {
    for (const which of ["startLedgerBelowWindow", "startLedgerAboveTip"] as const) {
      const n = await node(() => realError(which));
      const { rpc } = client([n.url]);
      const error = await failure(rpc.getEvents({ startLedger: 1, filters: [] }));
      expect(error).toBeInstanceOf(RpcOutOfRangeError);
      expect(error).toMatchObject({ kind: "out_of_range", oldestLedger: 6195066, latestLedger: 6316025 });
      expect(n.seen).toHaveLength(1); // never retried
    }
  });

  it("maps the node's own refusals to a request error that is not retried", async () => {
    const cases: [keyof typeof fixture.errors, number][] = [
      ["cursorWithRange", -32602],
      ["malformedCursor", -32602],
      ["limitTooLarge", -32602],
      ["unknownMethod", -32601],
    ];
    for (const [which, code] of cases) {
      const n = await node(() => realError(which));
      const { rpc } = client([n.url]);
      const error = await failure(rpc.getHealth());
      expect(error, which).toBeInstanceOf(RpcRequestError);
      expect(error).toMatchObject({ kind: "request", code, httpStatus: null });
      expect(n.seen).toHaveLength(1);
    }
  });
});

describe("requests", () => {
  it("sends getEvents with a ledger range as the node expects", async () => {
    const n = await node(() => real("getEvents"));
    const { rpc } = client([n.url]);
    await rpc.getEvents({ startLedger: 100, endLedger: 200, limit: 50, filters: [{ type: "contract", contractIds: ["CA"], topics: [["a", "**"]] }] });
    expect(n.seen[0]?.params).toEqual({
      startLedger: 100,
      endLedger: 200,
      filters: [{ type: "contract", contractIds: ["CA"], topics: [["a", "**"]] }],
      pagination: { limit: 50 },
    });
  });

  it("sends getEvents from a cursor with no ledger range", async () => {
    const n = await node(() => real("getEvents"));
    const { rpc } = client([n.url]);
    await rpc.getEvents({ cursor: "0027126261822259200-0000000001", limit: 10, filters: [] });
    expect(n.seen[0]?.params).toEqual({ filters: [], pagination: { cursor: "0027126261822259200-0000000001", limit: 10 } });
  });

  it("sends configured headers and a JSON content type", async () => {
    const n = await node(() => real("getHealth"));
    const { rpc } = client([n.url], { headers: { "x-api-key": "provider-key-123" } });
    await rpc.getHealth();
    expect(n.seen[0]?.headers["x-api-key"]).toBe("provider-key-123");
    expect(n.seen[0]?.headers["content-type"]).toBe("application/json");
  });

  const invalid: [string, Parameters<RpcClient["getEvents"]>[0]][] = [
    ["a cursor together with startLedger", { cursor: "x", startLedger: 5, filters: [] }],
    ["a cursor together with endLedger", { cursor: "x", endLedger: 5, filters: [] }],
    ["neither startLedger nor cursor", { filters: [] }],
    ["an empty cursor", { cursor: "", filters: [] }],
    ["an endLedger below startLedger", { startLedger: 10, endLedger: 9, filters: [] }],
    ["a negative startLedger", { startLedger: -1, filters: [] }],
    ["a fractional startLedger", { startLedger: 1.5, filters: [] }],
    ["limit 0", { startLedger: 1, limit: 0, filters: [] }],
    ["limit above 10000", { startLedger: 1, limit: 10_001, filters: [] }],
    ["a fractional limit", { startLedger: 1, limit: 2.5, filters: [] }],
    ["6 filters", { startLedger: 1, filters: Array.from({ length: 6 }, () => ({ type: "contract" as const })) }],
    ["6 contract ids in a filter", { startLedger: 1, filters: [{ contractIds: ["a", "b", "c", "d", "e", "f"] }] }],
  ];
  it.each(invalid)("refuses %s before any network call", async (_name, request) => {
    const n = await node(() => real("getEvents"));
    const { rpc } = client([n.url]);
    expect(await failure(rpc.getEvents(request))).toBeInstanceOf(RpcRequestError);
    expect(n.seen).toHaveLength(0);
  });

  it("accepts the limits themselves", async () => {
    const n = await node(() => real("getEvents"));
    const { rpc } = client([n.url]);
    await rpc.getEvents({
      startLedger: 1,
      endLedger: 1,
      limit: 10_000,
      filters: Array.from({ length: 5 }, () => ({ contractIds: ["a", "b", "c", "d", "e"] })),
    });
    await rpc.getEvents({ startLedger: 0, limit: 1, filters: [] });
    expect(n.seen).toHaveLength(2);
  });

  it("refuses bad ledger key lists before any network call", async () => {
    const n = await node(() => real("getLedgerEntries"));
    const { rpc } = client([n.url]);
    for (const keys of [[], Array.from({ length: 201 }, () => "k"), [""]]) expect(await failure(rpc.getLedgerEntries(keys))).toBeInstanceOf(RpcRequestError);
    expect(n.seen).toHaveLength(0);
  });
});

describe("failures that are retried", () => {
  it("retries a 500 and succeeds on the next attempt", async () => {
    const n = await node((_r, i) => (i === 1 ? { status: 500, body: "boom" } : real("getHealth")));
    const { rpc } = client([n.url]);
    expect((await rpc.getHealth()).status).toBe("healthy");
    expect(n.seen).toHaveLength(2);
  });

  const cases: [string, Reply, string][] = [
    ["HTTP 500", { status: 500, body: "boom" }, "http_5xx"],
    ["HTTP 502", { status: 502, body: "<html>bad gateway</html>" }, "http_5xx"],
    ["HTTP 503", { status: 503 }, "http_5xx"],
    ["HTTP 429", { status: 429, body: "slow down" }, "http_429"],
    ["HTTP 408", { status: 408 }, "http_408"],
    ["JSON-RPC internal error", rpcError(-32603, "internal error"), "rpc_internal"],
    ["a connection dropped mid-request", "drop", "network"],
    ["an HTML page with status 200", { status: 200, body: "<html>captive portal</html>" }, "invalid_response"],
    ["a truncated JSON body", { body: '{"jsonrpc":"2.0","id":1,"result":{"status":' }, "invalid_response"],
    ["an empty body", { body: "" }, "invalid_response"],
    ["a JSON array", { body: "[]" }, "invalid_response"],
    ["a JSON string", { body: '"ok"' }, "invalid_response"],
    ["an answer with neither result nor error", body({ jsonrpc: "2.0", id: 1 }), "invalid_response"],
    ["a null result", ok(null), "invalid_response"],
    ["an error with no code", body({ jsonrpc: "2.0", id: 1, error: { message: "x" } }), "invalid_response"],
    ["an error that is a string", body({ jsonrpc: "2.0", id: 1, error: "x" }), "invalid_response"],
    ["a health result that is a list", ok([]), "invalid_response"],
    ["a health result without a ledger", ok({ status: "healthy", oldestLedger: 1, ledgerRetentionWindow: 5 }), "invalid_response"],
    ["a health result with a text ledger", ok({ status: "healthy", latestLedger: "9", oldestLedger: 1, ledgerRetentionWindow: 5 }), "invalid_response"],
    ["a health result with a negative ledger", ok({ status: "healthy", latestLedger: -9, oldestLedger: 1, ledgerRetentionWindow: 5 }), "invalid_response"],
  ];
  it.each(cases)("gives up on %s after the attempts, as unavailable (%s)", async (_name, reply, reason) => {
    const n = await node(() => reply);
    const { rpc } = client([n.url], { maxAttempts: 3 });
    const error = await failure(rpc.getHealth());
    expect(error).toBeInstanceOf(RpcUnavailableError);
    expect(error).toMatchObject({ kind: "unavailable", attempts: 3, reason });
    expect(n.seen).toHaveLength(3);
  });

  it("treats a hung node as a timeout, per attempt", async () => {
    const n = await node(() => "hang");
    const { rpc } = client([n.url], { maxAttempts: 2, timeoutMs: 80 });
    const started = Date.now();
    const error = await failure(rpc.getHealth());
    expect(error).toMatchObject({ kind: "unavailable", reason: "timeout", attempts: 2 });
    expect(Date.now() - started).toBeLessThan(1500);
    expect(n.seen).toHaveLength(2);
  });

  it("treats a refused connection as a network failure", async () => {
    const n = await node(() => real("getHealth"));
    const dead = n.url;
    await n.stop();
    const { rpc } = client([dead], { maxAttempts: 2 });
    expect(await failure(rpc.getHealth())).toMatchObject({ kind: "unavailable", reason: "network", attempts: 2 });
  });

  it("retries a bad events envelope and a bad event entry", async () => {
    const goodPage = { events: [], cursor: "0000000000000000001-0000000000", latestLedger: 9, oldestLedger: 1 };
    for (const bad of [
      { ...goodPage, events: null },
      { ...goodPage, events: ["x"] },
      { ...goodPage, events: [[]] },
      { ...goodPage, cursor: 7 },
      { events: goodPage.events, latestLedger: goodPage.latestLedger, oldestLedger: goodPage.oldestLedger },
      { ...goodPage, latestLedger: undefined },
      { ...goodPage, oldestLedger: 1.5 },
    ]) {
      const n = await node(() => ok(bad));
      const { rpc } = client([n.url], { maxAttempts: 2 });
      expect(await failure(rpc.getEvents({ startLedger: 1, filters: [] })), JSON.stringify(bad)).toMatchObject({
        kind: "unavailable",
        reason: "invalid_response",
      });
    }
  });

  it("recovers when a later attempt gets a good answer after a bad body", async () => {
    const n = await node((_r, i) => (i < 3 ? { body: "<html>" } : real("getHealth")));
    const { rpc } = client([n.url], { maxAttempts: 4 });
    expect((await rpc.getHealth()).latestLedger).toBe(6316025);
    expect(n.seen).toHaveLength(3);
  });

  it("does not stop at 'attempts' when the retries are not needed", async () => {
    const n = await node(() => real("getHealth"));
    const { rpc, delays } = client([n.url]);
    await rpc.getHealth();
    expect(n.seen).toHaveLength(1);
    expect(delays).toEqual([]);
  });
});

describe("failures that are not retried", () => {
  it.each([400, 401, 403, 404, 405, 413, 422])("HTTP %i is a request error after a single attempt", async (status) => {
    const n = await node(() => ({ status, body: "no" }));
    const { rpc } = client([n.url]);
    const error = await failure(rpc.getHealth());
    expect(error).toBeInstanceOf(RpcRequestError);
    expect(error).toMatchObject({ kind: "request", httpStatus: status });
    expect(n.seen).toHaveLength(1);
  });

  it("maps the node's processing limit to a limit error, once, and does not blame the endpoint", async () => {
    const n = await node(() => rpcError(-32001, "request exceeded processing limit threshold"));
    const { rpc } = client([n.url]);
    expect(await failure(rpc.getEvents({ startLedger: 1, filters: [] }))).toBeInstanceOf(RpcLimitError);
    expect(n.seen).toHaveLength(1);
    expect(rpc.endpointStatus()[0]?.consecutiveFailures).toBe(0);
  });

  it("keeps an unrecognised -32600 as a request error, not as a gap", async () => {
    const n = await node(() => rpcError(-32600, "invalid request"));
    const { rpc } = client([n.url]);
    expect(await failure(rpc.getHealth())).toMatchObject({ kind: "request", code: -32600 });
  });

  it("does not follow a redirect and does not send the headers to its target", async () => {
    const target = await node(() => real("getHealth"));
    const redirector = await node(() => ({ status: 302, headers: { location: target.url } }));
    const { rpc } = client([redirector.url], { headers: { "x-api-key": "secret-key" } });
    const error = (await failure(rpc.getHealth())) as RpcRequestError;
    expect(error).toMatchObject({ kind: "request", httpStatus: 302 });
    expect(error.detail).toContain("redirects");
    expect(target.seen).toHaveLength(0);
    expect(redirector.seen).toHaveLength(1);
  });

  it("keeps the node's text in the error but strips control characters and truncates it", async () => {
    const n = await node(() => rpcError(-32602, `bad\u0000\u001b[31m params ${"x".repeat(500)}`));
    const { rpc } = client([n.url]);
    const error = (await failure(rpc.getHealth())) as RpcRequestError;
    for (const char of error.detail) expect(char.codePointAt(0) ?? 0).toBeGreaterThanOrEqual(0x20);
    expect(error.detail.length).toBeLessThanOrEqual(203);
    expect(error.detail.startsWith("bad")).toBe(true);
  });
});

describe("backoff", () => {
  it("grows exponentially with jitter between a half and the whole ceiling, and is capped", async () => {
    const n = await node(() => ({ status: 503 }));
    for (const [random, expected] of [
      [0, [100, 200, 400, 500, 500]],
      [1, [200, 400, 800, 1000, 1000]],
    ] as const) {
      const { rpc, delays } = client([n.url], { maxAttempts: 6, random: () => random, backoff: { baseMs: 200, maxMs: 1000 }, failoverAfter: 100 });
      await failure(rpc.getHealth());
      expect(delays).toEqual(expected);
    }
  });

  it("waits at least as long as Retry-After on a 429, up to the cap", async () => {
    const n = await node((_r, i) => (i === 1 ? { status: 429, headers: { "retry-after": "3" } } : real("getHealth")));
    const { rpc, delays } = client([n.url], { backoff: { baseMs: 100, maxMs: 10_000 } });
    await rpc.getHealth();
    expect(delays).toEqual([3000]);
    const m = await node((_r, i) => (i === 1 ? { status: 503, headers: { "retry-after": "3600" } } : real("getHealth")));
    const { rpc: capped, delays: cappedDelays } = client([m.url], { backoff: { baseMs: 100, maxMs: 2000 } });
    await capped.getHealth();
    expect(cappedDelays).toEqual([2000]);
  });

  it("reads Retry-After given as an HTTP date", async () => {
    const t = 1_800_000_000_000; // a whole second, because HTTP dates have no milliseconds
    const n = await node((_r, i) => (i === 1 ? { status: 503, headers: { "retry-after": new Date(t + 3000).toUTCString() } } : real("getHealth")));
    const { rpc, delays } = client([n.url], { backoff: { baseMs: 100, maxMs: 10_000 }, now: () => t });
    await rpc.getHealth();
    expect(delays).toEqual([3000]);
  });

  it("does not wait after the last attempt when the failure was a result of the wrong shape", async () => {
    const n = await node(() => ok([]));
    const { rpc, delays } = client([n.url], { maxAttempts: 3, failoverAfter: 100 });
    await failure(rpc.getHealth());
    expect(delays).toHaveLength(2);
  });

  it("ignores a Retry-After it cannot read", async () => {
    const n = await node((_r, i) => (i === 1 ? { status: 429, headers: { "retry-after": "soon" } } : real("getHealth")));
    const { rpc, delays } = client([n.url], { backoff: { baseMs: 100, maxMs: 10_000 } });
    await rpc.getHealth();
    expect(delays).toEqual([75]);
  });

  it("does not wait after the last attempt", async () => {
    const n = await node(() => ({ status: 503 }));
    const { rpc, delays } = client([n.url], { maxAttempts: 3, failoverAfter: 100 });
    await failure(rpc.getHealth());
    expect(delays).toHaveLength(2);
  });
});

describe("failover", () => {
  it("moves to the next endpoint after exactly N consecutive failures, within one call", async () => {
    const a = await node(() => ({ status: 500 }));
    const b = await node(() => real("getHealth"));
    const { logger, logged } = memoryLogger();
    const { rpc } = client([a.url, b.url], { failoverAfter: 3, maxAttempts: 4, logger });
    expect((await rpc.getHealth()).status).toBe("healthy");
    expect(a.seen).toHaveLength(3);
    expect(b.seen).toHaveLength(1);
    expect(rpc.endpointStatus().map((s) => s.cooling)).toEqual([true, false]);
    expect(logged.map((l) => l.message)).toEqual(expect.arrayContaining(["rpc endpoint out of rotation", "rpc endpoint switched"]));
  });

  it("does not move after N-1 failures", async () => {
    const a = await node(() => ({ status: 500 }));
    const b = await node(() => real("getHealth"));
    const { rpc } = client([a.url, b.url], { failoverAfter: 3, maxAttempts: 2 });
    expect(await failure(rpc.getHealth())).toBeInstanceOf(RpcUnavailableError);
    expect(a.seen).toHaveLength(2);
    expect(b.seen).toHaveLength(0);
    // The third failure, on the next call, is the one that moves it.
    expect((await rpc.getHealth()).status).toBe("healthy");
    expect(a.seen).toHaveLength(3);
    expect(b.seen).toHaveLength(1);
  });

  it("keeps using the fallback while the preferred endpoint cools, then tries the preferred one again", async () => {
    let t = 1_000_000;
    let aDown = true;
    const a = await node(() => (aDown ? { status: 500 } : real("getHealth")));
    const b = await node(() => real("getHealth"));
    const { rpc } = client([a.url, b.url], { failoverAfter: 2, maxAttempts: 3, cooldownMs: 30_000, now: () => t });
    await rpc.getHealth(); // A, A (cooling), B
    expect([a.seen.length, b.seen.length]).toEqual([2, 1]);
    t += 10_000;
    await rpc.getHealth();
    await rpc.getHealth();
    expect([a.seen.length, b.seen.length]).toEqual([2, 3]); // still cooling: A untouched
    t += 25_000; // cooldown over
    aDown = false;
    await rpc.getHealth();
    expect([a.seen.length, b.seen.length]).toEqual([3, 3]); // back on the preferred endpoint
    expect(rpc.endpointStatus()).toEqual([expect.objectContaining({ consecutiveFailures: 0, cooling: false }), expect.objectContaining({ cooling: false })]);
  });

  it("puts a recovered-then-failing endpoint straight back out of rotation after one more failure", async () => {
    let t = 0;
    const a = await node(() => ({ status: 500 }));
    const b = await node(() => real("getHealth"));
    const { rpc } = client([a.url, b.url], { failoverAfter: 2, maxAttempts: 3, cooldownMs: 1000, now: () => t });
    await rpc.getHealth();
    expect(a.seen).toHaveLength(2);
    t += 2000;
    await rpc.getHealth(); // A is tried once, fails, is out again, B answers
    expect([a.seen.length, b.seen.length]).toEqual([3, 2]);
  });

  it("counts only consecutive failures: a success in between resets the count", async () => {
    const script: Reply[] = [{ status: 500 }, real("getHealth"), { status: 500 }, { status: 500 }, real("getHealth")];
    const a = await node((_r, i) => script[i - 1] ?? real("getHealth"));
    const b = await node(() => real("getHealth"));
    const { rpc } = client([a.url, b.url], { failoverAfter: 3, maxAttempts: 3 });
    for (let i = 0; i < 3; i++) await rpc.getHealth();
    expect(b.seen).toHaveLength(0);
    expect(rpc.endpointStatus()[0]).toMatchObject({ consecutiveFailures: 0, cooling: false });
  });

  it("does not fail over on answers that are the caller's problem", async () => {
    const a = await node(() => realError("startLedgerBelowWindow"));
    const b = await node(() => real("getEvents"));
    const { rpc } = client([a.url, b.url], { failoverAfter: 1 });
    for (let i = 0; i < 3; i++) expect(await failure(rpc.getEvents({ startLedger: 1, filters: [] }))).toBeInstanceOf(RpcOutOfRangeError);
    expect(b.seen).toHaveLength(0);
    expect(rpc.endpointStatus()[0]).toMatchObject({ consecutiveFailures: 0, cooling: false });
  });

  it("fails over on invalid responses too", async () => {
    const a = await node(() => ({ body: "<html>" }));
    const b = await node(() => real("getHealth"));
    const { rpc } = client([a.url, b.url], { failoverAfter: 2, maxAttempts: 3 });
    expect((await rpc.getHealth()).status).toBe("healthy");
    expect(b.seen).toHaveLength(1);
  });

  it("keeps trying when every endpoint is out of rotation, and reports every endpoint it used", async () => {
    let t = 0;
    const a = await node(() => ({ status: 500 }));
    const b = await node(() => ({ status: 500 }));
    const { rpc } = client([a.url, b.url], { failoverAfter: 1, maxAttempts: 4, cooldownMs: 60_000, now: () => t });
    const error = (await failure(rpc.getHealth())) as RpcUnavailableError;
    expect(error).toBeInstanceOf(RpcUnavailableError);
    expect(error.attempts).toBe(4);
    expect(a.seen.length + b.seen.length).toBe(4);
    expect(error.endpointsTried.length).toBeGreaterThanOrEqual(2);
    expect(rpc.endpointStatus().every((s) => s.cooling)).toBe(true);
    t += 1;
    expect(await failure(rpc.getHealth())).toBeInstanceOf(RpcUnavailableError); // still tries, does not hang or throw something else
  });

  it("when all are out of rotation, uses the one that comes back first", async () => {
    let t = 0;
    const a = await node(() => ({ status: 500 }));
    const b = await node(() => ({ status: 500 }));
    const { rpc } = client([a.url, b.url], { failoverAfter: 1, maxAttempts: 1, cooldownMs: 1000, now: () => t });
    await failure(rpc.getHealth()); // t=0: A fails, back at 1000
    t = 100;
    await failure(rpc.getHealth()); // A is out, B fails, back at 1100
    expect([a.seen.length, b.seen.length]).toEqual([1, 1]);
    t = 200; // both out; A returns first
    await failure(rpc.getHealth());
    expect([a.seen.length, b.seen.length]).toEqual([2, 1]);
  });

  it("counts an internal error against the endpoint, so repeated ones fail over", async () => {
    const a = await node(() => rpcError(-32603, "internal error"));
    const b = await node(() => real("getHealth"));
    const { rpc } = client([a.url, b.url], { failoverAfter: 3, maxAttempts: 4 });
    expect((await rpc.getHealth()).status).toBe("healthy");
    expect(a.seen).toHaveLength(3);
    expect(b.seen).toHaveLength(1);
  });

  it("clears the failure count when the node gives a proper answer, even a refusal", async () => {
    const script: Reply[] = [{ status: 500 }, realError("limitTooLarge")];
    const a = await node((_r, i) => script[i - 1] ?? real("getHealth"));
    const { rpc } = client([a.url], { failoverAfter: 3, maxAttempts: 3 });
    expect(await failure(rpc.getHealth())).toBeInstanceOf(RpcRequestError); // 500, then the refusal ends the call
    expect(rpc.endpointStatus()[0]).toMatchObject({ consecutiveFailures: 0, cooling: false });
  });

  it("works with one endpoint", async () => {
    const a = await node(() => ({ status: 500 }));
    const { rpc } = client([a.url], { failoverAfter: 1, maxAttempts: 3 });
    expect(await failure(rpc.getHealth())).toMatchObject({ attempts: 3 });
    expect(a.seen).toHaveLength(3);
  });
});

describe("cancellation", () => {
  it("refuses to start when the signal is already aborted", async () => {
    const n = await node(() => real("getHealth"));
    const { rpc } = client([n.url]);
    const controller = new AbortController();
    controller.abort();
    expect(await failure(rpc.getHealth({ signal: controller.signal }))).toBeInstanceOf(RpcAbortedError);
    expect(n.seen).toHaveLength(0);
  });

  it("stops a call that is waiting on a hung node, without retrying", async () => {
    const n = await node(() => "hang");
    const { rpc } = client([n.url], { timeoutMs: 10_000 });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    const started = Date.now();
    expect(await failure(rpc.getHealth({ signal: controller.signal }))).toBeInstanceOf(RpcAbortedError);
    expect(Date.now() - started).toBeLessThan(1500);
    expect(n.seen).toHaveLength(1);
  });

  it("stops a call that is waiting between retries", async () => {
    const n = await node(() => ({ status: 503 }));
    const rpc = new RpcClient({ endpoints: [n.url], backoff: { baseMs: 60_000, maxMs: 60_000 } });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 80);
    const started = Date.now();
    expect(await failure(rpc.getHealth({ signal: controller.signal }))).toBeInstanceOf(RpcAbortedError);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(n.seen).toHaveLength(1);
  });

  it("does not count an abort against the endpoint", async () => {
    const n = await node(() => "hang");
    const { rpc } = client([n.url], { timeoutMs: 10_000, failoverAfter: 1 });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);
    await failure(rpc.getHealth({ signal: controller.signal }));
    expect(rpc.endpointStatus()[0]).toMatchObject({ consecutiveFailures: 0, cooling: false });
  });
});

describe("configuration", () => {
  const url = "https://rpc.example.org/";
  const bad = (options: Partial<RpcClientOptions> & { endpoints: string[] }): unknown => {
    try {
      new RpcClient(options);
    } catch (error) {
      return error;
    }
    throw new Error("expected the constructor to throw");
  };

  it("needs at least one endpoint", () => {
    expect(bad({ endpoints: [] })).toBeInstanceOf(RpcConfigError);
  });

  it("refuses text that is not a URL, without repeating it", () => {
    const error = bad({ endpoints: ["not a url with KEY-9f8e7d"] }) as Error;
    expect(error).toBeInstanceOf(RpcConfigError);
    expect(error.message).not.toContain("KEY-9f8e7d");
  });

  it("refuses plain http except to loopback or when allowed", () => {
    expect(bad({ endpoints: ["http://rpc.example.org/"] })).toBeInstanceOf(RpcConfigError);
    expect(() => new RpcClient({ endpoints: ["http://127.0.0.1:8000/"] })).not.toThrow();
    expect(() => new RpcClient({ endpoints: ["http://localhost:8000/"] })).not.toThrow();
    expect(() => new RpcClient({ endpoints: ["http://rpc.internal:8000/"], allowInsecureHttp: true })).not.toThrow();
    expect(bad({ endpoints: ["ftp://rpc.example.org/"], allowInsecureHttp: true })).toBeInstanceOf(RpcConfigError);
  });

  it("refuses the same endpoint twice", () => {
    expect(bad({ endpoints: [url, url] })).toBeInstanceOf(RpcConfigError);
  });

  it.each([
    ["timeoutMs", 0],
    ["timeoutMs", 1.5],
    ["maxAttempts", 0],
    ["maxAttempts", -1],
    ["failoverAfter", 0],
    ["cooldownMs", 0],
  ] as const)("refuses %s = %s", (key, value) => {
    expect(bad({ endpoints: [url], [key]: value })).toBeInstanceOf(RpcConfigError);
  });

  it("refuses a backoff whose cap is below its base", () => {
    expect(bad({ endpoints: [url], backoff: { baseMs: 500, maxMs: 100 } })).toBeInstanceOf(RpcConfigError);
  });
});

describe("what never leaks", () => {
  it("keeps the endpoint path, the headers and the parameters out of errors and logs", async () => {
    const n = await node(() => ({ status: 503 }));
    const withKey = `${n.url}v1/PATH-KEY-aa11bb22`;
    const { logger, logged } = memoryLogger();
    const { rpc } = client([withKey], { headers: { authorization: "Bearer HEADER-KEY-cc33dd44" }, logger, maxAttempts: 2 });
    const errors = [await failure(rpc.getEvents({ startLedger: 987_654_321, filters: [] })), await failure(rpc.getHealth())];
    const everything = JSON.stringify([
      errors.map((e) => ({ name: (e as Error).name, message: (e as Error).message, ...(e as object) })),
      logged,
      rpc.endpointStatus(),
    ]);
    expect(everything).not.toContain("PATH-KEY-aa11bb22");
    expect(everything).not.toContain("HEADER-KEY-cc33dd44");
    expect(everything).not.toContain("987654321");
    expect(everything).toContain("0:http://127.0.0.1:"); // the origin is there, for diagnosis
  });

  it("works without a logger", async () => {
    const n = await node((_r, i) => (i === 1 ? { status: 500 } : real("getHealth")));
    const { rpc } = client([n.url]);
    await expect(rpc.getHealth()).resolves.toBeDefined();
  });
});

describe("shapes it accepts", () => {
  it("returns no entries, not null, when the node finds none", async () => {
    const n = await node(() => ok({ entries: null, latestLedger: 12 }));
    const { rpc } = client([n.url]);
    expect(await rpc.getLedgerEntries(["AAAA"])).toEqual({ entries: [], latestLedger: 12 });
  });

  it("keeps optional fields absent when the node omits them", async () => {
    const n = await node((r) =>
      r.method === "getHealth"
        ? ok({ status: "healthy", latestLedger: 9, oldestLedger: 1, ledgerRetentionWindow: 8 })
        : ok({ entries: [{ key: "k", xdr: "x", lastModifiedLedgerSeq: 3 }], latestLedger: 9 }),
    );
    const { rpc } = client([n.url]);
    const health = await rpc.getHealth();
    expect(Object.keys(health)).toEqual(["status", "latestLedger", "oldestLedger", "ledgerRetentionWindow"]);
    const entries = await rpc.getLedgerEntries(["k"]);
    expect(Object.keys(entries.entries[0] ?? {})).toEqual(["key", "xdr", "lastModifiedLedgerSeq"]);
  });

  it("passes odd events through to the parser instead of failing the page", async () => {
    const odd = [{ type: "contract" }, { id: 5, topic: "nope" }, {}];
    const n = await node(() => ok({ events: odd, cursor: "0000000000000000001-0000000000", latestLedger: 9, oldestLedger: 1 }));
    const { rpc } = client([n.url]);
    const page = await rpc.getEvents({ startLedger: 1, filters: [] });
    expect(page.events).toEqual(odd);
    for (const event of page.events) expect(parseSacEvent(event, () => true).status).toBe("unrecognized");
  });

  it("handles many calls at once", async () => {
    const n = await node(() => real("getHealth"));
    const { rpc } = client([n.url]);
    const all = await Promise.all(Array.from({ length: 30 }, () => rpc.getHealth()));
    expect(all.every((h) => h.status === "healthy")).toBe(true);
    expect(n.seen).toHaveLength(30);
  });
});

describe("whatever the node says, only typed errors come out", () => {
  it("survives 600 random bodies and statuses with a bounded number of requests", async () => {
    const randomValue = (depth = 0): unknown => {
      const roll = Math.random();
      if (depth > 2 || roll < 0.3) return [null, true, 0, -5, 1.5, 2 ** 60, "", "x", "0000000000000000001-0000000000"][Math.floor(Math.random() * 9)];
      if (roll < 0.55) return Array.from({ length: Math.floor(Math.random() * 3) }, () => randomValue(depth + 1));
      const o: Record<string, unknown> = {};
      for (const k of ["result", "error", "code", "message", "events", "cursor", "latestLedger", "oldestLedger", "status", "entries", "id", "key", "xdr"])
        if (Math.random() < 0.3) o[k] = randomValue(depth + 1);
      return o;
    };
    const statuses = [200, 200, 200, 200, 500, 429, 404, 302];
    const n = await node(() => {
      if (Math.random() < 0.1) return { body: randomBytes(Math.floor(Math.random() * 40)).toString("latin1") };
      return { status: statuses[Math.floor(Math.random() * statuses.length)] ?? 200, body: JSON.stringify(randomValue()) };
    });
    const { rpc } = client([n.url], { maxAttempts: 2 });
    const calls: (() => Promise<unknown>)[] = [
      () => rpc.getHealth(),
      () => rpc.getLatestLedger(),
      () => rpc.getVersionInfo(),
      () => rpc.getLedgerEntries(["k"]),
      () => rpc.getEvents({ startLedger: 1, filters: [] }),
    ];
    const kinds = new Set<string>();
    for (let i = 0; i < 600; i++) {
      try {
        await calls[i % calls.length]?.();
        kinds.add("ok");
      } catch (error) {
        expect(isRpcError(error), String(error)).toBe(true);
        kinds.add((error as { kind: string }).kind);
      }
    }
    expect(n.seen.length).toBeLessThanOrEqual(1200);
    expect(kinds.has("unavailable")).toBe(true);
  });
});
