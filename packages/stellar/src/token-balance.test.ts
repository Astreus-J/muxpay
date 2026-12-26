import { Address, StrKey, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import type { LedgerEntryReader } from "./contract-instance.js";
import type { GetLedgerEntriesResponse } from "./rpc-client.js";
import { parseTokenBalance, readTokenBalance, TokenBalanceError, tokenBalanceKey } from "./token-balance.js";

// Everything here is SYNTHETIC: entries of the layout the SAC stores (key Vec[Symbol("Balance"), Address], value
// Map { amount, authorized, clawback }), built with the SDK. No real capture of a vault's balance exists yet.
const SAC = StrKey.encodeContract(Buffer.alloc(32, 7));
const VAULT = StrKey.encodeContract(Buffer.alloc(32, 9));
const OTHER = StrKey.encodeContract(Buffer.alloc(32, 11));

const sym = (name: string): xdr.ScVal => xdr.ScVal.scvSymbol(name);
const field = (name: string, val: xdr.ScVal): xdr.ScMapEntry => new xdr.ScMapEntry({ key: sym(name), val });
const i128 = (value: bigint): xdr.ScVal => {
  const unsigned = BigInt.asUintN(128, value);
  return xdr.ScVal.scvI128(
    new xdr.Int128Parts({
      hi: xdr.Int64.fromString(BigInt.asIntN(64, unsigned >> 64n).toString()),
      lo: xdr.Uint64.fromString((unsigned & (2n ** 64n - 1n)).toString()),
    }),
  );
};

interface EntrySpec {
  sac?: string;
  holder?: string;
  durability?: xdr.ContractDataDurability;
  key?: xdr.ScVal;
  val?: xdr.ScVal;
  amount?: bigint;
  authorized?: boolean;
  clawback?: boolean;
}

function balanceEntry(spec: EntrySpec = {}): string {
  return xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.v0(),
      contract: Address.fromString(spec.sac ?? SAC).toScAddress(),
      key: spec.key ?? xdr.ScVal.scvVec([sym("Balance"), Address.fromString(spec.holder ?? VAULT).toScVal()]),
      durability: spec.durability ?? xdr.ContractDataDurability.persistent,
      val:
        spec.val ??
        xdr.ScVal.scvMap([
          field("amount", i128(spec.amount ?? 1_000n)),
          field("authorized", xdr.ScVal.scvBool(spec.authorized ?? true)),
          field("clawback", xdr.ScVal.scvBool(spec.clawback ?? false)),
        ]),
    }),
  ).toXDR("base64");
}

const fakeNode = (response: GetLedgerEntriesResponse): LedgerEntryReader & { asked: string[][] } => {
  const asked: string[][] = [];
  return {
    asked,
    getLedgerEntries: (keys) => {
      asked.push([...keys]);
      return Promise.resolve(response);
    },
  };
};

const reason = (run: () => unknown): string | undefined => {
  try {
    run();
  } catch (err) {
    return err instanceof TokenBalanceError ? err.reason : "other";
  }
  return undefined;
};

describe("tokenBalanceKey", () => {
  it("is the persistent data of the token contract under Vec[Symbol(Balance), Address(holder)]", () => {
    const key = xdr.LedgerKey.fromXDR(tokenBalanceKey(SAC, VAULT), "base64");
    if (key.type !== "contractData") throw new Error("not contract data");
    const data = key.contractData;
    expect(Address.fromScAddress(data.contract).toString()).toBe(SAC);
    expect(data.durability.name).toBe("persistent");
    const [name, holder] = data.key.type === "scvVec" ? (data.key.vec ?? []) : [];
    expect(name?.type === "scvSymbol" && name.sym.toString()).toBe("Balance");
    expect(Address.fromScVal(holder!).toString()).toBe(VAULT);
  });

  it("differs per holder and per token", () => {
    expect(tokenBalanceKey(SAC, VAULT)).not.toBe(tokenBalanceKey(SAC, OTHER));
    expect(tokenBalanceKey(SAC, VAULT)).not.toBe(tokenBalanceKey(OTHER, VAULT));
  });

  it.each(["", "G".padEnd(56, "A"), "not an id"])("refuses %j as either id", (bad) => {
    expect(reason(() => tokenBalanceKey(bad, VAULT))).toBe("invalid_contract_id");
    expect(reason(() => tokenBalanceKey(SAC, bad))).toBe("invalid_contract_id");
  });
});

