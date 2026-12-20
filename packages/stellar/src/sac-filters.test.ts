import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Keypair, StrKey, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import type { RpcContractEvent } from "./sac-event.js";
import {
  buildSacEventFilters,
  compareEventIds,
  ledgerOfEventId,
  MAX_CONTRACTS_PER_FILTER,
  MAX_FILTERS_PER_CALL,
  MAX_SAC_CONTRACTS_PER_CALL,
  SacFilterError,
} from "./sac-filters.js";

/** Synthetic but valid contract ids: 32 bytes with the index in the first one. */
const contract = (n: number): string => StrKey.encodeContract(Buffer.from([n, ...new Array<number>(31).fill(7)]));
const contracts = (count: number): string[] => Array.from({ length: count }, (_, i) => contract(i + 1));

const symbolOf = (segment: string): string => {
  const value = xdr.ScVal.fromXdr(segment, "base64");
  if (value.type !== "scvSymbol") throw new Error(`not a symbol: ${value.type}`);
  return value.sym.toString();
};

describe("buildSacEventFilters", () => {
  it("makes one filter for up to five contracts, with a pattern for each of transfer, mint, burn and clawback", () => {
    const ids = contracts(5);
    const filters = buildSacEventFilters(ids);

    expect(filters).toHaveLength(1);
    expect(filters[0]?.type).toBe("contract");
    expect([...(filters[0]?.contractIds ?? [])].sort()).toEqual([...ids].sort());
    const patterns = filters[0]?.topics ?? [];
    expect(patterns).toHaveLength(4);
    expect(patterns.map((p) => [symbolOf(p[0] ?? ""), ...p.slice(1)])).toEqual([
      ["transfer", "*", "*", "**"],
      ["mint", "*", "**"],
      ["burn", "*", "**"],
      ["clawback", "*", "**"],
    ]);
  });

  it("splits six contracts into two filters of five and one", () => {
    const filters = buildSacEventFilters(contracts(6));
    expect(filters.map((f) => f.contractIds?.length)).toEqual([5, 1]);
  });

  it("covers exactly 25 contracts with 5 filters, the most one call accepts, and refuses the 26th", () => {
    expect(MAX_SAC_CONTRACTS_PER_CALL).toBe(MAX_CONTRACTS_PER_FILTER * MAX_FILTERS_PER_CALL);
    const filters = buildSacEventFilters(contracts(25));
    expect(filters).toHaveLength(5);
    expect(filters.every((f) => f.contractIds?.length === 5)).toBe(true);
    expect(new Set(filters.flatMap((f) => f.contractIds)).size).toBe(25);

    const failure = captureError(() => buildSacEventFilters(contracts(26)));
    expect(failure).toBeInstanceOf(SacFilterError);
    expect((failure as SacFilterError).reason).toBe("too_many_contracts");
    expect((failure as SacFilterError).message).toContain("26");
  });

  it("returns the same request for the same set in any order and with duplicates", () => {
    const ids = contracts(7);
    const shuffled = [ids[4], ids[0], ids[6], ids[2], ids[1], ids[5], ids[3], ids[0], ids[4]] as string[];
    expect(buildSacEventFilters(shuffled)).toEqual(buildSacEventFilters(ids));
  });

  it("counts distinct contracts, so duplicates never push a registry over the limit", () => {
    const ids = contracts(25);
    expect(buildSacEventFilters([...ids, ...ids])).toHaveLength(5);
  });

  it("returns nothing for an empty registry", () => {
    expect(buildSacEventFilters([])).toEqual([]);
  });

  it("refuses a value that is not a contract address, without echoing it", () => {
    const account = Keypair.random().publicKey();
    for (const bad of [account, "", "not-a-contract", contract(1).slice(0, -1), contract(1).toLowerCase()]) {
      const failure = captureError(() => buildSacEventFilters([contract(2), bad]));
      expect(failure).toBeInstanceOf(SacFilterError);
      expect((failure as SacFilterError).reason).toBe("invalid_contract_id");
      expect((failure as SacFilterError).message).not.toContain(bad === "" ? "\u0000" : bad);
    }
  });

  it("hands out fresh arrays, so a caller that edits a filter cannot change the next request", () => {
    const first = buildSacEventFilters(contracts(2));
    first[0]?.topics?.[0]?.push("tampered");
    first[0]?.topics?.pop();
    const second = buildSacEventFilters(contracts(2));
    expect(second[0]?.topics).toHaveLength(4);
    expect(second[0]?.topics?.[0]).toHaveLength(4);
  });

  it("fits the real events: the filter keeps registered SAC transfers, mints, burns and clawbacks and nothing else", () => {
    const events = realEvents();
    const wanted = ["transfer", "mint", "burn", "clawback"];
    const registered = new Set(events.filter((e) => wanted.includes(symbolOf(e.topic[0] ?? ""))).map((e) => e.contractId));
    const filters = buildSacEventFilters([...registered].slice(0, 5));
    const matched = events.filter((event) => matchesAny(event, filters));
    expect(matched.length).toBeGreaterThan(0);
    for (const event of matched) {
      expect(filters.flatMap((f) => f.contractIds ?? [])).toContain(event.contractId);
      expect(wanted).toContain(symbolOf(event.topic[0] ?? ""));
    }
    // I-09: what takes a balance out of a vault without a transfer is requested too
    expect(matched.some((e) => symbolOf(e.topic[0] ?? "") === "burn")).toBe(true);
    expect(matched.some((e) => symbolOf(e.topic[0] ?? "") === "clawback")).toBe(true);
  });
});

