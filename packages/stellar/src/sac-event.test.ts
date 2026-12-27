import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Address, Asset, Networks, scValToNative, StrKey, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { parseSacEvent, type NormalizedTransfer, type RpcContractEvent, type SacEventResult } from "./sac-event.js";

// ---------------------------------------------------------------------------------------------------------
// Fixtures. Everything under "real" was captured from the public testnet RPC by scripts/spikes/s03-capture-events.mjs
// (or by spike R-01) and is untouched. Everything built in this file is synthetic and says so.
// ---------------------------------------------------------------------------------------------------------

const readJson = <T>(name: string): T => JSON.parse(readFileSync(fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url)), "utf8")) as T;

interface Capture {
  cases: Record<string, Record<string, RpcContractEvent[]>>;
}
const capture = readJson<Capture>("sac-events-testnet.json");
const realEvents = Object.entries(capture.cases).flatMap(([symbol, byShape]) =>
  Object.entries(byShape).flatMap(([shape, events]) => events.map((event) => ({ symbol, shape, event }))),
);

/** A contract is a genuine SAC when the asset named in its events derives exactly its contract id. An oracle that does not use the parser. */
function genuineSacs(): Set<string> {
  const found = new Set<string>();
  for (const { event } of realEvents) {
    const last = event.topic[event.topic.length - 1];
    if (last === undefined) continue;
    const topic = xdr.ScVal.fromXdr(last, "base64");
    if (topic.type !== "scvString") continue;
    const name = topic.str.toString();
    try {
      const asset = name === "native" ? Asset.native() : new Asset(...(name.split(":") as [string, string]));
      if (asset.contractId(Networks.TESTNET) === event.contractId) found.add(event.contractId);
    } catch {
      // not an asset string: not a SAC event
    }
  }
  return found;
}
const SACS = genuineSacs();

const e01 = readJson<{
  sacContractId: string;
  vaultContractId: string;
  txHash: string;
  ledger: number;
  muxId: string;
  amountStroops: string;
  event: Record<string, unknown> & { id: string; ledgerClosedAt: string; topicXdr: string[]; valueXdr: string };
}>("cap84-sac-transfer-event.json");
/** The R-01 file stores the RPC fields as topicXdr and valueXdr; the RPC itself calls them topic and value. */
const e01Event: RpcContractEvent = {
  id: e01.event.id,
  type: "contract",
  ledger: e01.ledger,
  ledgerClosedAt: e01.event.ledgerClosedAt,
  contractId: e01.sacContractId,
  txHash: e01.txHash,
  topic: e01.event.topicXdr,
  value: e01.event.valueXdr,
};

const GA = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 1));
const GB = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 2));
const CA = StrKey.encodeContract(Buffer.alloc(32, 3));
const SYNTHETIC_SAC = StrKey.encodeContract(Buffer.alloc(32, 9));
const registry = new Set([SYNTHETIC_SAC]);

const b64 = (v: xdr.ScVal): string => v.toXdr("base64");
const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const addr = (a: string) => new Address(a).toScVal();
const i128 = (n: bigint) => xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: n >> 64n, lo: n & (2n ** 64n - 1n) }));
const entry = (key: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: sym(key), val });
const muxMap = (amount: xdr.ScVal, mux: xdr.ScVal) => xdr.ScVal.scvMap([entry("amount", amount), entry("to_muxed_id", mux)]);

interface Synthetic {
  contractId?: string;
  type?: string;
  topic?: xdr.ScVal[];
  value?: xdr.ScVal;
}
/** A synthetic event with the envelope of a real one. */
function synthetic(over: Synthetic = {}): RpcContractEvent {
  return {
    id: "0027091945033576448-0000000000",
    type: over.type ?? "contract",
    ledger: 6307835,
    ledgerClosedAt: "2026-12-18T11:00:00Z",
    contractId: over.contractId ?? SYNTHETIC_SAC,
    txHash: "ab".repeat(32),
    topic: (over.topic ?? [sym("transfer"), addr(GA), addr(CA), xdr.ScVal.scvString("native")]).map(b64),
    value: b64(over.value ?? i128(1n)),
  };
}
const transfer = (r: SacEventResult): NormalizedTransfer => {
  if (r.status !== "parsed") throw new Error(`expected parsed, got ${JSON.stringify(r)}`);
  return r.transfer;
};
const unrecognizedReason = (r: SacEventResult): string => (r.status === "unrecognized" ? r.reason : `(${r.status})`);

