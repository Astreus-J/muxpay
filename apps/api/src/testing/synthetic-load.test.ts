import { parseSacEvent } from "@muxpay/stellar";
import { describe, expect, it } from "vitest";
import { contractAddress } from "./sac-events.js";
import { DEFAULT_MIX, mixCounts, syntheticLedger, syntheticLedgers, unknownMuxId, type LoadKind, type SyntheticLoadSpec } from "./synthetic-load.js";

const sac = contractAddress(900);
const vaults = [
  { contractId: contractAddress(901), muxIds: [1n, 2n, 3n] },
  { contractId: contractAddress(902), muxIds: [1n, 2n] },
];
const spec: SyntheticLoadSpec = { sac, vaults, startLedger: 5_000, ledgers: 3, eventsPerLedger: 200 };

/** What an event is to the matcher: where it goes and with which mux id. */
function kindOf(event: ReturnType<typeof syntheticLedger>[number]): LoadKind {
  const parsed = parseSacEvent(event, new Set([sac]));
  if (parsed.status !== "parsed" || parsed.transfer.kind !== "transfer") throw new Error(`not a transfer: ${parsed.status}`);
  const { to, muxedId } = parsed.transfer;
  const vault = vaults.find((candidate) => candidate.contractId === to);
  if (vault === undefined) return "noise";
  if (muxedId === null) return "plain";
  return vault.muxIds.includes(muxedId) ? "confirmed" : "unknownId";
}

describe("mixCounts", () => {
  it("gives whole events that add up to the total and follow the weights", () => {
    expect(mixCounts(1000, DEFAULT_MIX)).toEqual({ confirmed: 600, unknownId: 50, plain: 50, noise: 300 });
    expect(mixCounts(10, { confirmed: 1, unknownId: 1, plain: 1, noise: 1 })).toEqual({ confirmed: 3, unknownId: 3, plain: 2, noise: 2 });
    // 5.33 and 4.67: the event that is left over goes to the larger remainder, not to the first kind.
    expect(mixCounts(10, { confirmed: 16, unknownId: 0, plain: 0, noise: 14 })).toEqual({ confirmed: 5, unknownId: 0, plain: 0, noise: 5 });
    for (const total of [0, 1, 7, 99, 1234]) {
      const counts = mixCounts(total, DEFAULT_MIX);
      expect(Object.values(counts).reduce((sum, count) => sum + count, 0)).toBe(total);
    }
  });

  it("refuses weights that are negative, not numbers, or all zero", () => {
    const zero = { confirmed: 0, unknownId: 0, plain: 0, noise: 0 };
    expect(() => mixCounts(10, zero)).toThrow(RangeError);
    expect(() => mixCounts(10, { ...zero, noise: -1, plain: 2 })).toThrow(RangeError);
    expect(() => mixCounts(10, { ...zero, noise: Number.NaN })).toThrow(RangeError);
  });
});

describe("syntheticLedger", () => {
  it("makes exactly the events of each kind that the mix asks for, as the parser and the vaults see them", () => {
    const counts: Record<LoadKind, number> = { confirmed: 0, unknownId: 0, plain: 0, noise: 0 };
    for (const event of syntheticLedger(spec, 0)) counts[kindOf(event)] += 1;
    expect(counts).toEqual({ confirmed: 120, unknownId: 10, plain: 10, noise: 60 });
  });

  it("is the same on every call, and different for another seed or another ledger", () => {
    // Without the ids, which differ from one ledger to the next whatever the generator does.
    const content = (events: ReturnType<typeof syntheticLedger>) => events.map((event) => `${event.topic.join(",")}:${event.value}`);
    expect(content(syntheticLedger(spec, 1))).toEqual(content(syntheticLedger(spec, 1)));
    expect(content(syntheticLedger({ ...spec, seed: 2 }, 1))).not.toEqual(content(syntheticLedger(spec, 1)));
    expect(content(syntheticLedger(spec, 2))).not.toEqual(content(syntheticLedger(spec, 1)));
  });

  it("mixes the kinds through the ledger instead of putting them in blocks", () => {
    const kinds = syntheticLedger(spec, 0).map(kindOf);
    const changes = kinds.filter((kind, index) => index > 0 && kind !== kinds[index - 1]).length;
    expect(changes).toBeGreaterThan(40); // four blocks would be 3
  });

  it("numbers the events of a ledger in order, with a ledger and a transaction of their own", () => {
    const events = syntheticLedger(spec, 2);
    expect(events).toHaveLength(200);
    expect(events.every((event) => event.ledger === 5_002 && event.contractId === sac)).toBe(true);
    expect(events.map((event) => event.id)).toEqual([...events.map((event) => event.id)].sort());
    expect(new Set(events.map((event) => event.id)).size).toBe(200);
    expect(new Set(events.map((event) => event.txHash)).size).toBe(200);
    // Nor does a transaction hash repeat in another ledger.
    expect(new Set([...syntheticLedger(spec, 1), ...events].map((event) => event.txHash)).size).toBe(400);
    expect(events.every((event) => /^[0-9a-f]{64}$/.test(event.txHash))).toBe(true);
  });

  it("never gives a mux id that a destination owns to an event meant to be unknown", () => {
    const events = syntheticLedger({ ...spec, mix: { confirmed: 0, unknownId: 1, plain: 0, noise: 0 } }, 0);
    expect(events.map(kindOf)).toEqual(events.map(() => "unknownId"));
  });

  it("refuses a vault with no mux id even when the mix would not use one", () => {
    const plainOnly = { confirmed: 0, unknownId: 0, plain: 1, noise: 0 };
    expect(() => syntheticLedger({ ...spec, mix: plainOnly, vaults: [{ contractId: contractAddress(903), muxIds: [] }] }, 0)).toThrow(RangeError);
  });

  it("refuses a vault with no mux id, and a spec with no vault", () => {
    expect(() => syntheticLedger({ ...spec, vaults: [] }, 0)).toThrow(RangeError);
    expect(() => syntheticLedger({ ...spec, vaults: [{ contractId: contractAddress(903), muxIds: [] }] }, 0)).toThrow(RangeError);
  });
});

describe("syntheticLedgers", () => {
  it("goes through the ledgers in order, with ids that rise from one ledger to the next", () => {
    const all = [...syntheticLedgers(spec)].flat();
    expect(all).toHaveLength(600);
    expect(all.map((event) => event.ledger)).toEqual([...all.map((event) => event.ledger)].sort((a, b) => a - b));
    expect(all.map((event) => event.id)).toEqual([...all.map((event) => event.id)].sort());
    expect(new Set(all.map((event) => event.id)).size).toBe(600);
  });
});

describe("unknownMuxId", () => {
  it("starts above anything a destination can hold", () => {
    expect(unknownMuxId(new Set(), () => 0)).toBe(1_000_000_000n);
    expect(unknownMuxId(new Set(), () => 0.5)).toBe(1_500_000_000n);
  });

  it("steps over an id that a destination owns", () => {
    expect(unknownMuxId(new Set([1_000_000_000n, 1_000_000_001n]), () => 0)).toBe(1_000_000_002n);
  });
});
