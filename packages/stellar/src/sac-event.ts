import { Address, xdr } from "@stellar/stellar-sdk";

/**
 * Parser for Stellar Asset Contract (SAC) `transfer`, `mint`, `burn` and `clawback` events as returned by RPC `getEvents`.
 *
 * Misreading an event misattributes a payment (threat T-01), so the parser follows three rules:
 *  1. It only trusts contracts the caller registered. Other contracts also emit `transfer` events with
 *     other shapes (VF-31); those are `ignored`, not errors.
 *  2. A registered contract's event that does not match a known shape is `unrecognized` with a reason.
 *     It is never repaired, defaulted or guessed, and the caller decides what to do (count it, alert).
 *  3. It never throws, whatever the input: malformed XDR, missing fields or wrong types become results.
 *
 * Shapes accepted (VF-05, VF-06, VF-22; real captures in `fixtures/`):
 *   transfer: topics [Symbol "transfer", Address from, Address to, String asset]
 *   mint:     topics [Symbol "mint", Address to, String asset]
 *   value:    i128 amount, or Map { amount: i128, to_muxed_id: u64 }
 *   burn:     topics [Symbol "burn", Address from, String asset]       (VF-06, VF-47)
 *   clawback: topics [Symbol "clawback", Address from, String asset]   (VF-47)
 *   value:    i128 amount only; a burn drops the muxed id (VF-06)
 *
 * `burn` and `clawback` take an amount out of the balance of `from` without naming a destination. They are reported
 * as `removal`, apart from the transfers, because a removal has nobody that receives it (I-09).
 */

/** One entry of the `events` array of an RPC `getEvents` response, in the RPC's own field names. */
export interface RpcContractEvent {
  /** `<19-digit TOID>-<10-digit event index>` (VF-27). */
  id: string;
  type: string;
  ledger: number;
  ledgerClosedAt: string;
  /** `C...` strkey of the emitting contract. */
  contractId: string;
  txHash: string;
  /** Base64 XDR `ScVal`s. */
  topic: string[];
  /** Base64 XDR `ScVal`. */
  value: string;
}

export interface NormalizedTransfer {
  kind: "transfer" | "mint";
  /** Unique and ordered; the idempotency key of everything derived from this event (VF-27). */
  eventId: string;
  ledger: number;
  ledgerClosedAt: string;
  txHash: string;
  /** The SAC that emitted the event, as a `C...` strkey. */
  contractId: string;
  /** The asset as the SAC reports it: `native` or `CODE:ISSUER`. */
  asset: string;
  /** `G...` or `C...`; `null` for a mint, which has no sender. */
  from: string | null;
  /** The underlying destination: the `C...` or `G...` address, never the `W...` (VF-22). */
  to: string;
  /** In stroops (the asset's smallest unit), never negative. Exact for any i128. */
  amount: bigint;
  /** The mux id when the destination was muxed, else `null`. 0 is a valid id and differs from `null`. */
  muxedId: bigint | null;
}

/** An amount taken out of the balance of `from` with no destination: a `burn`, or an issuer's `clawback` (I-09). */
export interface NormalizedRemoval {
  kind: "burn" | "clawback";
  /** Unique and ordered; the idempotency key of everything derived from this event (VF-27). */
  eventId: string;
  ledger: number;
  ledgerClosedAt: string;
  txHash: string;
  /** The SAC that emitted the event, as a `C...` strkey. */
  contractId: string;
  /** The asset as the SAC reports it: `native` or `CODE:ISSUER`. */
  asset: string;
  /** The `G...` or `C...` address whose balance went down. */
  from: string;
  /** In stroops, never negative. Exact for any i128. */
  amount: bigint;
}

export type IgnoredReason = "unregistered_contract" | "not_a_contract_event" | "other_event_type";

export type UnrecognizedReason =
  | "malformed_event"
  | "malformed_xdr"
  | "unexpected_topic_count"
  | "unexpected_topic_type"
  | "unsupported_address_type"
  | "unexpected_value_shape"
  | "unexpected_map_keys"
  | "unsupported_muxed_id_type"
  | "negative_amount";

export type SacEventResult =
  | { status: "parsed"; transfer: NormalizedTransfer }
  | { status: "removal"; removal: NormalizedRemoval }
  | { status: "ignored"; reason: IgnoredReason }
  | { status: "unrecognized"; reason: UnrecognizedReason; detail: string };

/** Which contracts count as SACs. A `Set` of `C...` strkeys, or a predicate. */
export type SacRegistry = ReadonlySet<string> | ((contractId: string) => boolean);

