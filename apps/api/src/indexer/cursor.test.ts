import { ledgerOfEventId } from "@muxpay/stellar";
import { describe, expect, it } from "vitest";
import { endOfLedgerCursor, firstLedgerToRead } from "./cursor.js";

describe("endOfLedgerCursor", () => {
  it("builds the id the node itself returned for the end of ledger 6307835 (VF-49)", () => {
    expect(endOfLedgerCursor(6_307_835)).toBe("0027091949328531455-4294967295");
  });

  it("names the ledger it ends, and a request from it starts in the next", () => {
    for (const ledger of [0, 1, 2, 6_307_835, 2 ** 31 - 1]) {
      const cursor = endOfLedgerCursor(ledger);
      expect(cursor).toMatch(/^\d{19}-\d{10}$/);
      expect(ledgerOfEventId(cursor)).toBe(ledger);
      expect(firstLedgerToRead(cursor)).toBe(ledger + 1);
    }
  });

  it("sorts after every event of its ledger and before the first of the next", () => {
    const lastEventOfLedger = `${((6_307_835n << 32n) | 0xffff_ffffn).toString().padStart(19, "0")}-4294967294`;
    const firstEventOfNext = `${(6_307_836n << 32n).toString().padStart(19, "0")}-0000000000`;
    expect(endOfLedgerCursor(6_307_835) > lastEventOfLedger).toBe(true);
    expect(endOfLedgerCursor(6_307_835) < firstEventOfNext).toBe(true);
  });

  it.each([-1, 1.5, Number.NaN, 2 ** 31, Number.POSITIVE_INFINITY])("refuses %s", (ledger) => {
    expect(() => endOfLedgerCursor(ledger)).toThrow(RangeError);
  });
});

describe("firstLedgerToRead", () => {
  it("continues in the same ledger after an event id: its earlier events are read again and are harmless", () => {
    expect(firstLedgerToRead("0027091945033564160-0000000003")).toBe(6_307_835); // 6307835 << 32, event 3 of that ledger
    expect(firstLedgerToRead("0027091949328531456-0000000000")).toBe(6_307_836); // 6307836 << 32
  });

  it("continues in the next ledger after the end of one", () => {
    expect(firstLedgerToRead("0027091949328531455-4294967295")).toBe(6_307_836);
  });

  it("is null for text that is not a cursor", () => {
    expect(firstLedgerToRead("")).toBeNull();
    expect(firstLedgerToRead("not-a-cursor")).toBeNull();
    expect(firstLedgerToRead("27091949328531455-4294967295")).toBeNull();
  });
});