// ---------------------------------------------------------------------------------------------------------

describe("real testnet events", () => {
  it("has captured genuine SACs and a spread of shapes to test against", () => {
    expect(SACS.size).toBeGreaterThanOrEqual(5);
    expect(realEvents.length).toBeGreaterThanOrEqual(40);
  });

  it("parses a plain native transfer to exact values", () => {
    const event = realEvents.find((e) => e.event.id === "0027091945033576448-0000000000")?.event;
    expect(event).toBeDefined();
    expect(transfer(parseSacEvent(event, SACS))).toEqual({
      kind: "transfer",
      eventId: "0027091945033576448-0000000000",
      ledger: 6307835,
      ledgerClosedAt: event?.ledgerClosedAt,
      txHash: event?.txHash,
      contractId: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
      asset: "native",
      from: "GB5FCYPSK4ET44OVBXLJHWFW5LNG3ZLPUFSJTJBCGIM43JIU4RGYRLCH",
      to: "GBTORQK3ZR3RPJF4WTTSH5KVDOAZ4BJI7PD2ECLSBDNHRG4ICNC4JJZV",
      amount: 20000000n,
      muxedId: null,
    });
  });

  it("parses a transfer with a u64 mux id (map value) to exact values", () => {
    const event = realEvents.find((e) => e.event.id === "0027091962213445632-0000000000")?.event;
    const t = transfer(parseSacEvent(event, SACS));
    expect(t).toMatchObject({
      kind: "transfer",
      contractId: "CAWESKKSZGTHOEOQJX22WLZVXVJ5FIH5EYQRXCFKKCZ47L55FZMY7RIS",
      asset: "USDC:GCZC3VUBR5SJSBTC5LNOBCL6YXEHORPVN3NWYT4MSBTJJ25VYM2X66YU",
      from: "GCCJL57JNHFHHBYKWK26GQM355ORYOTSYLSE2QWLU77JVLL3SVFHKDWZ",
      to: "GAI6RTDRFHNIJ2UQQNS4H4HLE2JRDATZHEY5A5OSL2YP3VHDBS7NV774",
      amount: 352524700000n,
      muxedId: 424451144n,
    });
  });

  it("parses a mint, with no sender, with and without a mux id", () => {
    const plain = transfer(parseSacEvent(realEvents.find((e) => e.event.id === "0027091945033572357-0000000000")?.event, SACS));
    expect(plain).toMatchObject({
      kind: "mint",
      from: null,
      to: "GBRLODXBXEAIR55HDCI32J7J6HK5VBPMJPQTDMCNJSPHDURUATKXCMOM",
      amount: 602100600000n,
      muxedId: null,
      asset: "USDC:GCZC3VUBR5SJSBTC5LNOBCL6YXEHORPVN3NWYT4MSBTJJ25VYM2X66YU",
    });
    const muxed = realEvents.find((e) => e.symbol === "mint" && e.shape.includes("to_muxed_id:scvU64"))?.event;
    expect(transfer(parseSacEvent(muxed, SACS))).toMatchObject({ kind: "mint", from: null, amount: 1225000000n, muxedId: 9919191919n });
  });

  it("parses the E-01 transfer to the vault: destination is the vault C... and the id is 1001", () => {
    const t = transfer(parseSacEvent(e01Event, new Set([e01.sacContractId])));
    expect(t).toMatchObject({
      kind: "transfer",
      eventId: "0027119858026061824-0000000000",
      ledger: 6314334,
      contractId: e01.sacContractId,
      to: e01.vaultContractId,
      amount: BigInt(e01.amountStroops),
      muxedId: 1001n,
    });
    expect(t.asset).toMatch(/^MUXUSD:G[A-Z2-7]{55}$/);
    expect(t.from).toMatch(/^G[A-Z2-7]{55}$/);
  });

  it("agrees with the SDK's own decoding on every event from a genuine SAC (independent oracle)", () => {
    let parsed = 0;
    for (const { event } of realEvents) {
      if (!SACS.has(event.contractId)) continue;
      const result = parseSacEvent(event, SACS);
      const topics = event.topic.map((t) => scValToNative(xdr.ScVal.fromXdr(t, "base64")) as unknown);
      const value = scValToNative(xdr.ScVal.fromXdr(event.value, "base64")) as unknown;
      const name = topics[0];
      if (name === "burn" || name === "clawback") {
        expect(result.status, `${name} ${event.id}`).toBe("removal");
        continue;
      }
      if (name !== "transfer" && name !== "mint") {
        expect(result).toEqual({ status: "ignored", reason: "other_event_type" });
        continue;
      }
      const isMap = typeof value === "object" && value !== null;
      const amount = isMap ? (value as { amount: bigint }).amount : (value as bigint);
      const mux = isMap ? (value as { to_muxed_id: unknown }).to_muxed_id : null;
      if (typeof mux !== "bigint" && mux !== null) {
        expect(unrecognizedReason(result)).toBe("unsupported_muxed_id_type");
        continue;
      }
      const t = transfer(result);
      parsed++;
      expect(t.kind).toBe(name);
      expect(t.amount).toBe(amount);
      expect(t.muxedId).toBe(mux);
      expect(t.to).toBe(name === "transfer" ? topics[2] : topics[1]);
      expect(t.from).toBe(name === "transfer" ? topics[1] : null);
      expect(t.asset).toBe(topics[topics.length - 1]);
      expect(t.eventId).toBe(event.id);
      expect(t.contractId).toBe(event.contractId);
    }
    expect(parsed).toBeGreaterThanOrEqual(6);
  });

  it("reports real SAC events with a text or bytes mux id as unrecognized, not as a plain transfer", () => {
    const text = realEvents.find((e) => e.shape.includes("to_muxed_id:scvString") && SACS.has(e.event.contractId))?.event;
    const bytes = realEvents.find((e) => e.shape.includes("to_muxed_id:scvBytes") && SACS.has(e.event.contractId))?.event;
    expect(text).toBeDefined();
    expect(bytes).toBeDefined();
    for (const event of [text, bytes]) {
      const r = parseSacEvent(event, SACS);
      expect(r).toMatchObject({ status: "unrecognized", reason: "unsupported_muxed_id_type" });
    }
  });

  it("skips real transfer and mint events of other contracts instead of failing on them", () => {
    const foreign = realEvents.filter((e) => !SACS.has(e.event.contractId) && (e.symbol === "transfer" || e.symbol === "mint"));
    expect(foreign.length).toBeGreaterThanOrEqual(10);
    for (const { event } of foreign) expect(parseSacEvent(event, SACS)).toEqual({ status: "ignored", reason: "unregistered_contract" });
  });

  it("reads the real burn and clawback events of a registered SAC as removals, with the exact amount and the address they took it from", () => {
    const removals = realEvents.filter((e) => SACS.has(e.event.contractId) && (e.symbol === "burn" || e.symbol === "clawback"));
    expect(removals.length).toBeGreaterThanOrEqual(2);
    expect(new Set(removals.map((e) => e.symbol))).toEqual(new Set(["burn", "clawback"]));
    for (const { event, symbol } of removals) {
      const result = parseSacEvent(event, SACS);
      if (result.status !== "removal") throw new Error(`expected removal, got ${JSON.stringify(result)}`);
      const [name, from, asset] = event.topic.map((t) => scValToNative(xdr.ScVal.fromXdr(t, "base64")) as unknown);
      expect(name).toBe(symbol);
      expect(result.removal).toEqual({
        kind: symbol,
        eventId: event.id,
        ledger: event.ledger,
        ledgerClosedAt: event.ledgerClosedAt,
        txHash: event.txHash,
        contractId: event.contractId,
        asset,
        from,
        amount: BigInt(scValToNative(xdr.ScVal.fromXdr(event.value, "base64")) as bigint),
      });
    }
  });

  it("never throws and never mis-parses when every contract is treated as registered", () => {
    for (const { event, symbol } of realEvents) {
      const r = parseSacEvent(event, () => true);
      if (r.status === "parsed") {
        expect(SACS.has(event.contractId), `${symbol} ${event.id} parsed from a non-SAC`).toBe(true);
        expect(r.transfer.amount >= 0n).toBe(true);
      }
    }
  });

  it("is deterministic: the same event gives the same result", () => {
    for (const { event } of realEvents) expect(parseSacEvent(event, SACS)).toEqual(parseSacEvent(structuredClone(event), SACS));
  });
});

