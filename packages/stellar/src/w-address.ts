import { StrKey } from "@stellar/stellar-sdk";

/**
 * Muxed contract addresses (CAP-84, SEP-23): the strkey `W...` for a contract id plus a 64-bit mux id.
 * Creating one is an offline, pure computation (ADR-0008). Nothing here calls the network.
 *
 * Mux ids are `bigint` everywhere: a JavaScript `number` loses precision above 2^53, and ids go up to 2^64 - 1.
 */

/** Largest mux id: an unsigned 64-bit integer. */
export const MAX_MUX_ID = 2n ** 64n - 1n;

const CONTRACT_ID_BYTES = 32;
const MUX_ID_BYTES = 8;

export interface DecodedWAddress {
  /** The underlying contract as a `C...` strkey. */
  contractId: string;
  /** The mux id, 0 to 2^64 - 1. */
  id: bigint;
}

export type WAddressErrorReason = "invalid_contract_id" | "invalid_mux_id" | "invalid_w_address";

/** Thrown for any input that is not a valid contract id, mux id or `W...` address. Never carries the input. */
export class InvalidWAddressError extends Error {
  readonly reason: WAddressErrorReason;

  constructor(reason: WAddressErrorReason, message: string) {
    super(message);
    this.name = "InvalidWAddressError";
    this.reason = reason;
  }
}

/** Builds the `W...` address for `contractId` (a `C...` strkey) and `id`. */
export function encodeWAddress(contractId: string, id: bigint): string {
  if (typeof contractId !== "string" || !StrKey.isValidContract(contractId)) {
    throw new InvalidWAddressError("invalid_contract_id", "Contract id must be a valid C... strkey.");
  }
  if (typeof id !== "bigint" || id < 0n || id > MAX_MUX_ID) {
    throw new InvalidWAddressError("invalid_mux_id", "Mux id must be a bigint from 0 to 2^64 - 1.");
  }
  const payload = new Uint8Array(CONTRACT_ID_BYTES + MUX_ID_BYTES);
  payload.set(StrKey.decodeContract(contractId), 0);
  new DataView(payload.buffer).setBigUint64(CONTRACT_ID_BYTES, id, false); // big-endian, as SEP-23 requires
  return StrKey.encodeMuxedContract(payload);
}

/** Splits a `W...` address into its contract id and mux id. Throws `InvalidWAddressError` if it is not valid. */
export function decodeWAddress(w: string): DecodedWAddress {
  if (typeof w !== "string" || !StrKey.isValidMuxedContract(w)) {
    throw new InvalidWAddressError("invalid_w_address", "Not a valid W... muxed contract address.");
  }
  const payload = StrKey.decodeMuxedContract(w);
  if (payload.length !== CONTRACT_ID_BYTES + MUX_ID_BYTES) {
    throw new InvalidWAddressError("invalid_w_address", "Not a valid W... muxed contract address.");
  }
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  return {
    contractId: StrKey.encodeContract(payload.slice(0, CONTRACT_ID_BYTES)),
    id: view.getBigUint64(CONTRACT_ID_BYTES, false),
  };
}

/** True when `w` is a well-formed `W...` address with a correct checksum. Never throws. */
export function isValidWAddress(w: unknown): w is string {
  if (typeof w !== "string") return false;
  try {
    decodeWAddress(w);
    return true;
  } catch {
    return false;
  }
}
