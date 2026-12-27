import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import type { ContractInstance, ContractInstanceLookup, LedgerEntryReader, SacAsset } from "./contract-instance.js";
import { checkSacContract, deriveSacContractId, judgeSacInstance, SacAssetError } from "./sac-asset.js";
import type { GetLedgerEntriesResponse } from "./rpc-client.js";

// Real captures from the public testnet RPC, untouched: each has the contract id the network gave the asset and the answer of getLedgerEntries.
const readJson = <T>(name: string): T => JSON.parse(readFileSync(fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url)), "utf8")) as T;
interface Capture {
  contractId: string;
  asset: { code: string; issuer: string };
  response: GetLedgerEntriesResponse;
}
const muxusd = readJson<Capture>("sac-instance-muxusd-testnet.json");
const usdc = readJson<Capture>("sac-instance-usdc-testnet.json");
const native = readJson<{ nativeSacContractId: string; results: { getLedgerEntries: { body: { result: GetLedgerEntriesResponse } } } }>(
  "rpc-responses-testnet.json",
);
const vault = readJson<{ contractId: string; response: GetLedgerEntriesResponse }>("vault-instance-testnet.json");

const credit = (c: Capture): SacAsset => ({ type: "credit", ...c.asset });
const reader = (response: GetLedgerEntriesResponse): LedgerEntryReader => ({ getLedgerEntries: () => Promise.resolve(response) });
const NOTHING: GetLedgerEntriesResponse = { entries: [], latestLedger: 77 };
const lookup = (instance: ContractInstance | null): ContractInstanceLookup => ({ instance, latestLedger: 77 });
const MAINNET_NATIVE = "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA";

describe("deriveSacContractId", () => {
  it("gives the id the testnet gave to the demo asset and to USDC (real captures)", () => {
    expect(deriveSacContractId(credit(muxusd), "testnet")).toBe(muxusd.contractId);
    expect(deriveSacContractId(credit(usdc), "testnet")).toBe(usdc.contractId);
  });

  it("gives the id of the native asset on each network, the same ones the networks publish", () => {
    expect(deriveSacContractId({ type: "native" }, "testnet")).toBe(native.nativeSacContractId);
    expect(deriveSacContractId({ type: "native" }, "mainnet")).toBe(MAINNET_NATIVE);
  });

  it("gives another id on each network for the same asset", () => {
    const asset = credit(muxusd);
    expect(deriveSacContractId(asset, "mainnet")).not.toBe(deriveSacContractId(asset, "testnet"));
    expect(StrKey.isValidContract(deriveSacContractId(asset, "mainnet"))).toBe(true);
  });

  it("depends on the code and on the issuer", () => {
    const issuer = Keypair.random().publicKey();
    const base = deriveSacContractId({ type: "credit", code: "ABC", issuer }, "testnet");
    expect(deriveSacContractId({ type: "credit", code: "ABD", issuer }, "testnet")).not.toBe(base);
    expect(deriveSacContractId({ type: "credit", code: "ABC", issuer: Keypair.random().publicKey() }, "testnet")).not.toBe(base);
  });

  it("refuses a code or an issuer that is not valid, with SacAssetError", () => {
    const issuer = Keypair.random().publicKey();
    for (const asset of [
      { type: "credit", code: "", issuer },
      { type: "credit", code: "TOOLONGCODE123", issuer },
      { type: "credit", code: "A B", issuer },
      { type: "credit", code: "ABC", issuer: "GNOTAKEY" },
      { type: "credit", code: "ABC", issuer: StrKey.encodeContract(Buffer.alloc(32, 1)) },
    ] as SacAsset[]) {
      expect(() => deriveSacContractId(asset, "testnet")).toThrow(SacAssetError);
    }
  });
});