describe("ledgerOfEventId", () => {
  it("reads the ledger of every real event id from the TOID, matching the ledger the node reports", () => {
    const events = realEvents();
    expect(events.length).toBe(50);
    for (const event of events) expect(ledgerOfEventId(event.id)).toBe(event.ledger);
  });

  it("reads the ledger of the cursor of a short page (VF-28)", () => {
    // the cursor measured in VF-49 for the range [6307835, 6307836)
    expect(ledgerOfEventId("0027091949328531455-4294967295")).toBe(6307835);
  });

  it("does not guess when the text is not an event id", () => {
    for (const bad of [
      "",
      "abc",
      "27091945033576448-0",
      "0027091945033576448-000000000",
      "0027091945033576448_0000000000",
      " 0027091945033576448-0000000000",
      "0027091945033576448-0000000000 ",
      "002709194503357644a-0000000000",
      "-0027091945033576448-0000000000",
    ]) {
      expect(ledgerOfEventId(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it("stays exact for the largest id", () => {
    expect(ledgerOfEventId("9999999999999999999-4294967295")).toBe(Number(9999999999999999999n >> 32n));
  });
});

describe("compareEventIds", () => {
  const a = "0027091945033576448-0000000000";
  const b = "0027091945033576448-0000000001";
  const c = "0027091949328531455-4294967295";

  it("orders by TOID, then by index", () => {
    expect(compareEventIds(a, b)).toBe(-1);
    expect(compareEventIds(b, a)).toBe(1);
    expect(compareEventIds(b, c)).toBe(-1);
    expect(compareEventIds(c, a)).toBe(1);
    expect(compareEventIds(a, a)).toBe(0);
  });

  it("agrees with the order of the real events as the node returned them (VF-27)", () => {
    const ids = realEvents()
      .map((e) => e.id)
      .sort();
    for (let i = 1; i < ids.length; i++) expect(compareEventIds(ids[i - 1] as string, ids[i] as string)).not.toBe(1);
  });

  it("refuses to order what is not an event id", () => {
    expect(compareEventIds("abc", a)).toBeNull();
    expect(compareEventIds(a, "")).toBeNull();
  });
});

// --- helpers ---------------------------------------------------------------------------------------------

function captureError(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to throw");
}

function realEvents(): RpcContractEvent[] {
  const raw = JSON.parse(readFileSync(fileURLToPath(new URL("../fixtures/sac-events-testnet.json", import.meta.url)), "utf8")) as {
    cases: Record<string, Record<string, RpcContractEvent[]>>;
  };
  return Object.values(raw.cases).flatMap((byShape) => Object.values(byShape).flat());
}

/** How the node matches (VF-49): contract id in the list, and any topic pattern fits. `*` is one segment, `**` is the rest. */
function matchesAny(event: RpcContractEvent, filters: { contractIds?: string[]; topics?: string[][] }[]): boolean {
  const fits = (pattern: string[]): boolean => {
    for (const [i, segment] of pattern.entries()) {
      if (segment === "**") return true;
      if (i >= event.topic.length || (segment !== "*" && segment !== event.topic[i])) return false;
    }
    return pattern.length === event.topic.length;
  };
  return filters.some((f) => (f.contractIds ?? []).includes(event.contractId) && (f.topics ?? []).some(fits));
}