const EVENT_ID = /^\d{19}-\d{10}$/;
const TX_HASH = /^[0-9a-f]{64}$/;
const TWO_POW_64 = 2n ** 64n;

function isRegistered(registry: SacRegistry, contractId: string): boolean {
  return typeof registry === "function" ? registry(contractId) : registry.has(contractId);
}

const unrecognized = (reason: UnrecognizedReason, detail: string): SacEventResult => ({ status: "unrecognized", reason, detail });

function decodeScVal(base64: unknown): xdr.ScVal | undefined {
  if (typeof base64 !== "string" || base64.length === 0) return undefined;
  try {
    return xdr.ScVal.fromXdr(base64, "base64");
  } catch {
    return undefined;
  }
}

/** Reads an `Int128Parts`: signed 64-bit high half, unsigned 64-bit low half. */
function int128(hi: bigint, lo: bigint): bigint {
  return BigInt.asIntN(64, hi) * TWO_POW_64 + BigInt.asUintN(64, lo);
}

function addressOf(value: xdr.ScVal): string | undefined {
  if (value.type !== "scvAddress") return undefined;
  const kind = value.address.type;
  if (kind !== "scAddressTypeAccount" && kind !== "scAddressTypeContract") return undefined;
  return Address.fromScVal(value).toString();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** The fields every event shares, already checked by `parseSacEvent`. */
interface EventHeader {
  eventId: string;
  ledger: number;
  ledgerClosedAt: string;
  txHash: string;
  contractId: string;
}

/** `burn` and `clawback`: three topics (name, `from`, asset) and an i128. Like the other shapes, anything else is reported, never repaired. */
function parseRemoval(kind: "burn" | "clawback", header: EventHeader, topic: unknown[], value: unknown): SacEventResult {
  if (topic.length !== 3) return unrecognized("unexpected_topic_count", `A ${kind} has 3 topics, this one has ${topic.length}.`);
  const fromValue = decodeScVal(topic[1]);
  const assetValue = decodeScVal(topic[2]);
  if (fromValue === undefined || assetValue === undefined) return unrecognized("malformed_xdr", `A topic of the ${kind} is not valid base64 XDR.`);
  const from = addressOf(fromValue);
  if (from === undefined)
    return unrecognized(
      fromValue.type === "scvAddress" ? "unsupported_address_type" : "unexpected_topic_type",
      "The topic that names the address is not an account or contract address.",
    );
  if (assetValue.type !== "scvString") return unrecognized("unexpected_topic_type", "The asset topic is not a string.");
  const asset = assetValue.str.toString();
  if (asset.length === 0) return unrecognized("unexpected_topic_type", "The asset topic is empty.");

  const data = decodeScVal(value);
  if (data === undefined) return unrecognized("malformed_xdr", "The value is not valid base64 XDR.");
  if (data.type !== "scvI128") return unrecognized("unexpected_value_shape", `The value of a ${kind} is ${data.type}; expected i128.`);
  const amount = int128(data.i128.hi, data.i128.lo);
  if (amount < 0n) return unrecognized("negative_amount", "The amount is negative.");
  return { status: "removal", removal: { kind, ...header, asset, from, amount } };
}

/**
 * Parses one RPC event. `input` is typed as `unknown` on purpose: it comes from the network, so every field
 * is checked here and nothing is assumed.
 */
export function parseSacEvent(input: unknown, registry: SacRegistry): SacEventResult {
  if (!isRecord(input)) return unrecognized("malformed_event", "The event is not an object.");
  const { id, type, ledger, ledgerClosedAt, contractId, txHash, topic, value } = input;

  // Cheapest checks first: most events on a busy network belong to contracts we do not follow.
  if (typeof contractId !== "string") return unrecognized("malformed_event", "contractId is missing or not a string.");
  if (!isRegistered(registry, contractId)) return { status: "ignored", reason: "unregistered_contract" };
  if (type !== "contract") return { status: "ignored", reason: "not_a_contract_event" };

  if (typeof id !== "string" || !EVENT_ID.test(id)) return unrecognized("malformed_event", "id is not <19 digits>-<10 digits>.");
  if (typeof ledger !== "number" || !Number.isSafeInteger(ledger) || ledger < 0)
    return unrecognized("malformed_event", "ledger is not a non-negative integer.");
  if (typeof ledgerClosedAt !== "string" || ledgerClosedAt.length === 0) return unrecognized("malformed_event", "ledgerClosedAt is missing.");
  if (typeof txHash !== "string" || !TX_HASH.test(txHash)) return unrecognized("malformed_event", "txHash is not 64 lower-case hex characters.");
  if (!Array.isArray(topic) || topic.length === 0) return unrecognized("malformed_event", "topic is not a non-empty array.");

  const first = decodeScVal(topic[0]);
  if (first === undefined) return unrecognized("malformed_xdr", "The first topic is not valid base64 XDR.");
  if (first.type !== "scvSymbol") return { status: "ignored", reason: "other_event_type" };
  const name = first.sym.toString();
  if (name === "burn" || name === "clawback") {
    return parseRemoval(name, { eventId: id, ledger, ledgerClosedAt, txHash, contractId }, topic, value);
  }
  if (name !== "transfer" && name !== "mint") return { status: "ignored", reason: "other_event_type" };
  const kind = name;

  const expectedTopics = kind === "transfer" ? 4 : 3;
  if (topic.length !== expectedTopics) return unrecognized("unexpected_topic_count", `A ${kind} has ${expectedTopics} topics, this one has ${topic.length}.`);

  const rest: xdr.ScVal[] = [];
  for (let i = 1; i < topic.length; i++) {
    const decoded = decodeScVal(topic[i]);
    if (decoded === undefined) return unrecognized("malformed_xdr", `Topic ${i} is not valid base64 XDR.`);
    rest.push(decoded);
  }

  let from: string | null = null;
  let toValue: xdr.ScVal | undefined;
  let assetValue: xdr.ScVal | undefined;
  if (kind === "transfer") {
    const sender = rest[0];
    if (sender === undefined) return unrecognized("unexpected_topic_count", "Missing sender topic.");
    const parsedFrom = addressOf(sender);
    if (parsedFrom === undefined)
      return unrecognized(
        sender.type === "scvAddress" ? "unsupported_address_type" : "unexpected_topic_type",
        "The sender topic is not an account or contract address.",
      );
    from = parsedFrom;
    toValue = rest[1];
    assetValue = rest[2];
  } else {
    toValue = rest[0];
    assetValue = rest[1];
  }
  if (toValue === undefined || assetValue === undefined) return unrecognized("unexpected_topic_count", "Missing destination or asset topic.");
  const to = addressOf(toValue);
  if (to === undefined)
    return unrecognized(
      toValue.type === "scvAddress" ? "unsupported_address_type" : "unexpected_topic_type",
      "The destination topic is not an account or contract address.",
    );
  if (assetValue.type !== "scvString") return unrecognized("unexpected_topic_type", "The asset topic is not a string.");
  const asset = assetValue.str.toString();
  if (asset.length === 0) return unrecognized("unexpected_topic_type", "The asset topic is empty.");

  const data = decodeScVal(value);
  if (data === undefined) return unrecognized("malformed_xdr", "The value is not valid base64 XDR.");

  let amount: bigint;
  let muxedId: bigint | null = null;
  if (data.type === "scvI128") {
    amount = int128(data.i128.hi, data.i128.lo);
  } else if (data.type === "scvMap") {
    const entries = data.map ?? [];
    const byKey = new Map<string, xdr.ScVal>();
    for (const entry of entries) {
      if (entry.key.type !== "scvSymbol") return unrecognized("unexpected_map_keys", "A map key is not a symbol.");
      const key = entry.key.sym.toString();
      if (byKey.has(key)) return unrecognized("unexpected_map_keys", `Duplicate map key ${key}.`);
      byKey.set(key, entry.val);
    }
    const amountValue = byKey.get("amount");
    const muxValue = byKey.get("to_muxed_id");
    if (byKey.size !== 2 || amountValue === undefined || muxValue === undefined)
      return unrecognized("unexpected_map_keys", "A muxed value has exactly the keys amount and to_muxed_id.");
    if (amountValue.type !== "scvI128") return unrecognized("unexpected_value_shape", "amount is not an i128.");
    // A SAC reports a u64. Other id types (string, bytes, void) exist on other tokens and mean something else.
    if (muxValue.type !== "scvU64") return unrecognized("unsupported_muxed_id_type", `to_muxed_id is ${muxValue.type}, expected scvU64.`);
    amount = int128(amountValue.i128.hi, amountValue.i128.lo);
    muxedId = muxValue.u64;
  } else {
    return unrecognized("unexpected_value_shape", `The value is ${data.type}; expected i128 or a map.`);
  }
  if (amount < 0n) return unrecognized("negative_amount", "The amount is negative.");

  return { status: "parsed", transfer: { kind, eventId: id, ledger, ledgerClosedAt, txHash, contractId, asset, from, to, amount, muxedId } };
}
