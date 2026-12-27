import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeStellarRpc } from "./fake-stellar-rpc.js";

const SAC = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const OTHER = "CBQHNAXSI55GX2GN6D67GK7BHVPSLJUGZQEU7WJ5LKR5PNUCGLIMAO4K";
const TRANSFER = "AAAADwAAAAh0cmFuc2Zlcg==";
const MINT = "AAAADwAAAARtaW50";

let rpc: FakeStellarRpc;

beforeEach(async () => {
  rpc = await FakeStellarRpc.start({ latestLedger: 1_000, retentionLedgers: 100 });
});
afterEach(() => rpc.stop());

interface RpcEvent {
  id: string;
  ledger: number;
  type: string;
  [key: string]: unknown;
}
interface Reply {
  result?: { events: RpcEvent[]; cursor: string; [key: string]: unknown };
  error?: { code: number; message: string; data?: unknown };
}
const call = async (method: string, params?: unknown): Promise<Reply> => {
  const res = await fetch(rpc.url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return (await res.json()) as Reply;
};
const resultOf = (reply: Reply): NonNullable<Reply["result"]> => {
  if (reply.result === undefined) throw new Error(`expected a result, got ${JSON.stringify(reply.error)}`);
  return reply.result;
};
const getEvents = (params: Record<string, unknown> = {}) => call("getEvents", { filters: [], ...params });
const ledgerOf = (id: string): number => Number(BigInt(id.slice(0, 19)) >> 32n);
const add = (ledger: number, contractId = SAC, topic = [TRANSFER]) => rpc.addEvent({ ledger, contractId, topic, value: "AAAA" });

describe("node state", () => {
  it("reports the tip and a retention window that moves with it", async () => {
    expect((await call("getHealth")).result).toMatchObject({ status: "healthy", latestLedger: 1_000, oldestLedger: 901, ledgerRetentionWindow: 100 });
    rpc.advanceTo(1_050);
    expect((await call("getHealth")).result).toMatchObject({ latestLedger: 1_050, oldestLedger: 951 });
    expect((await call("getLatestLedger")).result).toMatchObject({ sequence: 1_050, protocolVersion: 30 });
  });

  it("closes the ledger of an event added beyond the tip", () => {
    add(1_200);
    expect(rpc.tip).toBe(1_200);
  });

  it("answers an unknown method with -32601", async () => {
    expect((await call("noSuchMethod")).error).toMatchObject({ code: -32601 });
  });
});

describe("event ids", () => {
  it("are <19-digit TOID>-<10-digit index>, carry the ledger, and count up inside one operation", () => {
    const [first, second] = [add(950), add(950)];
    expect(first.id).toMatch(/^\d{19}-\d{10}$/);
    expect(ledgerOf(first.id)).toBe(950);
    expect(first.id.endsWith("-0000000000")).toBe(true);
    expect(second.id.endsWith("-0000000001")).toBe(true);
  });

  it("increase strictly in ledger, transaction and operation order, whatever the insertion order", async () => {
    rpc.addEvent({ ledger: 960, contractId: SAC, topic: [TRANSFER], value: "AAAA", transactionIndex: 1 });
    rpc.addEvent({ ledger: 960, contractId: SAC, topic: [TRANSFER], value: "AAAA", transactionIndex: 0, operationIndex: 2 });
    add(940);
    const ids = ((await getEvents({ startLedger: 901 })).result?.["events"] as { id: string }[]).map((e) => e.id);
    expect(ids).toEqual([...ids].sort());
    expect(ids.map(ledgerOf)).toEqual([940, 960, 960]);
  });
});

describe("getEvents paging and cursors", () => {
  it("returns a full page with the last event id as cursor and resumes strictly after it, without loss or repeat", async () => {
    const added = [920, 930, 940, 950, 960].map((ledger) => add(ledger));
    const first = resultOf(await getEvents({ startLedger: 901, pagination: { limit: 2 } }));
    expect(first["events"]).toHaveLength(2);
    expect(first["cursor"]).toBe(added[1]?.id);

    const seen = [...first["events"]];
    let cursor = first["cursor"];
    for (let guard = 0; guard < 10; guard++) {
      const page = resultOf(await getEvents({ pagination: { cursor, limit: 2 } }));
      seen.push(...page["events"]);
      if (page["events"].length < 2) break;
      cursor = page["cursor"];
    }
    expect(seen.map((e: { id: string }) => e.id)).toEqual(added.map((e) => e.id));
  });

  it("ends a short page at the end of the scanned span, so an empty page still advances the cursor", async () => {
    const small = await FakeStellarRpc.start({ latestLedger: 1_000, retentionLedgers: 900, maxScanLedgers: 100 });
    try {
      const reply = await fetch(small.url, {
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getEvents", params: { startLedger: 101, filters: [] } }),
      });
      const { result } = (await reply.json()) as Reply;
      expect(result?.["events"]).toEqual([]);
      expect(result?.["cursor"]).toMatch(/-4294967295$/);
      expect(ledgerOf(result?.cursor ?? "")).toBe(200);
    } finally {
      await small.stop();
    }
  });

  it("treats endLedger as exclusive", async () => {
    add(950);
    add(951);
    expect((await getEvents({ startLedger: 950, endLedger: 951 })).result?.["events"]).toHaveLength(1);
    expect((await getEvents({ startLedger: 950, endLedger: 950 })).result?.["events"]).toHaveLength(0);
  });

  it("filters by contract id and by topic, with the * and ** wildcards", async () => {
    add(950, SAC, [TRANSFER, "AAAA"]);
    add(951, OTHER, [TRANSFER, "AAAA"]);
    add(952, SAC, [MINT, "AAAA"]);
    const ids = async (filters: object[]) => ((await getEvents({ startLedger: 901, filters })).result?.["events"] as { ledger: number }[]).map((e) => e.ledger);

    expect(await ids([{ contractIds: [SAC] }])).toEqual([950, 952]);
    expect(await ids([{ contractIds: [SAC], topics: [[TRANSFER, "*"]] }])).toEqual([950]);
    expect(await ids([{ topics: [[TRANSFER, "**"]] }])).toEqual([950, 951]);
    expect(await ids([{ contractIds: [OTHER] }, { topics: [[MINT, "*"]] }])).toEqual([951, 952]);
  });
});

describe("getEvents errors, as the public nodes answer them", () => {
  it.each([
    [
      "a cursor together with a ledger range",
      { startLedger: 950, pagination: { cursor: "0000000000000000000-0000000000" } },
      -32602,
      "ledger ranges and cursor cannot both be set",
    ],
    ["a malformed cursor", { pagination: { cursor: "nope" } }, -32602, "invalid parameters"],
    ["a limit above 10000", { startLedger: 950, pagination: { limit: 10_001 } }, -32602, "limit must not exceed 10000"],
    ["more than 5 filters", { startLedger: 950, filters: Array.from({ length: 6 }, () => ({})) }, -32602, "filters must not exceed 5"],
  ])("rejects %s", async (_name, params, code, message) => {
    expect((await getEvents(params)).error).toMatchObject({ code, message });
  });

  it("answers -32600 with the window for a start ledger below it or above the tip, and for a stale cursor", async () => {
    const message = "startLedger must be within the ledger range: 901 - 1000";
    expect((await getEvents({ startLedger: 900 })).error).toEqual({ code: -32600, message });
    expect((await getEvents({ startLedger: 1_001 })).error).toEqual({ code: -32600, message });
    const stale = add(905).id;
    rpc.advanceTo(1_100);
    expect((await getEvents({ pagination: { cursor: stale } })).error).toMatchObject({ code: -32600 });
  });
});

describe("scripted faults", () => {
  it("fail the next call only, then the node behaves again", async () => {
    rpc.fail("getHealth", { http: 503, body: "busy" });
    expect((await fetch(rpc.url, { method: "POST", body: JSON.stringify({ method: "getHealth" }) })).status).toBe(503);
    expect((await call("getHealth")).result).toMatchObject({ status: "healthy" });
  });

  it("can answer a JSON-RPC error, garbage, or a dropped connection, and count down `times`", async () => {
    rpc.fail("getEvents", { rpcError: { code: -32001, message: "request exceeded processing limit threshold" } }, 2);
    expect((await getEvents({ startLedger: 950 })).error).toMatchObject({ code: -32001 });
    expect((await getEvents({ startLedger: 950 })).error).toMatchObject({ code: -32001 });
    expect((await getEvents({ startLedger: 950 })).result).toBeDefined();

    rpc.fail("*", "garbage");
    const garbage = await fetch(rpc.url, { method: "POST", body: JSON.stringify({ method: "getHealth" }) });
    expect(garbage.headers.get("content-type")).toContain("text/html");

    rpc.fail("getHealth", "drop");
    await expect(call("getHealth")).rejects.toThrow();
  });

  it("can hang until the caller gives up", async () => {
    rpc.fail("getHealth", "hang");
    await expect(fetch(rpc.url, { method: "POST", body: JSON.stringify({ method: "getHealth" }), signal: AbortSignal.timeout(150) })).rejects.toThrow();
  });

  it("records every request, faulted ones included", async () => {
    rpc.fail("getHealth", { http: 500 });
    await fetch(rpc.url, { method: "POST", body: JSON.stringify({ method: "getHealth" }) });
    await call("getHealth");
    await call("getLatestLedger");
    expect(rpc.callsTo("getHealth")).toHaveLength(2);
    expect(rpc.requests.map((request) => request.method)).toEqual(["getHealth", "getHealth", "getLatestLedger"]);
  });
});

describe("limits, defaults and filters, at their edges", () => {
  it("accepts exactly 10000 as the limit, exactly 5 filters, and a start ledger equal to the tip", async () => {
    const reply = await getEvents({ startLedger: 1_000, pagination: { limit: 10_000 }, filters: Array.from({ length: 5 }, () => ({})) });
    expect(reply.error).toBeUndefined();
  });

  it.each(["1-1", "0000000000000000000-000000000", "0000000000000000000-00000000000", "0000000000000000000_0000000000"])(
    "rejects the cursor %s as an invalid event id",
    async (cursor) => {
      expect((await getEvents({ pagination: { cursor } })).error).toMatchObject({ code: -32602, message: "invalid parameters" });
    },
  );

  it("starts at the tip when no start ledger is given, and clips an end beyond the tip", async () => {
    add(950);
    add(1_000);
    expect(((await getEvents()).result?.["events"] as { ledger: number }[]).map((e) => e.ledger)).toEqual([1_000]);

    const clipped = resultOf(await getEvents({ startLedger: 950, endLedger: 5_000 }));
    expect(clipped["events"]).toHaveLength(2);
    expect(ledgerOf(clipped["cursor"])).toBe(1_000);
  });

  it("matches a topic segment by segment, and by length unless a ** ends the pattern", async () => {
    add(950, SAC, [TRANSFER]);
    add(951, SAC, [TRANSFER, "AAAA"]);
    add(952, SAC, [TRANSFER, "AAAA", "BBBB"]);
    const ledgers = async (topics: string[][]) =>
      ((await getEvents({ startLedger: 901, filters: [{ topics }] })).result?.["events"] as { ledger: number }[]).map((e) => e.ledger);

    expect(await ledgers([[TRANSFER]])).toEqual([950]);
    expect(await ledgers([[TRANSFER, "*"]])).toEqual([951]);
    expect(await ledgers([[TRANSFER, "*", "*"]])).toEqual([952]);
  });

  it("gives events the type contract unless told otherwise, and filters by type", async () => {
    add(950);
    rpc.addEvent({ ledger: 951, contractId: SAC, topic: [TRANSFER], value: "AAAA", type: "system" });
    const types = async (type?: string) =>
      ((await getEvents({ startLedger: 901, filters: type === undefined ? [] : [{ type }] })).result?.["events"] as { type: string }[]).map((e) => e.type);

    expect(await types()).toEqual(["contract", "system"]);
    expect(await types("contract")).toEqual(["contract"]);
    expect(await types("system")).toEqual(["system"]);
  });

  it("answers with the id of the request", async () => {
    const res = await fetch(rpc.url, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "getHealth" }) });
    expect(((await res.json()) as { id: number }).id).toBe(7);
  });

  it("keeps the stock 7 day retention window unless told otherwise (VF-26)", async () => {
    const stock = await FakeStellarRpc.start({ latestLedger: 500_000 });
    try {
      const { result } = (await (
        await fetch(stock.url, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth" }) })
      ).json()) as Reply;
      expect(result).toMatchObject({ ledgerRetentionWindow: 120_960, oldestLedger: 500_000 - 120_960 + 1 });
    } finally {
      await stock.stop();
    }
  });
});
