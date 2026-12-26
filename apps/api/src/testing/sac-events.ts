import type { RpcContractEvent } from "@muxpay/stellar";
import { Address, StrKey, xdr } from "@stellar/stellar-sdk";

/** Builders of events shaped like the ones a Stellar Asset Contract emits (VF-05, VF-06), for tests that go through the real parser. */

/** 32 bytes that differ for every seed. */
const bytesOf = (seed: number): Buffer => {
  const bytes = Buffer.alloc(32);
  bytes.writeUInt32BE(seed, 0);
  return bytes;
};
/** A valid contract address (`C...`), distinct per seed. */
export const contractAddress = (seed: number): string => StrKey.encodeContract(bytesOf(seed));
/** A valid account address (`G...`), distinct per seed. */
export const accountAddress = (seed: number): string => StrKey.encodeEd25519PublicKey(bytesOf(seed));

/** `<19-digit TOID>-<10-digit index>` for an event at a ledger. */
export const eventIdAt = (ledger: number, index = 0): string => `${(BigInt(ledger) << 32n).toString().padStart(19, "0")}-${String(index).padStart(10, "0")}`;

const b64 = (value: xdr.ScVal): string => value.toXdr("base64");
const i128 = (n: bigint): xdr.ScVal => xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: n >> 64n, lo: n & (2n ** 64n - 1n) }));
const entry = (key: string, val: xdr.ScVal): xdr.ScMapEntry => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val });

export interface SacEventSpec {
  /** The SAC that emits it. */
  sac: string;
  to: string;
  amount: bigint;
  ledger: number;
  /** Position inside the ledger, to make several events of one ledger distinct. */
  index?: number;
  from?: string;
  /** Present for a muxed transfer. */
  muxId?: bigint;
  kind?: "transfer" | "mint";
  txHash?: string;
  closedAt?: string;
}

/** A `transfer` (or `mint`) event of a SAC, in the RPC's field names, with real XDR that the parser reads. */
export function sacEvent(spec: SacEventSpec): RpcContractEvent {
  const kind = spec.kind ?? "transfer";
  const topics: xdr.ScVal[] = [xdr.ScVal.scvSymbol(kind)];
  if (kind === "transfer") topics.push(new Address(spec.from ?? accountAddress(200)).toScVal());
  topics.push(new Address(spec.to).toScVal(), xdr.ScVal.scvString("MUXUSD:GISSUER"));
  const value =
    spec.muxId === undefined
      ? i128(spec.amount)
      : xdr.ScVal.scvMap([entry("amount", i128(spec.amount)), entry("to_muxed_id", xdr.ScVal.scvU64(xdr.Uint64.fromString(spec.muxId.toString())))]);
  return {
    id: eventIdAt(spec.ledger, spec.index ?? 0),
    type: "contract",
    ledger: spec.ledger,
    ledgerClosedAt: spec.closedAt ?? "2026-12-18T10:00:00Z",
    contractId: spec.sac,
    txHash: spec.txHash ?? "ab".repeat(32),
    topic: topics.map(b64),
    value: b64(value),
  };
}

export interface RemovalEventSpec {
  sac: string;
  /** The address whose balance goes down. */
  from: string;
  amount: bigint;
  ledger: number;
  index?: number;
  kind: "burn" | "clawback";
  txHash?: string;
  closedAt?: string;
}

/** A `burn` or `clawback` event of a SAC: `[name, from, asset]` and an i128, like the real ones (VF-47). */
export function removalEvent(spec: RemovalEventSpec): RpcContractEvent {
  return {
    id: eventIdAt(spec.ledger, spec.index ?? 0),
    type: "contract",
    ledger: spec.ledger,
    ledgerClosedAt: spec.closedAt ?? "2026-12-18T10:00:00Z",
    contractId: spec.sac,
    txHash: spec.txHash ?? "ab".repeat(32),
    topic: [xdr.ScVal.scvSymbol(spec.kind), new Address(spec.from).toScVal(), xdr.ScVal.scvString("MUXUSD:GISSUER")].map(b64),
    value: b64(i128(spec.amount)),
  };
}