describe("burn and clawback", () => {
  const removal = (kind: "burn" | "clawback", over: Synthetic = {}) =>
    synthetic({ topic: [sym(kind), addr(CA), xdr.ScVal.scvString("USDC:GISSUER")], value: i128(40n), ...over });

  it.each(["burn", "clawback"] as const)("reads a synthetic %s", (kind) => {
    expect(parseSacEvent(removal(kind), registry)).toEqual({
      status: "removal",
      removal: {
        kind,
        eventId: "0027091945033576448-0000000000",
        ledger: 6307835,
        ledgerClosedAt: "2026-12-18T11:00:00Z",
        txHash: "ab".repeat(32),
        contractId: SYNTHETIC_SAC,
        asset: "USDC:GISSUER",
        from: CA,
        amount: 40n,
      },
    });
  });

  it.each(["burn", "clawback"] as const)("keeps the whole i128 of a %s", (kind) => {
    const max = 2n ** 127n - 1n;
    const result = parseSacEvent(removal(kind, { value: i128(max) }), registry);
    expect(result).toMatchObject({ status: "removal", removal: { amount: max } });
  });

  it.each(["burn", "clawback"] as const)("reports a %s that is not the known shape instead of guessing", (kind) => {
    const cases: [string, Synthetic, string][] = [
      ["four topics", { topic: [sym(kind), addr(GA), addr(CA), xdr.ScVal.scvString("native")] }, "unexpected_topic_count"],
      ["two topics", { topic: [sym(kind), addr(GA)] }, "unexpected_topic_count"],
      ["a sender that is not an address", { topic: [sym(kind), xdr.ScVal.scvU32(1), xdr.ScVal.scvString("native")] }, "unexpected_topic_type"],
      ["an asset that is not a string", { topic: [sym(kind), addr(GA), xdr.ScVal.scvU32(1)] }, "unexpected_topic_type"],
      ["an empty asset", { topic: [sym(kind), addr(GA), xdr.ScVal.scvString("")] }, "unexpected_topic_type"],
      ["a muxed value", { value: xdr.ScVal.scvMap([]) }, "unexpected_value_shape"],
      ["a value that is not an i128", { value: xdr.ScVal.scvU64(xdr.Uint64.fromString("5")) }, "unexpected_value_shape"],
      ["a negative amount", { value: i128(-1n) }, "negative_amount"],
    ];
    for (const [label, over, reason] of cases) expect(unrecognizedReason(parseSacEvent(removal(kind, over), registry)), label).toBe(reason);
  });

  it("ignores a burn of a contract that is not registered", () => {
    expect(parseSacEvent(removal("burn", { contractId: StrKey.encodeContract(Buffer.alloc(32, 7)) }), registry)).toEqual({
      status: "ignored",
      reason: "unregistered_contract",
    });
  });
});

