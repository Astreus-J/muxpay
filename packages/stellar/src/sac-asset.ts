import { Asset } from "@stellar/stellar-sdk";
import { readContractInstance } from "./contract-instance.js";
import type { ContractInstance, ContractInstanceLookup, LedgerEntryReader, SacAsset } from "./contract-instance.js";
import { NETWORKS } from "./network.js";
import type { StellarNetwork } from "./network.js";
import type { CallOptions } from "./rpc-client.js";

/**
 * What it takes to accept a contract as the Stellar Asset Contract of an asset (S-04, TR-05): the contract id is a pure
 * function of the network and the asset, and the contract's own storage says which asset it wraps. Both are checked, so a
 * contract that is not a SAC, a SAC of another asset, or a SAC read from the wrong network is refused.
 */

export class SacAssetError extends Error {
  readonly reason = "invalid_asset";

  constructor(message: string) {
    super(message);
    this.name = "SacAssetError";
  }
}

const toSdkAsset = (asset: SacAsset): Asset => {
  if (asset.type === "native") return Asset.native();
  try {
    return new Asset(asset.code, asset.issuer);
  } catch {
    throw new SacAssetError("The asset code or issuer is not valid.");
  }
};

/** The contract id (`C...`) of the Stellar Asset Contract of an asset on a network. Throws `SacAssetError` for an invalid asset. */
export function deriveSacContractId(asset: SacAsset, network: StellarNetwork): string {
  return toSdkAsset(asset).contractId(NETWORKS[network].passphrase);
}

export type SacRefusalReason =
  /** No live instance entry: never deployed, or its entry expired. */
  | "not_found"
  /** A contract that runs Wasm (a vault, a token that is not a SAC) or something this code does not know. */
  | "not_sac"
  /** A SAC, but not of the asset the caller claimed. */
  | "asset_mismatch"
  /** A SAC whose id is not the one its asset has on this network: the node or the caller is on another network. */
  | "wrong_network";

export type SacVerdict = { ok: true; asset: SacAsset; decimals: number; latestLedger: number } | { ok: false; reason: SacRefusalReason; latestLedger: number };

const sameAsset = (a: SacAsset, b: SacAsset): boolean =>
  a.type === "native" ? b.type === "native" : b.type === "credit" && a.code === b.code && a.issuer === b.issuer;

/**
 * Decides on what the node said about `contractId`. With `claimed`, the SAC has to wrap exactly that asset. Pure: the
 * lookup is made by `checkSacContract`.
 */
export function judgeSacInstance(lookup: ContractInstanceLookup, contractId: string, network: StellarNetwork, claimed?: SacAsset): SacVerdict {
  const refuse = (reason: SacRefusalReason): SacVerdict => ({ ok: false, reason, latestLedger: lookup.latestLedger });
  const instance: ContractInstance | null = lookup.instance;
  if (instance === null) return refuse("not_found");
  if (instance.kind !== "stellar_asset") return refuse("not_sac");
  if (claimed !== undefined && !sameAsset(claimed, instance.asset)) return refuse("asset_mismatch");
  if (deriveSacContractId(instance.asset, network) !== contractId) return refuse("wrong_network");
  return { ok: true, asset: instance.asset, decimals: instance.decimals, latestLedger: lookup.latestLedger };
}

/** Reads the contract from the ledger and judges it. Failures of the node are the RPC client's errors, not verdicts. */
export async function checkSacContract(
  rpc: LedgerEntryReader,
  contractId: string,
  network: StellarNetwork,
  claimed?: SacAsset,
  options?: CallOptions,
): Promise<SacVerdict> {
  return judgeSacInstance(await readContractInstance(rpc, contractId, options), contractId, network, claimed);
}
