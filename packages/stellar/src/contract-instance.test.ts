import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Address, Asset, Keypair, Networks, StrKey, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { contractInstanceKey, ContractInstanceError, parseContractInstance, readContractInstance, type LedgerEntryReader } from "./contract-instance.js";
import type { GetLedgerEntriesResponse } from "./rpc-client.js";

// Real: the native SAC (rpc-responses-testnet.json) and the USDC SAC (sac-instance-usdc-testnet.json), both captured from
// the public testnet RPC and untouched. Everything built below is synthetic and says so.
const readJson = <T>(name: string): T => JSON.parse(readFileSync(fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url)), "utf8")) as T;

const rpcCapture = readJson<{ nativeSacContractId: string; results: { getLedgerEntries: { body: { result: GetLedgerEntriesResponse } } } }>(
  "rpc-responses-testnet.json",
);
const usdcCapture = readJson<{ contractId: string; asset: { code: string; issuer: string }; response: GetLedgerEntriesResponse }>(
  "sac-instance-usdc-testnet.json",
);

const NATIVE_ID = rpcCapture.nativeSacContractId;
const nativeResponse = rpcCapture.results.getLedgerEntries.body.result;
const nativeEntry = nativeResponse.entries[0]!;
const usdcEntry = usdcCapture.response.entries[0]!;
const muxusdCapture = readJson<{ contractId: string; asset: { code: string; issuer: string }; response: GetLedgerEntriesResponse }>(
  "sac-instance-muxusd-testnet.json",
);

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

/** A SYNTHETIC instance entry, for the shapes no real contract on the testnet has. */
function instanceEntry(contractId: string, executable: xdr.ContractExecutable, storage: xdr.ScMapEntry[] | null): string {
  return xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.v0(),
      contract: Address.fromString(contractId).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
      val: xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({ executable, storage })),
    }),
  ).toXDR("base64");
}

const entry = (key: xdr.ScVal, val: xdr.ScVal): xdr.ScMapEntry => new xdr.ScMapEntry({ key, val });
const sym = (name: string): xdr.ScVal => xdr.ScVal.scvSymbol(name);
const metadata = (decimals: number): xdr.ScMapEntry =>
  entry(
    sym("METADATA"),
    xdr.ScVal.scvMap([
      entry(sym("decimal"), xdr.ScVal.scvU32(decimals)),
      entry(sym("name"), xdr.ScVal.scvString("x")),
      entry(sym("symbol"), xdr.ScVal.scvString("x")),
    ]),
  );
const assetInfo = (variant: string, code: string, issuer: Uint8Array): xdr.ScMapEntry =>
  entry(
    xdr.ScVal.scvVec([sym("AssetInfo")]),
    xdr.ScVal.scvVec([sym(variant), xdr.ScVal.scvMap([entry(sym("asset_code"), xdr.ScVal.scvString(code)), entry(sym("issuer"), xdr.ScVal.scvBytes(issuer))])]),
  );
const sacExecutable = xdr.ContractExecutable.contractExecutableStellarAsset();
const issuerKey = Keypair.random();
const SYNTHETIC_ID = StrKey.encodeContract(Buffer.alloc(32, 7));

describe("contractInstanceKey", () => {
  it("is the key the node knows the native SAC by (real capture)", () => {
    expect(contractInstanceKey(NATIVE_ID)).toBe(nativeEntry.key);
    expect(contractInstanceKey(usdcCapture.contractId)).toBe(usdcEntry.key);
  });

  it("refuses what is not a contract id", () => {
    for (const bad of ["", "nope", issuerKey.publicKey(), NATIVE_ID.slice(1), NATIVE_ID.toLowerCase()]) {
      expect(() => contractInstanceKey(bad), bad).toThrow(ContractInstanceError);
    }
    expect(() => contractInstanceKey(undefined as unknown as string)).toThrow(ContractInstanceError);
  });
});

describe("parseContractInstance, real captures", () => {
  it("reads the native SAC", () => {
    expect(parseContractInstance(nativeEntry.xdr, NATIVE_ID)).toEqual({ kind: "stellar_asset", asset: { type: "native" }, decimals: 7 });
  });

  it("reads the USDC SAC: its code, its issuer and its decimals come from the chain", () => {
    expect(parseContractInstance(usdcEntry.xdr, usdcCapture.contractId)).toEqual({
      kind: "stellar_asset",
      asset: { type: "credit", code: usdcCapture.asset.code, issuer: usdcCapture.asset.issuer },
      decimals: 7,
    });
  });

  it("agrees with the contract id the asset derives (an oracle that does not use the parser)", () => {
    const parsed = parseContractInstance(usdcEntry.xdr, usdcCapture.contractId);
    if (parsed.kind !== "stellar_asset" || parsed.asset.type !== "credit") throw new Error("not a credit SAC");
    expect(new Asset(parsed.asset.code, parsed.asset.issuer).contractId(Networks.TESTNET)).toBe(usdcCapture.contractId);
  });

  it("reads the AlphaNum12 SAC of the demo asset, whose code the chain stores padded with NUL bytes", () => {
    expect(parseContractInstance(muxusdCapture.response.entries[0]!.xdr, muxusdCapture.contractId)).toEqual({
      kind: "stellar_asset",
      asset: { type: "credit", code: "MUXUSD", issuer: muxusdCapture.asset.issuer },
      decimals: 7,
    });
  });

  it("does not take one contract's entry for another's", () => {
    expect(() => parseContractInstance(usdcEntry.xdr, NATIVE_ID)).toThrow(/another contract/);
    expect(() => parseContractInstance(nativeEntry.xdr, usdcCapture.contractId)).toThrow(/another contract/);
  });
});