describe("checkSacContract against what the testnet answered", () => {
  it("accepts the demo asset's SAC, and says what it wraps and the ledger it read", async () => {
    const verdict = await checkSacContract(reader(muxusd.response), muxusd.contractId, "testnet");
    expect(verdict).toEqual({ ok: true, asset: credit(muxusd), decimals: 7, latestLedger: muxusd.response.latestLedger });
  });

  it("accepts it when the claimed asset is exactly the one it wraps", async () => {
    expect((await checkSacContract(reader(usdc.response), usdc.contractId, "testnet", credit(usdc))).ok).toBe(true);
  });

  it("accepts the native SAC with the native asset claimed", async () => {
    const response = native.results.getLedgerEntries.body.result;
    expect((await checkSacContract(reader(response), native.nativeSacContractId, "testnet", { type: "native" })).ok).toBe(true);
  });

  it("refuses a SAC of another asset than the one claimed", async () => {
    const verdict = await checkSacContract(reader(usdc.response), usdc.contractId, "testnet", credit(muxusd));
    expect(verdict).toMatchObject({ ok: false, reason: "asset_mismatch" });
  });

  it("refuses the same code from another issuer, and a credit asset when native is claimed", async () => {
    const other: SacAsset = { type: "credit", code: usdc.asset.code, issuer: Keypair.random().publicKey() };
    expect(await checkSacContract(reader(usdc.response), usdc.contractId, "testnet", other)).toMatchObject({ reason: "asset_mismatch" });
    expect(await checkSacContract(reader(usdc.response), usdc.contractId, "testnet", { type: "native" })).toMatchObject({ reason: "asset_mismatch" });
    const response = native.results.getLedgerEntries.body.result;
    expect(await checkSacContract(reader(response), native.nativeSacContractId, "testnet", credit(usdc))).toMatchObject({ reason: "asset_mismatch" });
  });

  it("refuses another code from the same issuer", async () => {
    const other: SacAsset = { type: "credit", code: "USDX", issuer: usdc.asset.issuer };
    expect(await checkSacContract(reader(usdc.response), usdc.contractId, "testnet", other)).toMatchObject({ reason: "asset_mismatch" });
  });

  it("passes the call options (the abort signal) on to the node", async () => {
    const seen: unknown[] = [];
    const spy: LedgerEntryReader = {
      getLedgerEntries: (_keys, options) => {
        seen.push(options);
        return Promise.resolve(muxusd.response);
      },
    };
    const signal = new AbortController().signal;
    await checkSacContract(spy, muxusd.contractId, "testnet", undefined, { signal });
    expect(seen).toEqual([{ signal }]);
  });

  it("refuses a contract that runs Wasm: the vault is not an asset", async () => {
    expect(await checkSacContract(reader(vault.response), vault.contractId, "testnet")).toMatchObject({ ok: false, reason: "not_sac" });
  });

  it("refuses a contract nobody deployed, or whose entry expired", async () => {
    expect(await checkSacContract(reader(NOTHING), muxusd.contractId, "testnet")).toEqual({ ok: false, reason: "not_found", latestLedger: 77 });
  });

  it("refuses a testnet SAC when the deployment follows mainnet: the id is not the one the asset has there", async () => {
    expect(await checkSacContract(reader(muxusd.response), muxusd.contractId, "mainnet")).toMatchObject({ ok: false, reason: "wrong_network" });
    const response = native.results.getLedgerEntries.body.result;
    expect(await checkSacContract(reader(response), native.nativeSacContractId, "mainnet")).toMatchObject({ reason: "wrong_network" });
  });

  it("asks the node once, for the contract's instance key", async () => {
    const asked: string[][] = [];
    const spy: LedgerEntryReader = {
      getLedgerEntries: (keys) => {
        asked.push([...keys]);
        return Promise.resolve(muxusd.response);
      },
    };
    await checkSacContract(spy, muxusd.contractId, "testnet");
    expect(asked).toHaveLength(1);
    expect(asked[0]).toHaveLength(1);
  });

  it("lets the node's and the id's errors through instead of turning them into verdicts", async () => {
    const down: LedgerEntryReader = { getLedgerEntries: () => Promise.reject(new Error("node down")) };
    await expect(checkSacContract(down, muxusd.contractId, "testnet")).rejects.toThrow("node down");
    await expect(checkSacContract(reader(NOTHING), "not-a-contract", "testnet")).rejects.toThrow(/valid C/);
  });
});

describe("judgeSacInstance", () => {
  const asset = credit(muxusd);
  const instance: ContractInstance = { kind: "stellar_asset", asset, decimals: 7 };

  it("keeps the decimals the contract reports", () => {
    expect(judgeSacInstance(lookup({ kind: "stellar_asset", asset, decimals: 6 }), muxusd.contractId, "testnet")).toMatchObject({ ok: true, decimals: 6 });
  });

  it("treats an executable it does not know as not a SAC", () => {
    expect(judgeSacInstance(lookup({ kind: "other" }), muxusd.contractId, "testnet")).toMatchObject({ reason: "not_sac" });
  });

  it("checks the claimed asset before the network, so a wrong claim is named as such", () => {
    expect(judgeSacInstance(lookup(instance), "C".padEnd(56, "A"), "testnet", { type: "native" })).toMatchObject({ reason: "asset_mismatch" });
  });

  it("refuses a SAC reported at an id that is not its asset's id", () => {
    const stranger = StrKey.encodeContract(Buffer.alloc(32, 9));
    expect(judgeSacInstance(lookup(instance), stranger, "testnet")).toMatchObject({ ok: false, reason: "wrong_network" });
  });
});