describe("amounts", () => {
  const cases: [string, bigint][] = [
    ["zero", 0n],
    ["one stroop", 1n],
    ["i64::MAX", 2n ** 63n - 1n],
    ["i64::MAX + 1", 2n ** 63n],
    ["u64::MAX", 2n ** 64n - 1n],
    ["2^64", 2n ** 64n],
    ["2^100 + 12345", 2n ** 100n + 12345n],
    ["i128::MAX", 2n ** 127n - 1n],
  ];
  it.each(cases)("parses %s exactly", (_name, amount) => {
    expect(transfer(parseSacEvent(synthetic({ value: i128(amount) }), registry)).amount).toBe(amount);
    expect(transfer(parseSacEvent(synthetic({ value: muxMap(i128(amount), xdr.ScVal.scvU64(7n)) }), registry))).toMatchObject({ amount, muxedId: 7n });
  });

  it("round-trips 1000 random amounts and mux ids", () => {
    for (let i = 0; i < 1000; i++) {
      const amount = BigInt(`0x${randomBytes(16).toString("hex")}`) & (2n ** 127n - 1n);
      const mux = BigInt(`0x${randomBytes(8).toString("hex")}`);
      expect(transfer(parseSacEvent(synthetic({ value: muxMap(i128(amount), xdr.ScVal.scvU64(mux)) }), registry))).toMatchObject({ amount, muxedId: mux });
    }
  });

  it("refuses a negative amount rather than reporting a payment", () => {
    for (const n of [-1n, -(2n ** 100n), -(2n ** 127n)]) {
      expect(unrecognizedReason(parseSacEvent(synthetic({ value: i128(n) }), registry))).toBe("negative_amount");
      expect(unrecognizedReason(parseSacEvent(synthetic({ value: muxMap(i128(n), xdr.ScVal.scvU64(1n)) }), registry))).toBe("negative_amount");
    }
  });
});

