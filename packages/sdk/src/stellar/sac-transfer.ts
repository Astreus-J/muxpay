import { Account, BASE_FEE, StrKey, TransactionBuilder } from "@stellar/stellar-sdk";
import type { Asset, SorobanFees, Transaction } from "@stellar/stellar-sdk";
import { SacTransferError } from "./errors.js";
import type { SacTransferErrorCode } from "./errors.js";

const MAX_INT64 = 2n ** 63n - 1n;
const MAX_UINT32 = 2n ** 32n - 1n;
const W_ADDRESS_BYTES = 32 + 8; // SEP-23: 32-byte contract id plus 8-byte big-endian mux id
const DEFAULT_TIMEOUT_SECONDS = 120;
const UNSIGNED_INTEGER = /^[0-9]+$/;

/** Input for building one unsigned SAC `transfer` to a `W...` address. None of these fields is a secret key. */
export interface BuildSacTransferInput {
  /** Public `G...` account that pays and signs the transaction. A secret `S...` key is refused. */
  source: string;
  /** Current sequence number of the source account, as a decimal string (from RPC `getAccount`). */
  sequence: string;
  /** Destination `W...` muxed contract address (CAP-84 / SEP-23). */
  destination: string;
  /** Asset to transfer. A SAC transfer can pay any issued or native asset. */
  asset: Asset;
  /** Positive integer amount in the asset's base units (stroops), from 1 to 2^63 - 1. */
  amount: bigint | string;
  /** Passphrase of the target network, for example `Networks.TESTNET`. There is no default. */
  networkPassphrase: string;
  /** Maximum fee per operation in stroops. Default `BASE_FEE` (100). */
  fee?: string;
  /** Transaction time bound in seconds. Default 120. */
  timeoutSeconds?: number;
  /** Optional resource limits and fee overriding the defaults of `addSacTransferOperation`. */
  sorobanFees?: SorobanFees;
}

/** One unsigned transaction built by {@link buildSacTransfer}. Sign it with the payer's own key. */
export interface UnsignedSacTransfer {
  /** The built transaction with no signatures; pass it to `transaction.sign(payerKeypair)`. */
  transaction: Transaction;
  /** The same transaction encoded as base64 XDR, still unsigned. */
  xdr: string;
}

function invalid(code: SacTransferErrorCode, message: string): SacTransferError {
  return new SacTransferError(code, message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAsset(value: unknown): value is Asset {
  if (!isRecord(value)) return false;
  return typeof value.isNative === "function" && typeof value.contractId === "function" && typeof value.getIssuer === "function";
}

function isWAddress(value: string): boolean {
  if (!StrKey.isValidMuxedContract(value)) return false;
  try {
    return StrKey.decodeMuxedContract(value).length === W_ADDRESS_BYTES;
  } catch {
    return false;
  }
}

function parseUnsignedInteger(value: unknown, max: bigint): bigint | undefined {
  if (typeof value === "bigint") return value >= 0n && value <= max ? value : undefined;
  if (typeof value !== "string" || !UNSIGNED_INTEGER.test(value)) return undefined;
  const parsed = BigInt(value);
  return parsed <= max ? parsed : undefined;
}

/**
 * Builds an unsigned Stellar transaction with one SAC `transfer` operation to a `W...` muxed contract address,
 * wrapping `TransactionBuilder.addSacTransferOperation` (VF-12). The helper never signs and never holds keys:
 * the caller signs `transaction` (or the decoded `xdr`) with the payer's own key and submits it.
 *
 * Amounts are integers in base units (`bigint` or decimal `string`); a JavaScript `number` is refused because
 * it loses precision on large amounts. The destination must be a valid `W...` address.
 */
export function buildSacTransfer(input: BuildSacTransferInput): UnsignedSacTransfer {
  const candidate: unknown = input;
  if (!isRecord(candidate)) throw invalid("invalid_input", "Input must be an object.");

  const { source, sequence, destination, asset, amount, networkPassphrase, fee, timeoutSeconds, sorobanFees } = input;

  if (typeof source !== "string" || !StrKey.isValidEd25519PublicKey(source)) {
    throw invalid("invalid_source_account", "Source must be a G... public account address, never a secret key.");
  }
  if (typeof sequence !== "string" || !UNSIGNED_INTEGER.test(sequence) || BigInt(sequence) > MAX_INT64) {
    throw invalid("invalid_sequence", "Sequence must be a non-negative decimal integer string.");
  }
  if (typeof destination !== "string" || !isWAddress(destination)) {
    throw invalid("invalid_destination", "Destination must be a valid W... muxed contract address.");
  }
  if (!isAsset(asset)) throw invalid("invalid_asset", "Asset must be an Asset from @stellar/stellar-sdk.");
  const amountValue = parseUnsignedInteger(amount, MAX_INT64);
  if (amountValue === undefined || amountValue === 0n) {
    throw invalid("invalid_amount", "Amount must be a positive integer from 1 to 2^63 - 1, as a bigint or decimal string.");
  }
  if (typeof networkPassphrase !== "string" || networkPassphrase.length === 0) {
    throw invalid("invalid_network_passphrase", "Network passphrase must be a non-empty string.");
  }
  const feeValue = fee === undefined ? BASE_FEE : parseUnsignedInteger(fee, MAX_UINT32);
  if (feeValue === undefined || feeValue === 0n) {
    throw invalid("invalid_fee", "Fee must be a positive integer from 1 to 2^32 - 1, as a decimal string.");
  }
  const timeout = timeoutSeconds === undefined ? DEFAULT_TIMEOUT_SECONDS : timeoutSeconds;
  if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > Number(MAX_UINT32)) {
    throw invalid("invalid_timeout", "Timeout must be a positive integer number of seconds.");
  }
  if (sorobanFees !== undefined && !isRecord(sorobanFees)) {
    throw invalid("invalid_transaction", "Soroban fees must be an object when provided.");
  }

  try {
    const account = new Account(source, sequence);
    const builder = new TransactionBuilder(account, { fee: feeValue.toString(), networkPassphrase });
    if (sorobanFees === undefined) builder.addSacTransferOperation(destination, asset, amountValue);
    else builder.addSacTransferOperation(destination, asset, amountValue, sorobanFees);
    const transaction = builder.setTimeout(timeout).build();
    return { transaction, xdr: transaction.toXDR() };
  } catch (cause) {
    throw new SacTransferError("invalid_transaction", "Could not build the SAC transfer transaction.", { cause });
  }
}
