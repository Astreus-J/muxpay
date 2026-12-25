import { MuxPay } from "@muxpay/sdk";
import { describe, expect, it } from "vitest";
import { runFeed } from "./cli.ts";
import type { CliContext } from "./cli.ts";
import { renderPayment, tailPayments } from "./tail.ts";
import type { FeedPayment } from "./tail.ts";

const ASSET = "asset-0000-1";
const ALICE = "cus-alice-1";

function payment(n: number, overrides: Partial<FeedPayment> = {}): FeedPayment {
  return {
    id: `pay-${String(n).padStart(4, "0")}`,
    status: "confirmed",
    customerId: ALICE,
    assetId: ASSET,
    amount: "250000000",
    txHash: n.toString(16).padStart(2, "0").repeat(32).slice(0, 64),
    ledger: 1000 + n,
    occurredAt: "2026-12-25T12:00:00Z",
    ...overrides,
  };
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": status >= 400 ? "application/problem+json" : "application/json" } });

/** The payments, customers and assets routes of the API, with cursors that are offsets: enough to tail. */
class FakeTenant {
  readonly payments: FeedPayment[] = [];
  readonly requests: string[] = [];
  /** `true` makes every call fail with a network error, a number an HTTP status. */
  failWith: true | number | undefined;

  readonly mux = (): MuxPay =>
    new MuxPay({ baseUrl: "https://api.invalid", apiKey: "mpk_test", maxRetries: 0, fetch: (url) => this.handle(url) }, { sleep: () => Promise.resolve() });

  private handle(url: string): Promise<Response> {
    const { pathname, searchParams } = new URL(url);
    this.requests.push(`${pathname.replace("/v1", "")}${searchParams.size > 0 ? `?${searchParams.toString()}` : ""}`);
    if (this.failWith === true) return Promise.reject(new TypeError("fetch failed"));
    if (this.failWith !== undefined)
      return Promise.resolve(json(this.failWith, { type: "about:blank", title: "no", status: this.failWith, code: "unauthorized" }));
    const path = pathname.replace("/v1", "");
    if (path === "/payments") {
      const limit = Number(searchParams.get("limit") ?? 20);
      const from = Number((searchParams.get("cursor") ?? "o0").slice(1));
      const data = this.payments.slice(from, from + limit);
      const next = from + limit < this.payments.length ? `o${from + limit}` : null;
      return Promise.resolve(json(200, { data, nextCursor: next }));
    }
    if (path === `/customers/${ALICE}`) return Promise.resolve(json(200, { id: ALICE, externalId: "alice", name: "Alice", metadata: {} }));
    if (path === "/assets") return Promise.resolve(json(200, { data: [{ id: ASSET, code: "MUXUSD", issuer: "G", decimals: 7 }], nextCursor: null }));
    return Promise.resolve(json(404, { type: "about:blank", title: "Not found", status: 404, code: "not_found" }));
  }
}

function harness(tenant: FakeTenant) {
  const out: string[] = [];
  const err: string[] = [];
  let clock = Date.parse("2026-12-25T12:00:00Z");
  const deps = {
    mux: tenant.mux(),
    out: (line: string) => out.push(line),
    err: (line: string) => err.push(line),
    sleep: (ms: number) => {
      clock += ms;
      return Promise.resolve();
    },
    now: () => clock,
  };
  return { deps, out, err };
}

const lines = (out: readonly string[], word: string): string[] => out.filter((line) => line.includes(word));

describe("renderPayment", () => {
  const lookups = { customer: () => "Alice", asset: () => "MUXUSD" };
  const at = Date.parse("2026-12-25T12:03:41Z");

  it("prints what happened and, on a second line, where to check it on chain", () => {
    const [first, second] = renderPayment(payment(3), "new", at, lookups);
    expect(first).toContain("12:03:41");
    expect(first).toContain("NEW");
    expect(first).toContain("confirmed");
    expect(first).toContain("25 MUXUSD");
    expect(first).toContain("Alice");
    expect(first).toContain("ledger 1003");
    expect(first).toContain("0303030…0303".replace("0303030…", "03030303…"));
    expect(second).toContain(`https://stellar.expert/explorer/testnet/tx/${payment(3).txHash}`);
  });

  it("says so when a payment has no customer, and marks a change of status as an update", () => {
    const [first] = renderPayment(payment(4, { customerId: null, status: "unattributed", amount: "15000000" }), "update", at, lookups);
    expect(first).toContain("UPDATE");
    expect(first).toContain("unattributed");
    expect(first).toContain("(no customer)");
    expect(first).toContain("1.5 MUXUSD");
  });
});

describe("tailPayments", () => {
  it("shows the last payments, says how many earlier ones it left out, then waits", async () => {
    const tenant = new FakeTenant();
    for (let n = 1; n <= 8; n += 1) tenant.payments.push(payment(n));
    const { deps, out } = harness(tenant);
    let sleeps = 0;
    const result = await tailPayments(
      {
        ...deps,
        sleep: () => {
          sleeps += 1;
          return Promise.resolve();
        },
      },
      { intervalMs: 2000, history: 3, once: true, maxPolls: 5 },
    );
    expect(sleeps).toBe(0);
    expect(result).toEqual({ appeared: 3, changed: 0 });
    expect(lines(out, "NEW")).toHaveLength(3);
    expect(lines(out, "ledger 1008")).toHaveLength(1);
    expect(lines(out, "ledger 1005")).toHaveLength(0);
    expect(out).toContain("5 earlier payments are not shown (--history 3).");
    expect(out.at(-1)).toContain("Waiting for new payments");
  });

  it("prints a payment that appears later once, with the customer's name and the asset's code, and never again", async () => {
    const tenant = new FakeTenant();
    tenant.payments.push(payment(1));
    const { deps, out } = harness(tenant);
    let polls = 0;
    const base = deps.sleep;
    const feed = tailPayments(
      {
        ...deps,
        sleep: async (ms) => {
          polls += 1;
          if (polls === 1) tenant.payments.push(payment(2, { amount: "400000000" }));
          await base(ms);
        },
      },
      { intervalMs: 2000, history: 0, once: false, maxPolls: 4 },
    );
    const result = await feed;
    expect(result.appeared).toBe(1);
    expect(lines(out, "NEW")).toHaveLength(1);
    expect(lines(out, "40 MUXUSD")).toHaveLength(1);
    expect(lines(out, "Alice")).toHaveLength(1);
  });

  it("prints a payment again as an update when its status changes, once", async () => {
    const tenant = new FakeTenant();
    tenant.payments.push(payment(1, { customerId: null, status: "unattributed" }));
    const { deps, out } = harness(tenant);
    let polls = 0;
    const base = deps.sleep;
    const result = await tailPayments(
      {
        ...deps,
        sleep: async (ms) => {
          polls += 1;
          if (polls === 1) tenant.payments[0] = payment(1, { status: "confirmed" });
          await base(ms);
        },
      },
      { intervalMs: 1000, history: 5, once: false, maxPolls: 4 },
    );
    expect(result).toEqual({ appeared: 1, changed: 1 });
    expect(lines(out, "UPDATE")).toHaveLength(1);
    expect(lines(out, "UPDATE")[0]).toContain("confirmed");
  });

  it("reads only the last page after the first poll, however many payments came before", async () => {
    const tenant = new FakeTenant();
    for (let n = 1; n <= 230; n += 1) tenant.payments.push(payment(n));
    const { deps, out } = harness(tenant);
    let polls = 0;
    const base = deps.sleep;
    await tailPayments(
      {
        ...deps,
        sleep: async (ms) => {
          polls += 1;
          if (polls === 1) tenant.payments.push(payment(231));
          await base(ms);
        },
      },
      { intervalMs: 1000, history: 1, once: false, maxPolls: 3 },
    );
    const paymentCalls = tenant.requests.filter((request) => request.startsWith("/payments"));
    expect(paymentCalls.slice(0, 3)).toEqual(["/payments?limit=100", "/payments?limit=100&cursor=o100", "/payments?limit=100&cursor=o200"]);
    expect(paymentCalls.slice(3)).toEqual(["/payments?limit=100&cursor=o200", "/payments?limit=100&cursor=o200"]);
    expect(lines(out, "ledger 1231")).toHaveLength(1);
    expect(lines(out, "ledger 1230")).toHaveLength(1);
  });

  it("follows into the next page when the last one fills up", async () => {
    const tenant = new FakeTenant();
    for (let n = 1; n <= 99; n += 1) tenant.payments.push(payment(n));
    const { deps, out } = harness(tenant);
    let polls = 0;
    const base = deps.sleep;
    await tailPayments(
      {
        ...deps,
        sleep: async (ms) => {
          polls += 1;
          if (polls === 1) for (let n = 100; n <= 103; n += 1) tenant.payments.push(payment(n));
          await base(ms);
        },
      },
      { intervalMs: 1000, history: 0, once: false, maxPolls: 3 },
    );
    expect(lines(out, "NEW")).toHaveLength(4);
    expect(lines(out, "ledger 1103")).toHaveLength(1);
  });

  it("says once that the API does not answer, keeps trying, and says when it is back", async () => {
    const tenant = new FakeTenant();
    tenant.payments.push(payment(1));
    const { deps, out, err } = harness(tenant);
    let polls = 0;
    const base = deps.sleep;
    await tailPayments(
      {
        ...deps,
        sleep: async (ms) => {
          polls += 1;
          tenant.failWith = polls === 1 || polls === 2 ? true : undefined;
          if (polls === 3) tenant.payments.push(payment(2));
          await base(ms);
        },
      },
      { intervalMs: 1000, history: 1, once: false, maxPolls: 5 },
    );
    expect(err).toHaveLength(1);
    expect(err[0]).toContain("the API did not answer");
    expect(lines(out, "the API answers again")).toHaveLength(1);
    expect(lines(out, "NEW")).toHaveLength(2);
  });

  it("stops with the error when the key is refused, instead of trying again forever", async () => {
    const tenant = new FakeTenant();
    tenant.failWith = 401;
    const { deps } = harness(tenant);
    await expect(tailPayments(deps, { intervalMs: 1000, history: 1, once: false, maxPolls: 3 })).rejects.toThrow();
    expect(tenant.requests).toHaveLength(1);
  });

  it("fails with --once when the API cannot be reached, because there is nothing to show", async () => {
    const tenant = new FakeTenant();
    tenant.failWith = true;
    const { deps } = harness(tenant);
    await expect(tailPayments(deps, { intervalMs: 1000, history: 1, once: true })).rejects.toThrow(/nothing to show/);
  });

  it("stops when it is told to", async () => {
    const tenant = new FakeTenant();
    tenant.payments.push(payment(1));
    const { deps } = harness(tenant);
    const stop = new AbortController();
    let polls = 0;
    const base = deps.sleep;
    await tailPayments(
      {
        ...deps,
        sleep: async (ms) => {
          polls += 1;
          if (polls === 2) stop.abort();
          await base(ms);
        },
      },
      { intervalMs: 1000, history: 1, once: false, signal: stop.signal },
    );
    expect(polls).toBe(2);
  });
});

describe("runFeed", () => {
  function context(
    tenant: FakeTenant,
    argv: string[],
    env: Record<string, string> = { MUXPAY_API_KEY: "mpk_test" },
  ): { ctx: CliContext; out: string[]; err: string[] } {
    const out: string[] = [];
    const err: string[] = [];
    const ctx: CliContext = {
      argv,
      env,
      root: "/nonexistent",
      io: { out: (line) => out.push(line), err: (line) => err.push(line) },
      makeMux: () => tenant.mux(),
      sleep: () => Promise.resolve(),
      now: () => Date.parse("2026-12-25T12:00:00Z"),
    };
    return { ctx, out, err };
  }

  it("prints the usage", async () => {
    const { ctx, out } = context(new FakeTenant(), ["--help"]);
    expect(await runFeed(ctx)).toBe(0);
    expect(out.join("\n")).toContain("A live feed of the demo tenant's payments");
  });

  it("prints the payments and stops with --once", async () => {
    const tenant = new FakeTenant();
    tenant.payments.push(payment(1), payment(2));
    const { ctx, out } = context(tenant, ["--once"]);
    expect(await runFeed(ctx)).toBe(0);
    expect(lines(out, "NEW")).toHaveLength(2);
    expect(out.join("\n")).not.toContain("mpk_test");
  });

  it.each([
    [["--interval", "0"], /--interval/],
    [["--interval", "abc"], /--interval/],
    [["--history", "-1"], /--history/],
    [["--history", "1.5"], /--history/],
  ])("refuses the argument %j", async (argv, message) => {
    const { ctx, err } = context(new FakeTenant(), argv);
    expect(await runFeed(ctx)).toBe(1);
    expect(err.join("\n")).toMatch(message);
  });

  it("says what to do when there is no key", async () => {
    const { ctx, err } = context(new FakeTenant(), ["--once"], {});
    expect(await runFeed(ctx)).toBe(1);
    expect(err.join("\n")).toContain("No API key");
  });

  it("returns 1 with a clear message when the key is refused", async () => {
    const tenant = new FakeTenant();
    tenant.failWith = 401;
    const { ctx, err } = context(tenant, ["--once"]);
    expect(await runFeed(ctx)).toBe(1);
    expect(err[0]).toMatch(/^ERROR:/);
  });
});