describe("mux ids", () => {
  it.each([0n, 1n, 1001n, 2n ** 53n + 1n, 2n ** 63n, 2n ** 64n - 1n])("keeps %s exactly", (mux) => {
    expect(transfer(parseSacEvent(synthetic({ value: muxMap(i128(5n), xdr.ScVal.scvU64(mux)) }), registry)).muxedId).toBe(mux);
  });

  it("tells mux id 0 apart from no mux id", () => {
    expect(transfer(parseSacEvent(synthetic({ value: muxMap(i128(5n), xdr.ScVal.scvU64(0n)) }), registry)).muxedId).toBe(0n);
    expect(transfer(parseSacEvent(synthetic({ value: i128(5n) }), registry)).muxedId).toBeNull();
  });

  it("accepts the map entries in either order", () => {
    const reversed = xdr.ScVal.scvMap([entry("to_muxed_id", xdr.ScVal.scvU64(9n)), entry("amount", i128(4n))]);
    expect(transfer(parseSacEvent(synthetic({ value: reversed }), registry))).toMatchObject({ amount: 4n, muxedId: 9n });
  });

  it.each([
    ["void", xdr.ScVal.scvVoid()],
    ["string", xdr.ScVal.scvString("memo")],
    ["bytes", xdr.ScVal.scvBytes(Buffer.from("00ff", "hex"))],
    ["u32", xdr.ScVal.scvU32(7)],
    ["i64", xdr.ScVal.scvI64(7n)],
    ["i128", i128(7n)],
  ])("does not turn a %s mux id into a number or null", (_name, mux) => {
    expect(unrecognizedReason(parseSacEvent(synthetic({ value: muxMap(i128(5n), mux) }), registry))).toBe("unsupported_muxed_id_type");
  });
});

