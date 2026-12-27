import { Address, StrKey, xdr } from "@stellar/stellar-sdk";
import type { CallOptions, GetLedgerEntriesResponse } from "./rpc-client.js";

/**
 * Reads what a contract is from its instance entry on the ledger (`getLedgerEntries`), so a registration can be
 * checked against the chain instead of believing the caller (B-05):
 *  - a Stellar Asset Contract (SAC) says which asset it wraps and its decimals, in its own instance storage;
 *  - a Wasm contract says the hash of its code, which is what the vault allow-list is compared with.
 *
 * Nothing here trusts the shape: an entry that is not what it should be is a `ContractInstanceError`, never a guess.
 * Real captures for the tests are in `fixtures/` (native SAC, USDC SAC).
 */

export type SacAsset = { type: "native" } | { type: "credit"; code: string; issuer: string };

export type ContractInstance =
  /** A Stellar Asset Contract. `decimals` is what the contract reports (7 for every SAC today). */
  | { kind: "stellar_asset"; asset: SacAsset; decimals: number }
  /** A contract running Wasm code; `wasmHash` is 64 lowercase hex characters. */
  | { kind: "wasm"; wasmHash: string }
  /** An executable this code does not know (a protocol addition). Not a SAC and not a Wasm contract. */
  | { kind: "other" };

export type ContractInstanceErrorReason = "invalid_contract_id" | "unreadable_entry";

export class ContractInstanceError extends Error {
  readonly reason: ContractInstanceErrorReason;

  constructor(reason: ContractInstanceErrorReason, message: string) {
    super(message);
    this.name = "ContractInstanceError";
    this.reason = reason;
  }
}

export interface ContractInstanceLookup {
  /** `null` when no live entry exists: the contract was never deployed, or its entry expired. */
  instance: ContractInstance | null;
  /** The ledger the node answered at: a registration records it as the ledger it is followed from. */
  latestLedger: number;
}

/** The only part of the RPC client this module needs, so a test can hand it a fake. */
export interface LedgerEntryReader {
  getLedgerEntries(keys: readonly string[], options?: CallOptions): Promise<GetLedgerEntriesResponse>;
}

const unreadable = (what: string): ContractInstanceError => new ContractInstanceError("unreadable_entry", `The contract instance entry ${what}.`);

/** The base64 `LedgerKey` of a contract's instance entry (persistent contract data under the instance key). */
export function contractInstanceKey(contractId: string): string {
  if (typeof contractId !== "string" || !StrKey.isValidContract(contractId)) {
    throw new ContractInstanceError("invalid_contract_id", "Contract id must be a valid C... strkey.");
  }
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(contractId).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
    }),
  ).toXDR("base64");
}

/** Decodes the `xdr` of a `getLedgerEntries` result for `contractId`. Throws `ContractInstanceError` on anything else. */
export function parseContractInstance(entryXdr: string, contractId: string): ContractInstance {
  const data = decodeEntry(entryXdr);
  if (data.type !== "contractData") throw unreadable("is not contract data");
  const entry = data.contractData;
  if (entry.key.type !== "scvLedgerKeyContractInstance" || entry.durability.name !== "persistent") throw unreadable("is not an instance entry");
  if (entry.contract.type !== "scAddressTypeContract" || Address.fromScAddress(entry.contract).toString() !== contractId) {
    throw unreadable("belongs to another contract");
  }
  if (entry.val.type !== "scvContractInstance") throw unreadable("does not hold an instance");

  const instance = entry.val.instance;
  switch (instance.executable.type) {
    case "contractExecutableWasm":
      return { kind: "wasm", wasmHash: Buffer.from(instance.executable.wasmHash.toXDR("raw")).toString("hex") };
    case "contractExecutableStellarAsset":
      return readStellarAsset(instance.storage ?? []);
    default:
      return { kind: "other" };
  }
}

/** Asks the node for a contract's instance. Network failures are the RPC client's errors, not ours. */
export async function readContractInstance(rpc: LedgerEntryReader, contractId: string, options?: CallOptions): Promise<ContractInstanceLookup> {
  const key = contractInstanceKey(contractId);
  const { entries, latestLedger } = await rpc.getLedgerEntries([key], options);
  const found = entries.find((entry) => entry.key === key);
  return { instance: found === undefined ? null : parseContractInstance(found.xdr, contractId), latestLedger };
}

function decodeEntry(entryXdr: string): xdr.LedgerEntryData {
  try {
    return xdr.LedgerEntryData.fromXdr(entryXdr, "base64");
  } catch {
    throw unreadable("is not valid XDR");
  }
}

const symbolOf = (value: xdr.ScVal): string | undefined => (value.type === "scvSymbol" ? value.sym.toString() : undefined);

function readStellarAsset(storage: readonly xdr.ScMapEntry[]): ContractInstance {
  const assetInfo = storage.find((item) => item.key.type === "scvVec" && symbolOf(item.key.vec?.[0] ?? xdr.ScVal.scvVoid()) === "AssetInfo");
  const metadata = storage.find((item) => item.key.type === "scvSymbol" && item.key.sym.toString() === "METADATA");
  if (assetInfo === undefined) throw unreadable("has no AssetInfo");
  if (metadata === undefined) throw unreadable("has no METADATA");
  return { kind: "stellar_asset", asset: readAssetInfo(assetInfo.val), decimals: readDecimals(metadata.val) };
}

function readDecimals(metadata: xdr.ScVal): number {
  if (metadata.type !== "scvMap") throw unreadable("has METADATA that is not a map");
  const decimal = (metadata.map ?? []).find((item) => symbolOf(item.key) === "decimal")?.val;
  if (decimal?.type !== "scvU32") throw unreadable("has no decimals");
  return decimal.u32;
}

const ALPHANUM4 = /^[A-Za-z0-9]{1,4}$/;
const ALPHANUM12 = /^[A-Za-z0-9]{5,12}$/;

/** `Native`, or `AlphaNum4`/`AlphaNum12` with the asset code and the 32 bytes of the issuer's key. */
function readAssetInfo(info: xdr.ScVal): SacAsset {
  if (info.type !== "scvVec" || info.vec === null || info.vec === undefined) throw unreadable("has AssetInfo that is not a vector");
  const [variant, body] = info.vec;
  const name = variant === undefined ? undefined : symbolOf(variant);
  if (name === "Native" && body === undefined) return { type: "native" };
  const pattern = name === "AlphaNum4" ? ALPHANUM4 : name === "AlphaNum12" ? ALPHANUM12 : undefined;
  if (pattern === undefined || body?.type !== "scvMap") throw unreadable("has an AssetInfo it does not know");

  const field = (wanted: string): xdr.ScVal | undefined => (body.map ?? []).find((item) => symbolOf(item.key) === wanted)?.val;
  const code = field("asset_code");
  const issuer = field("issuer");
  if (code?.type !== "scvString" || issuer?.type !== "scvBytes") throw unreadable("has an AssetInfo without code and issuer");
  // The SAC stores the code padded with NUL bytes to 4 or 12 characters ("MUXUSD" is six characters in twelve bytes).
  const codeText = code.str.toString().replace(/\0+$/, "");
  if (!pattern.test(codeText) || issuer.bytes.value.length !== 32) throw unreadable("has an asset code or issuer that is not valid");
  return { type: "credit", code: codeText, issuer: StrKey.encodeEd25519PublicKey(Buffer.from(issuer.bytes.value)) };
}