describe("parseTokenBalance", () => {
  it("reads the amount and both flags", () => {
    expect(parseTokenBalance(balanceEntry({ amount: 12_345n, authorized: true, clawback: false }), SAC, VAULT)).toEqual({
      amount: 12_345n,
      authorized: true,
      clawback: false,
    });
    expect(parseTokenBalance(balanceEntry({ authorized: false, clawback: true }), SAC, VAULT)).toMatchObject({ authorized: false, clawback: true });
  });

  it.each([0n, 1n, 2n ** 64n, 2n ** 127n - 1n])("keeps the amount %s exactly", (amount) => {
    expect(parseTokenBalance(balanceEntry({ amount }), SAC, VAULT).amount).toBe(amount);
  });

  it("does not repair a negative amount", () => {
    expect(parseTokenBalance(balanceEntry({ amount: -5n }), SAC, VAULT).amount).toBe(-5n);
  });

  it.each([
    ["XDR that is not an entry", () => "AAAA"],
    [
      "an entry that is not contract data",
      () => xdr.LedgerEntryData.ttl(new xdr.TtlEntry({ keyHash: Buffer.alloc(32), liveUntilLedgerSeq: 1 })).toXDR("base64"),
    ],
    ["temporary data", () => balanceEntry({ durability: xdr.ContractDataDurability.temporary })],
    ["another token's entry", () => balanceEntry({ sac: OTHER })],
    ["another holder's entry", () => balanceEntry({ holder: OTHER })],
    ["a key that is not a Balance vector", () => balanceEntry({ key: xdr.ScVal.scvVec([sym("Allowance"), Address.fromString(VAULT).toScVal()]) })],
    ["a key that is a symbol", () => balanceEntry({ key: sym("Balance") })],
    ["a value that is not a map", () => balanceEntry({ val: xdr.ScVal.scvU32(1) })],
    [
      "a map without an amount",
      () => balanceEntry({ val: xdr.ScVal.scvMap([field("authorized", xdr.ScVal.scvBool(true)), field("clawback", xdr.ScVal.scvBool(false))]) }),
    ],
    [
      "an amount that is not i128",
      () =>
        balanceEntry({
          val: xdr.ScVal.scvMap([
            field("amount", xdr.ScVal.scvU32(5)),
            field("authorized", xdr.ScVal.scvBool(true)),
            field("clawback", xdr.ScVal.scvBool(false)),
          ]),
        }),
    ],
    ["a map without the flags", () => balanceEntry({ val: xdr.ScVal.scvMap([field("amount", i128(1n))]) })],
  ])("refuses %s as unreadable", (_name, make) => {
    expect(reason(() => parseTokenBalance(make(), SAC, VAULT))).toBe("unreadable_entry");
  });
});

describe("readTokenBalance", () => {
  it("asks for the one key and returns the balance with the ledger it is as of", async () => {
    const node = fakeNode({
      entries: [{ key: tokenBalanceKey(SAC, VAULT), xdr: balanceEntry({ amount: 777n }), lastModifiedLedgerSeq: 90 }],
      latestLedger: 100,
    });
    expect(await readTokenBalance(node, SAC, VAULT)).toEqual({ balance: { amount: 777n, authorized: true, clawback: false }, latestLedger: 100 });
    expect(node.asked).toEqual([[tokenBalanceKey(SAC, VAULT)]]);
  });

  it("answers null, not zero, when the token has no entry for the holder, and still says which ledger it looked at", async () => {
    expect(await readTokenBalance(fakeNode({ entries: [], latestLedger: 55 }), SAC, VAULT)).toEqual({ balance: null, latestLedger: 55 });
  });

  it("ignores an entry the node returned for another key", async () => {
    const node = fakeNode({ entries: [{ key: tokenBalanceKey(SAC, OTHER), xdr: balanceEntry({ holder: OTHER }), lastModifiedLedgerSeq: 1 }], latestLedger: 9 });
    expect((await readTokenBalance(node, SAC, VAULT)).balance).toBeNull();
  });

  it("refuses an invalid id before asking the node", async () => {
    const node = fakeNode({ entries: [], latestLedger: 1 });
    await expect(readTokenBalance(node, "nope", VAULT)).rejects.toMatchObject({ reason: "invalid_contract_id" });
    expect(node.asked).toEqual([]);
  });
});