describe("shapes that are not understood are reported, never guessed", () => {
  const cases: [string, Synthetic, string][] = [
    ["transfer with 3 topics", { topic: [sym("transfer"), addr(GA), addr(CA)] }, "unexpected_topic_count"],
    [
      "transfer with 5 topics",
      { topic: [sym("transfer"), addr(GA), addr(CA), xdr.ScVal.scvString("native"), xdr.ScVal.scvString("x")] },
      "unexpected_topic_count",
    ],
    ["mint with 2 topics", { topic: [sym("mint"), addr(CA)] }, "unexpected_topic_count"],
    ["mint with 4 topics", { topic: [sym("mint"), addr(GA), addr(CA), xdr.ScVal.scvString("native")] }, "unexpected_topic_count"],
    ["sender is not an address", { topic: [sym("transfer"), xdr.ScVal.scvString("x"), addr(CA), xdr.ScVal.scvString("native")] }, "unexpected_topic_type"],
    ["destination is not an address", { topic: [sym("transfer"), addr(GA), xdr.ScVal.scvU32(1), xdr.ScVal.scvString("native")] }, "unexpected_topic_type"],
    ["asset topic is an address", { topic: [sym("transfer"), addr(GA), addr(CA), addr(GB)] }, "unexpected_topic_type"],
    ["asset topic is empty", { topic: [sym("transfer"), addr(GA), addr(CA), xdr.ScVal.scvString("")] }, "unexpected_topic_type"],
    ["value is u32", { value: xdr.ScVal.scvU32(5) }, "unexpected_value_shape"],
    ["value is u128", { value: xdr.ScVal.scvU128(new xdr.Uint128Parts({ hi: 0n, lo: 5n })) }, "unexpected_value_shape"],
    ["value is void", { value: xdr.ScVal.scvVoid() }, "unexpected_value_shape"],
    ["value is a vec", { value: xdr.ScVal.scvVec([i128(1n)]) }, "unexpected_value_shape"],
    ["map without to_muxed_id", { value: xdr.ScVal.scvMap([entry("amount", i128(1n))]) }, "unexpected_map_keys"],
    [
      "map with an extra key",
      { value: xdr.ScVal.scvMap([entry("amount", i128(1n)), entry("to_muxed_id", xdr.ScVal.scvU64(1n)), entry("memo", xdr.ScVal.scvU32(1))]) },
      "unexpected_map_keys",
    ],
    ["map with another key name", { value: xdr.ScVal.scvMap([entry("amount", i128(1n)), entry("mux_id", xdr.ScVal.scvU64(1n))]) }, "unexpected_map_keys"],
    ["map with a duplicate key", { value: xdr.ScVal.scvMap([entry("amount", i128(1n)), entry("amount", i128(2n))]) }, "unexpected_map_keys"],
    [
      "map with a duplicate key next to the real two",
      { value: xdr.ScVal.scvMap([entry("amount", i128(1n)), entry("to_muxed_id", xdr.ScVal.scvU64(1n)), entry("amount", i128(999n))]) },
      "unexpected_map_keys",
    ],
    [
      "map with a repeated mux id key",
      { value: xdr.ScVal.scvMap([entry("to_muxed_id", xdr.ScVal.scvU64(1n)), entry("amount", i128(1n)), entry("to_muxed_id", xdr.ScVal.scvU64(2n))]) },
      "unexpected_map_keys",
    ],
    [
      "map with a non-symbol key",
      { value: xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: xdr.ScVal.scvU32(1), val: i128(1n) }), entry("to_muxed_id", xdr.ScVal.scvU64(1n))]) },
      "unexpected_map_keys",
    ],
    ["map with an empty body", { value: xdr.ScVal.scvMap([]) }, "unexpected_map_keys"],
    ["amount in the map is not i128", { value: muxMap(xdr.ScVal.scvU64(5n), xdr.ScVal.scvU64(1n)) }, "unexpected_value_shape"],
  ];
  it.each(cases)("%s", (_name, over, reason) => {
    expect(unrecognizedReason(parseSacEvent(synthetic(over), registry))).toBe(reason);
  });

  it("refuses sender or destination addresses that are neither an account nor a contract", () => {
    const claimable = new Address(StrKey.encodeClaimableBalance(Buffer.concat([Buffer.alloc(1), Buffer.alloc(32, 4)]))).toScVal();
    expect(unrecognizedReason(parseSacEvent(synthetic({ topic: [sym("transfer"), claimable, addr(CA), xdr.ScVal.scvString("native")] }), registry))).toBe(
      "unsupported_address_type",
    );
    expect(unrecognizedReason(parseSacEvent(synthetic({ topic: [sym("transfer"), addr(GA), claimable, xdr.ScVal.scvString("native")] }), registry))).toBe(
      "unsupported_address_type",
    );
  });

  it("ignores other event names and non-contract events of a registered SAC", () => {
    for (const name of ["approve", "set_authorized", "TRANSFER", "BURN", "Clawback", "transfer_from"]) {
      expect(parseSacEvent(synthetic({ topic: [sym(name), addr(GA)] }), registry)).toEqual({ status: "ignored", reason: "other_event_type" });
    }
    expect(parseSacEvent(synthetic({ topic: [xdr.ScVal.scvString("transfer"), addr(GA), addr(CA), xdr.ScVal.scvString("native")] }), registry)).toEqual({
      status: "ignored",
      reason: "other_event_type",
    });
    for (const type of ["diagnostic", "system", "", "Contract"])
      expect(parseSacEvent(synthetic({ type }), registry)).toEqual({ status: "ignored", reason: "not_a_contract_event" });
  });

  it("matches the registry by exact contract id, as a set or as a predicate", () => {
    const event = synthetic();
    expect(parseSacEvent(event, new Set())).toEqual({ status: "ignored", reason: "unregistered_contract" });
    expect(parseSacEvent(event, new Set([SYNTHETIC_SAC.toLowerCase(), `${SYNTHETIC_SAC} `]))).toEqual({ status: "ignored", reason: "unregistered_contract" });
    expect(parseSacEvent(event, (id) => id === SYNTHETIC_SAC).status).toBe("parsed");
    expect(parseSacEvent(event, () => false).status).toBe("ignored");
  });
});