describe("parseContractInstance, synthetic", () => {
  it("reads the hash of a Wasm contract as 64 lowercase hex characters", () => {
    const hash = Buffer.from("0123456789ABCDEF".repeat(4), "hex");
    const parsed = parseContractInstance(instanceEntry(SYNTHETIC_ID, xdr.ContractExecutable.contractExecutableWasm(hash), []), SYNTHETIC_ID);
    expect(parsed).toEqual({ kind: "wasm", wasmHash: hash.toString("hex") });
    expect(parsed.kind === "wasm" && parsed.wasmHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("reads a Wasm contract that has no storage", () => {
    expect(parseContractInstance(instanceEntry(SYNTHETIC_ID, xdr.ContractExecutable.contractExecutableWasm(Buffer.alloc(32, 1)), null), SYNTHETIC_ID)).toEqual({
      kind: "wasm",
      wasmHash: "01".repeat(32),
    });
  });

  it("reads an AlphaNum12 SAC", () => {
    const xdrText = instanceEntry(SYNTHETIC_ID, sacExecutable, [metadata(7), assetInfo("AlphaNum12", "LONGERCODE", issuerKey.rawPublicKey())]);
    expect(parseContractInstance(xdrText, SYNTHETIC_ID)).toEqual({
      kind: "stellar_asset",
      asset: { type: "credit", code: "LONGERCODE", issuer: issuerKey.publicKey() },
      decimals: 7,
    });
  });

  it("strips the NUL padding the SAC stores after the code: 4 bytes for AlphaNum4, 12 for AlphaNum12", () => {
    const padded = (variant: string, code: string, width: number): string =>
      instanceEntry(SYNTHETIC_ID, sacExecutable, [metadata(7), assetInfo(variant, code.padEnd(width, "\0"), issuerKey.rawPublicKey())]);
    expect(parseContractInstance(padded("AlphaNum4", "ABC", 4), SYNTHETIC_ID)).toMatchObject({ asset: { code: "ABC" } });
    expect(parseContractInstance(padded("AlphaNum4", "A", 4), SYNTHETIC_ID)).toMatchObject({ asset: { code: "A" } });
    expect(parseContractInstance(padded("AlphaNum12", "MUXUSD", 12), SYNTHETIC_ID)).toMatchObject({ asset: { code: "MUXUSD" } });
    expect(parseContractInstance(padded("AlphaNum12", "LONGERCODE12", 12), SYNTHETIC_ID)).toMatchObject({ asset: { code: "LONGERCODE12" } });
  });

  it("refuses a code with a NUL inside it or nothing but padding, and a code that does not fit its variant once unpadded", () => {
    const entryWith = (variant: string, code: string): string =>
      instanceEntry(SYNTHETIC_ID, sacExecutable, [metadata(7), assetInfo(variant, code, issuerKey.rawPublicKey())]);
    expect(() => parseContractInstance(entryWith("AlphaNum4", "A\0C\0"), SYNTHETIC_ID)).toThrow(/code or issuer that is not valid/);
    expect(() => parseContractInstance(entryWith("AlphaNum4", "\0\0\0\0"), SYNTHETIC_ID)).toThrow(/code or issuer that is not valid/);
    expect(() => parseContractInstance(entryWith("AlphaNum12", "ABC\0\0\0\0\0\0\0\0\0"), SYNTHETIC_ID)).toThrow(/code or issuer that is not valid/);
    expect(() => parseContractInstance(entryWith("AlphaNum4", "ABCDE\0\0\0"), SYNTHETIC_ID)).toThrow(/code or issuer that is not valid/);
  });

  it("reports the decimals the contract says, whatever they are", () => {
    const xdrText = instanceEntry(SYNTHETIC_ID, sacExecutable, [metadata(2), assetInfo("AlphaNum4", "ABC", issuerKey.rawPublicKey())]);
    expect(parseContractInstance(xdrText, SYNTHETIC_ID)).toMatchObject({ decimals: 2 });
  });

  it("names an executable it does not know, instead of calling it a SAC or a Wasm contract", () => {
    const external = xdr.ContractExecutable.contractExecutableExternalRef(
      new xdr.ContractExecutableExternalRef({ executableOwner: Address.fromString(SYNTHETIC_ID).toScAddress(), tag: "x" }),
    );
    expect(parseContractInstance(instanceEntry(SYNTHETIC_ID, external, []), SYNTHETIC_ID)).toEqual({ kind: "other" });
  });

  const broken: [string, xdr.ScMapEntry[] | null][] = [
    ["no storage", null],
    ["no AssetInfo", [metadata(7)]],
    ["no METADATA", [assetInfo("AlphaNum4", "ABC", issuerKey.rawPublicKey())]],
    ["METADATA without decimals", [entry(sym("METADATA"), xdr.ScVal.scvMap([])), assetInfo("AlphaNum4", "ABC", issuerKey.rawPublicKey())]],
    ["METADATA that is not a map", [entry(sym("METADATA"), xdr.ScVal.scvU32(7)), assetInfo("AlphaNum4", "ABC", issuerKey.rawPublicKey())]],
    ["an unknown AssetInfo variant", [metadata(7), assetInfo("AlphaNum5", "ABC", issuerKey.rawPublicKey())]],
    ["Native with a body", [metadata(7), entry(xdr.ScVal.scvVec([sym("AssetInfo")]), xdr.ScVal.scvVec([sym("Native"), xdr.ScVal.scvVoid()]))]],
    ["AlphaNum4 with a 5-letter code", [metadata(7), assetInfo("AlphaNum4", "ABCDE", issuerKey.rawPublicKey())]],
    ["AlphaNum12 with a 4-letter code", [metadata(7), assetInfo("AlphaNum12", "ABCD", issuerKey.rawPublicKey())]],
    ["an empty code", [metadata(7), assetInfo("AlphaNum4", "", issuerKey.rawPublicKey())]],
    ["a code with a symbol in it", [metadata(7), assetInfo("AlphaNum4", "A-B", issuerKey.rawPublicKey())]],
    ["an issuer of 31 bytes", [metadata(7), assetInfo("AlphaNum4", "ABC", Buffer.alloc(31))]],
    ["AssetInfo that is not a vector", [metadata(7), entry(xdr.ScVal.scvVec([sym("AssetInfo")]), xdr.ScVal.scvU32(1))]],
  ];

  it.each(broken)("refuses a SAC with %s", (_name, storage) => {
    expect(() => parseContractInstance(instanceEntry(SYNTHETIC_ID, sacExecutable, storage), SYNTHETIC_ID)).toThrow(ContractInstanceError);
  });

  it("refuses an entry that is not valid XDR, or not contract data, or not an instance", () => {
    expect(() => parseContractInstance("not xdr", SYNTHETIC_ID)).toThrow(/not valid XDR/);
    expect(() => parseContractInstance("", SYNTHETIC_ID)).toThrow(ContractInstanceError);
    const ttl = xdr.LedgerEntryData.ttl(new xdr.TtlEntry({ keyHash: Buffer.alloc(32), liveUntilLedgerSeq: 1 })).toXDR("base64");
    expect(() => parseContractInstance(ttl, SYNTHETIC_ID)).toThrow(/not contract data/);

    const notInstance = xdr.LedgerEntryData.contractData(
      new xdr.ContractDataEntry({
        ext: xdr.ExtensionPoint.v0(),
        contract: Address.fromString(SYNTHETIC_ID).toScAddress(),
        key: xdr.ScVal.scvSymbol("Counter"),
        durability: xdr.ContractDataDurability.persistent,
        val: xdr.ScVal.scvU32(1),
      }),
    ).toXDR("base64");
    expect(() => parseContractInstance(notInstance, SYNTHETIC_ID)).toThrow(/not an instance entry/);
  });

  it("never lets a bad entry through as an asset", () => {
    for (const [, storage] of broken) {
      let result: unknown;
      try {
        result = parseContractInstance(instanceEntry(SYNTHETIC_ID, sacExecutable, storage), SYNTHETIC_ID);
      } catch {
        result = undefined;
      }
      expect(result).toBeUndefined();
    }
  });
});

describe("readContractInstance", () => {
  it("asks for the instance key and answers what the node said, with the ledger it answered at", async () => {
    const node = fakeNode(nativeResponse);
    const lookup = await readContractInstance(node, NATIVE_ID);
    expect(node.asked).toEqual([[nativeEntry.key]]);
    expect(lookup).toEqual({ instance: { kind: "stellar_asset", asset: { type: "native" }, decimals: 7 }, latestLedger: nativeResponse.latestLedger });
  });

  it("answers null for a contract with no live entry, which is what the node does for a contract that does not exist", async () => {
    expect(await readContractInstance(fakeNode({ entries: [], latestLedger: 99 }), SYNTHETIC_ID)).toEqual({ instance: null, latestLedger: 99 });
  });

  it("ignores an entry the node sent for another key", async () => {
    const lookup = await readContractInstance(fakeNode(usdcCapture.response), NATIVE_ID);
    expect(lookup.instance).toBeNull();
  });

  it("does not call the node for an id that is not a contract", async () => {
    const node = fakeNode(nativeResponse);
    await expect(readContractInstance(node, "GNOPE")).rejects.toBeInstanceOf(ContractInstanceError);
    expect(node.asked).toEqual([]);
  });

  it("lets the RPC client's own errors through", async () => {
    const failing: LedgerEntryReader = { getLedgerEntries: () => Promise.reject(new Error("node down")) };
    await expect(readContractInstance(failing, NATIVE_ID)).rejects.toThrow("node down");
  });
});
