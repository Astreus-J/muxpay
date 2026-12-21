import { Address, scValToBigInt, StrKey, xdr } from "@stellar/stellar-sdk";
import type { LedgerEntryReader } from "./contract-instance.js";
import type { CallOptions } from "./rpc-client.js";

/**
 * What a contract holds of a Stellar Asset Contract token, read from the SAC's own storage (`getLedgerEntries`), for
 * reconciliation (P-04, TR-07). A SAC keeps the balance of a contract address as persistent data under the key
 * `Vec[Symbol("Balance"), Address(holder)]`, whose value is `Map { amount: i128, authorized: bool, clawback: bool }`.
 * (A classic `G...` account's balance lives in a trustline instead, which this does not read.)
 *
 * Nothing here trusts the shape: an entry that is not what it should be is a `TokenBalanceError`, never a guess.
 * The layout follows the SAC's source; the tests build entries of that layout, since no real capture of a vault's
 * balance exists yet (the real instance captures are in `fixtures/` and used by `contract-instance`).
 */

export type TokenBalanceErrorReason = "invalid_contract_id" | "unreadable_entry";

export class TokenBalanceError extends Error {
  readonly reason: TokenBalanceErrorReason;

  constructor(reason: TokenBalanceErrorReason, message: string) {
    super(message);
    this.name = "TokenBalanceError";
    this.reason = reason;
  }
}

export interface TokenBalance {
  /** In the token's smallest unit. Exact for any i128; negative is not valid on chain, but the value is not repaired. */
  amount: bigint;
  /** False when the issuer froze the holder: the balance exists but cannot move. */
  authorized: boolean;
  /** True when the issuer can claw this balance back without a transfer the holder signs. */
  clawback: boolean;
}

export interface TokenBalanceLookup {
  /** `null` when the SAC has no entry for the holder: it never held the token, which is a balance of zero. */
  balance: TokenBalance | null;
  /** The ledger the node answered at: the ledger this balance is as of. */
  latestLedger: number;
}

const unreadable = (what: string): TokenBalanceError => new TokenBalanceError("unreadable_entry", `The balance entry ${what}.`);

function requireContract(id: string, what: string): void {
  if (typeof id !== "string" || !StrKey.isValidContract(id)) throw new TokenBalanceError("invalid_contract_id", `${what} must be a valid C... strkey.`);
}

/** The base64 `LedgerKey` of `holder`'s balance in the token `sacContractId`. */
export function tokenBalanceKey(sacContractId: string, holderContractId: string): string {
  requireContract(sacContractId, "The token contract id");
  requireContract(holderContractId, "The holder contract id");
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(sacContractId).toScAddress(),
      key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Balance"), Address.fromString(holderContractId).toScVal()]),
      durability: xdr.ContractDataDurability.persistent,
    }),
  ).toXDR("base64");
}

/** Decodes the `xdr` of a `getLedgerEntries` result for the balance of `holderContractId` in `sacContractId`. */
export function parseTokenBalance(entryXdr: string, sacContractId: string, holderContractId: string): TokenBalance {
  requireContract(sacContractId, "The token contract id");
  requireContract(holderContractId, "The holder contract id");
  let data: xdr.LedgerEntryData;
  try {
    data = xdr.LedgerEntryData.fromXdr(entryXdr, "base64");
  } catch {
    throw unreadable("is not valid XDR");
  }
  if (data.type !== "contractData") throw unreadable("is not contract data");
  const entry = data.contractData;
  if (entry.durability.name !== "persistent") throw unreadable("is not persistent");
  if (entry.contract.type !== "scAddressTypeContract" || Address.fromScAddress(entry.contract).toString() !== sacContractId) {
    throw unreadable("belongs to another contract");
  }
  const [name, holder] = entry.key.type === "scvVec" ? (entry.key.vec ?? []) : [];
  if (name?.type !== "scvSymbol" || name.sym.toString() !== "Balance" || holder === undefined || Address.fromScVal(holder).toString() !== holderContractId) {
    throw unreadable("is not the balance of this holder");
  }
  if (entry.val.type !== "scvMap") throw unreadable("is not a map");
  const fields = entry.val.map ?? [];
  const field = (key: string): xdr.ScVal | undefined => fields.find((item) => item.key.type === "scvSymbol" && item.key.sym.toString() === key)?.val;
  const amount = field("amount");
  const authorized = field("authorized");
  const clawback = field("clawback");
  if (amount?.type !== "scvI128") throw unreadable("has no i128 amount");
  if (authorized?.type !== "scvBool" || clawback?.type !== "scvBool") throw unreadable("has no authorized and clawback flags");
  return { amount: scValToBigInt(amount), authorized: authorized.b, clawback: clawback.b };
}

/** Asks the node for what `holderContractId` holds of the token. Network failures are the RPC client's errors, not ours. */
export async function readTokenBalance(
  rpc: LedgerEntryReader,
  sacContractId: string,
  holderContractId: string,
  options?: CallOptions,
): Promise<TokenBalanceLookup> {
  const key = tokenBalanceKey(sacContractId, holderContractId);
  const { entries, latestLedger } = await rpc.getLedgerEntries([key], options);
  const found = entries.find((item) => item.key === key);
  return { balance: found === undefined ? null : parseTokenBalance(found.xdr, sacContractId, holderContractId), latestLedger };
}