describe("malformed input never throws", () => {
  const good = synthetic();

  it.each([null, undefined, 0, 1, "event", true, [], [good], () => good, Symbol("e")])("handles a non-event: %s", (input) => {
    expect(unrecognizedReason(parseSacEvent(input, registry))).toBe("malformed_event");
  });

  it("reports each missing or mistyped field", () => {
    const fields: [keyof RpcContractEvent, unknown][] = [
      ["id", undefined],
      ["id", 5],
      ["id", "0027091945033576448-000000000"],
      ["id", "0027091945033576448-0000000000 "],
      ["id", "00270919450335764480000000000"],
      ["ledger", undefined],
      ["ledger", "6307835"],
      ["ledger", -1],
      ["ledger", 1.5],
      ["ledger", 2 ** 60],
      ["ledgerClosedAt", undefined],
      ["ledgerClosedAt", ""],
      ["txHash", undefined],
      ["txHash", "AB".repeat(32)],
      ["txHash", "ab".repeat(31)],
      ["txHash", "zz".repeat(32)],
      ["topic", undefined],
      ["topic", []],
      ["topic", "AAAA"],
      ["topic", {}],
    ];
    for (const [field, bad] of fields) {
      const event = { ...good, [field]: bad };
      expect(unrecognizedReason(parseSacEvent(event, registry)), `${field}=${String(bad)}`).toBe("malformed_event");
    }
    expect(unrecognizedReason(parseSacEvent({ ...good, contractId: undefined }, registry))).toBe("malformed_event");
    expect(unrecognizedReason(parseSacEvent({ ...good, contractId: 5 }, registry))).toBe("malformed_event");
  });

  it("reports undecodable XDR in each position", () => {
    const base = { ...good };
    expect(unrecognizedReason(parseSacEvent({ ...base, topic: ["not base64!!", ...good.topic.slice(1)] }, registry))).toBe("malformed_xdr");
    expect(unrecognizedReason(parseSacEvent({ ...base, topic: [good.topic[0], "////", good.topic[2], good.topic[3]] }, registry))).toBe("malformed_xdr");
    expect(unrecognizedReason(parseSacEvent({ ...base, topic: [good.topic[0], good.topic[1], 5, good.topic[3]] }, registry))).toBe("malformed_xdr");
    expect(unrecognizedReason(parseSacEvent({ ...base, topic: [good.topic[0], good.topic[1], good.topic[2], ""] }, registry))).toBe("malformed_xdr");
    for (const value of ["", "AAAA", "not base64!!", good.value.slice(0, -4), `${good.value}AAAA`, 7, null, undefined]) {
      expect(unrecognizedReason(parseSacEvent({ ...base, value }, registry)), String(value)).toBe("malformed_xdr");
    }
  });

  it("survives 4000 randomly corrupted events and only ever returns a well-formed result", () => {
    const sources = [good, e01Event, ...realEvents.filter((e) => SACS.has(e.event.contractId)).map((e) => e.event)];
    const reasons = new Set<string>();
    for (let i = 0; i < 4000; i++) {
      const source = sources[i % sources.length] as RpcContractEvent;
      const copy: RpcContractEvent = { ...source, topic: [...source.topic] };
      const mutate = (b64text: string): string => {
        const bytes = Buffer.from(b64text, "base64");
        const roll = Math.random();
        if (roll < 0.4 && bytes.length > 0) bytes[Math.floor(Math.random() * bytes.length)] = Math.floor(Math.random() * 256);
        else if (roll < 0.7) return bytes.subarray(0, Math.floor(Math.random() * bytes.length)).toString("base64");
        else if (roll < 0.85) return Buffer.concat([bytes, randomBytes(1 + Math.floor(Math.random() * 8))]).toString("base64");
        else return randomBytes(Math.floor(Math.random() * 64)).toString("base64");
        return bytes.toString("base64");
      };
      if (Math.random() < 0.5) copy.value = mutate(copy.value);
      else copy.topic[Math.floor(Math.random() * copy.topic.length)] = mutate(copy.topic[0] ?? "");
      const r = parseSacEvent(copy, () => true);
      expect(["parsed", "removal", "ignored", "unrecognized"]).toContain(r.status);
      if (r.status === "parsed") {
        expect(r.transfer.amount >= 0n).toBe(true);
        expect(r.transfer.to.length).toBe(56);
        if (r.transfer.muxedId !== null) expect(r.transfer.muxedId >= 0n && r.transfer.muxedId < 2n ** 64n).toBe(true);
      }
      if (r.status === "unrecognized") reasons.add(r.reason);
    }
    // The corruption actually reached the decoder and the shape checks, not just one branch.
    expect(reasons.has("malformed_xdr")).toBe(true);
  });

  it("does not put the raw input in a result", () => {
    const secretLooking = StrKey.encodeEd25519SecretSeed(randomBytes(32));
    const r = parseSacEvent({ ...good, value: secretLooking }, registry);
    expect(JSON.stringify(r)).not.toContain(secretLooking);
  });
});
