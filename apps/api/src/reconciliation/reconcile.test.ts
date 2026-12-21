import { describe, expect, it } from "vitest";
import { reconcile, type ReconciliationFacts } from "./reconcile.js";

const facts = (patch: Partial<ReconciliationFacts> = {}): ReconciliationFacts => ({
  onChain: 1_000n,
  subledger: 1_000n,
  indexedLedger: 500,
  chainLedger: 500,
  streamHasGap: false,
  gapAccepted: false,
  clawbackEnabled: false,
  toleranceLedgers: 5,
  ...patch,
});

describe("reconcile", () => {
  it("matches when the books and the chain agree, whatever else is going on", () => {
    expect(reconcile(facts())).toEqual({ status: "matched", difference: 0n, lagLedgers: 0, causes: [] });
    expect(reconcile(facts({ indexedLedger: 100, streamHasGap: true, gapAccepted: true, clawbackEnabled: true }))).toMatchObject({
      status: "matched",
      causes: [],
    });
  });

  it("matches two zeroes: a vault that never held the token", () => {
    expect(reconcile(facts({ onChain: 0n, subledger: 0n })).status).toBe("matched");
  });

  it("says what the difference is: the chain minus the books, signed", () => {
    expect(reconcile(facts({ onChain: 1_500n })).difference).toBe(500n);
    expect(reconcile(facts({ onChain: 400n })).difference).toBe(-600n);
  });

  it("keeps a difference of i128 size exact", () => {
    const max = 2n ** 127n - 1n;
    expect(reconcile(facts({ onChain: max, subledger: 0n })).difference).toBe(max);
    expect(reconcile(facts({ onChain: 0n, subledger: max })).difference).toBe(-max);
  });

  describe("causes", () => {
    it("blames unattributed money when the chain holds more than the books", () => {
      expect(reconcile(facts({ onChain: 1_500n }))).toMatchObject({ status: "mismatch", causes: ["unattributed"] });
    });

    it("blames a clawback when the chain holds less and the balance can be clawed back", () => {
      expect(reconcile(facts({ onChain: 400n, clawbackEnabled: true }))).toMatchObject({ status: "mismatch", causes: ["clawback"] });
    });

    it("blames neither when the chain holds less and nothing says a clawback is possible", () => {
      expect(reconcile(facts({ onChain: 400n, clawbackEnabled: false }))).toMatchObject({ status: "mismatch", causes: [] });
      expect(reconcile(facts({ onChain: 400n, clawbackEnabled: null }))).toMatchObject({ status: "mismatch", causes: [] });
    });

    it("does not blame a clawback for a surplus, even when clawback is possible", () => {
      expect(reconcile(facts({ onChain: 1_500n, clawbackEnabled: true })).causes).toEqual(["unattributed"]);
    });

    it("blames an unindexed ledger when the indexer is behind the chain", () => {
      expect(reconcile(facts({ onChain: 400n, indexedLedger: 400, chainLedger: 500 }))).toMatchObject({
        status: "mismatch",
        lagLedgers: 100,
        causes: ["unindexed_ledger"],
      });
    });

    it("blames an unindexed ledger for a gap, and for ledgers given up, even when the indexer is level with the chain", () => {
      expect(reconcile(facts({ onChain: 400n, streamHasGap: true })).causes).toEqual(["unindexed_ledger"]);
      expect(reconcile(facts({ onChain: 400n, gapAccepted: true })).causes).toEqual(["unindexed_ledger"]);
    });

    it("can list several, in a fixed order", () => {
      expect(reconcile(facts({ onChain: 1_500n, indexedLedger: 100 })).causes).toEqual(["unindexed_ledger", "unattributed"]);
    });
  });

  describe("in-flight ledgers", () => {
    it.each([
      [1, "in_flight"],
      [5, "in_flight"],
      [6, "mismatch"],
    ] as const)("a difference with the indexer %i ledgers behind is %s (tolerance 5)", (lag, status) => {
      expect(reconcile(facts({ onChain: 1_500n, indexedLedger: 500 - lag })).status).toBe(status);
    });

    it("is not in flight when the indexer is level with the chain: a difference then is real", () => {
      expect(reconcile(facts({ onChain: 1_500n })).status).toBe("mismatch");
    });

    it("is never in flight with a gap, however small the lag", () => {
      expect(reconcile(facts({ onChain: 1_500n, indexedLedger: 499, streamHasGap: true })).status).toBe("mismatch");
    });

    it("with a tolerance of 0 nothing is in flight", () => {
      expect(reconcile(facts({ onChain: 1_500n, indexedLedger: 499, toleranceLedgers: 0 })).status).toBe("mismatch");
    });

    it("an indexer ahead of the chain read is not lag", () => {
      expect(reconcile(facts({ onChain: 1_500n, indexedLedger: 505 }))).toMatchObject({ lagLedgers: 0, status: "mismatch", causes: ["unattributed"] });
    });
  });
});
