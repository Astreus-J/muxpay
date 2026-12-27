import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { MuxedAccount, StrKey } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { parseSacEvent, type RpcContractEvent } from "./sac-event.js";

/**
 * Experiment E-06 (P-08): what a CLASSIC operation, a payment to an `M...` address or with a memo, looks like as an
 * event (CAP-67). The fixture is raw `getEvents` entries from the public testnet, each with the facts of the transaction
 * that made it, captured read-only by `scripts/spikes/p08-capture-classic-deposits.mjs`. These tests check two things:
 * that the events say what CAP-67 says about their transactions, and what the parser does with each class today.
 */

interface Operation {
  type: string;
  destination: string | null;
  destinationIsMuxed: boolean;
}
interface Sample {
  event: RpcContractEvent;
  destination: string;
  toMuxedId: string | null;
  operationIndex: number | null;
  transaction: { memoType: string; memoValue: string | null; memoHex: string | null; operations: Operation[] };
}
interface Fixture {
  network: string;
  missing: string[];
  samples: Record<string, Sample[]>;
}
const fixture = JSON.parse(readFileSync(fileURLToPath(new URL("../fixtures/classic-deposit-events-testnet.json", import.meta.url)), "utf8")) as Fixture;

const sample = (klass: string): Sample => {
  const found = fixture.samples[klass]?.[0];
  if (found === undefined) throw new Error(`The fixture has no sample of "${klass}".`);
  return found;
};
const parse = (s: Sample) => parseSacEvent(s.event, new Set([s.event.contractId]));
const operationOf = (s: Sample): Operation => {
  const operation = s.transaction.operations[s.operationIndex ?? 0];
  if (operation === undefined) throw new Error("The sample names an operation the transaction does not have.");
  return operation;
};

describe("the fixture of classic deposits", () => {
  it("is from testnet, and says which class it could not capture", () => {
    expect(fixture.network).toBe("testnet");
    expect(fixture.missing).toEqual(["bytes | memo return | destination G | payment"]);
  });

  it("holds one real event of every class that the experiment looked for, each for a classic account", () => {
    expect(Object.keys(fixture.samples).sort()).toEqual([
      "bytes | memo hash | destination G | createAccount",
      "bytes | memo hash | destination G | payment",
      "none | memo none | destination G | payment",
      "string | memo text | destination G | payment",
      "u64 | memo id | destination G | payment",
      "u64 | memo id | destination M | payment",
      "u64 | memo none | destination G | invokeHostFunction",
      "u64 | memo none | destination M | payment",
      "u64 | memo text | destination M | payment",
    ]);
    for (const list of Object.values(fixture.samples)) for (const s of list) expect(StrKey.isValidEd25519PublicKey(s.destination)).toBe(true);
  });
});

describe("CAP-67: where `to_muxed_id` comes from, in the transactions of the captured events", () => {
  it("is the id of an `M...` destination, with the account behind it as `to`", () => {
    const s = sample("u64 | memo none | destination M | payment");
    const muxed = MuxedAccount.fromAddress(operationOf(s).destination ?? "", "0");
    expect(s.toMuxedId).toBe(muxed.id());
    expect(s.destination).toBe(muxed.baseAccount().accountId());
  });

  it("is the memo of the transaction when the destination is a plain `G...`: an id memo as u64", () => {
    const s = sample("u64 | memo id | destination G | payment");
    expect(operationOf(s).destinationIsMuxed).toBe(false);
    expect(s.transaction.memoType).toBe("id");
    expect(s.toMuxedId).toBe(s.transaction.memoValue);
    expect(s.destination).toBe(operationOf(s).destination);
  });

  it("is the memo text as a string, and the memo hash as bytes", () => {
    const text = sample("string | memo text | destination G | payment");
    expect(text.toMuxedId).toBe(text.transaction.memoValue);
    for (const klass of ["bytes | memo hash | destination G | payment", "bytes | memo hash | destination G | createAccount"]) {
      const hash = sample(klass);
      expect(hash.transaction.memoType).toBe("hash");
      expect(hash.toMuxedId).toBe(hash.transaction.memoHex);
    }
  });

  it("is the id of the `M...` and not the memo when both are set", () => {
    const s = sample("u64 | memo text | destination M | payment");
    expect(s.transaction.memoType).toBe("text");
    const muxedId = MuxedAccount.fromAddress(operationOf(s).destination ?? "", "0").id();
    expect(s.toMuxedId).toBe(muxedId);
    expect(s.toMuxedId).not.toBe(s.transaction.memoValue);
  });

  it("has an id that equals the `M...` id for a memo id too, which is why that sample cannot tell the two apart", () => {
    const s = sample("u64 | memo id | destination M | payment");
    expect(MuxedAccount.fromAddress(operationOf(s).destination ?? "", "0").id()).toBe(s.transaction.memoValue);
    expect(s.toMuxedId).toBe(s.transaction.memoValue);
  });

  it("is also there when a contract call paid an `M...`, with no memo and no classic payment operation", () => {
    const s = sample("u64 | memo none | destination G | invokeHostFunction");
    expect(operationOf(s).type).toBe("invokeHostFunction");
    expect(s.transaction.memoType).toBe("none");
    expect(s.toMuxedId).toMatch(/^\d+$/);
  });

  it("is absent for a plain classic payment with no memo: the value is the amount alone", () => {
    const s = sample("none | memo none | destination G | payment");
    expect(s.toMuxedId).toBeNull();
    expect(s.transaction.memoType).toBe("none");
  });
});

describe("what the parser does with each class today", () => {
  it.each([
    ["u64 | memo none | destination M | payment"],
    ["u64 | memo id | destination G | payment"],
    ["u64 | memo text | destination M | payment"],
    ["u64 | memo none | destination G | invokeHostFunction"],
  ])("reads %s as a transfer to the classic account with that id", (klass) => {
    const s = sample(klass);
    const result = parse(s);
    expect(result.status).toBe("parsed");
    if (result.status === "parsed") {
      expect(result.transfer.to).toBe(s.destination);
      expect(result.transfer.muxedId).toBe(BigInt(s.toMuxedId ?? "x"));
    }
  });

  it("reads a plain classic payment as a transfer with no id", () => {
    const result = parse(sample("none | memo none | destination G | payment"));
    expect(result.status).toBe("parsed");
    if (result.status === "parsed") expect(result.transfer.muxedId).toBeNull();
  });

  it.each([
    ["string | memo text | destination G | payment"],
    ["bytes | memo hash | destination G | payment"],
    ["bytes | memo hash | destination G | createAccount"],
  ])("refuses %s as unrecognized, because MuxPay's ids are u64", (klass) => {
    const result = parse(sample(klass));
    expect(result).toMatchObject({ status: "unrecognized", reason: "unsupported_muxed_id_type" });
  });

  it("never gives a classic account as `to` the shape of a vault: the destination is a G address, which no vault is", () => {
    for (const list of Object.values(fixture.samples)) for (const s of list) expect(s.destination.startsWith("G")).toBe(true);
  });
});
