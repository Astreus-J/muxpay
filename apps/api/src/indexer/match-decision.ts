import type { NormalizedTransfer } from "@muxpay/stellar";

/**
 * The matching rules of the indexer architecture, as a function of what is already known about the transfer, the
 * vaults and the destinations. No I/O: the matcher reads the facts, this decides, and a table of cases tests it.
 *
 *   1. `to` is not a registered vault, or the vault does not hold the asset  -> ignore (the raw event stays).
 *   2. the transfer carries no mux id                                          -> unattributed.
 *   3. (vault, mux id) is a destination                                        -> confirmed, with its customer.
 *   4. (vault, mux id) is not a destination                                    -> unattributed.
 */

/** A vault the indexer follows: verified, on the indexer's network. */
export interface MatchVault {
  id: string;
  tenantId: string;
  /** SAC contract id (`C...`) to asset id, for the assets the vault holds and has enabled. */
  assets: ReadonlyMap<string, string>;
}

/** A destination row: a mux id of one vault, owned by one customer. */
export interface MatchDestination {
  id: string;
  tenantId: string;
  customerId: string;
}

export type IgnoreReason =
  /** `to` is not a vault we follow: a wallet, another contract, a pending or disabled vault. */
  | "not_a_vault"
  /** The vault does not hold this asset, or holds it disabled. Without that, anyone could fill a tenant's books with tokens it never accepted. */
  | "asset_not_held"
  /** A zero-value transfer moved nothing, so there is no payment to record. */
  | "zero_amount";

export type MatchDecision =
  | { outcome: "ignore"; reason: IgnoreReason }
  | {
      outcome: "payment";
      status: "confirmed" | "unattributed";
      tenantId: string;
      vaultId: string;
      assetId: string;
      /** Set only for a confirmed payment. The customer always belongs to `tenantId`. */
      destinationId: string | null;
      customerId: string | null;
    };

/** Key of a destination in the lookup map: a vault and a u64 mux id. */
export const destinationKey = (vaultId: string, muxId: bigint): string => `${vaultId}:${muxId.toString()}`;

/** Thrown when the data contradicts the schema's own guarantee that a destination belongs to its vault's tenant. */
export class TenantMismatchError extends Error {
  override readonly name = "TenantMismatchError";
}

export function decideMatch(
  transfer: NormalizedTransfer,
  vaults: ReadonlyMap<string, MatchVault>,
  destinations: ReadonlyMap<string, MatchDestination>,
): MatchDecision {
  const vault = vaults.get(transfer.to);
  if (vault === undefined) return { outcome: "ignore", reason: "not_a_vault" };
  const assetId = vault.assets.get(transfer.contractId);
  if (assetId === undefined) return { outcome: "ignore", reason: "asset_not_held" };
  if (transfer.amount <= 0n) return { outcome: "ignore", reason: "zero_amount" };

  const base = { outcome: "payment", tenantId: vault.tenantId, vaultId: vault.id, assetId } as const;
  const unattributed: MatchDecision = { ...base, status: "unattributed", destinationId: null, customerId: null };
  // 0 is a valid mux id and is not the same as "no mux id".
  if (transfer.muxedId === null) return unattributed;

  const destination = destinations.get(destinationKey(vault.id, transfer.muxedId));
  if (destination === undefined) return unattributed;
  // The composite foreign keys make this impossible. If it ever happens the data is corrupt, and attributing money
  // across tenants is worse than stopping: the page fails and the loop retries until someone looks.
  if (destination.tenantId !== vault.tenantId) {
    throw new TenantMismatchError(`destination ${destination.id} belongs to another tenant than vault ${vault.id}`);
  }
  return { ...base, status: "confirmed", destinationId: destination.id, customerId: destination.customerId };
}
