import { StrKey, xdr } from "@stellar/stellar-sdk";
import type { EventFilter } from "./rpc-client.js";

/**
 * Event filters for the registered SACs, and the helpers the indexer needs to read the RPC cursor.
 *
 * One `getEvents` call takes at most 5 filters of at most 5 contract ids each (VF-29). A filter lists several topic
 * patterns and matches an event that fits any of them (measured on the public testnet RPC, VF-49: one filter with
 * both patterns returned exactly the events of two filters with one pattern each). So one filter per group of five
 * contracts, with a pattern for each of `transfer`, `mint`, `burn` and `clawback`, covers 25 SACs in a single call.
 *
 * The patterns end in `**` on purpose. A SAC `transfer` has 4 topics and a `mint`, a `burn` and a `clawback` have 3, but matching "at least" the
 * leading ones lets an event of an unexpected shape reach the parser, which reports it as `unrecognized`. An exact
 * count would hide it at the node.
 */

/** Contract ids per filter and filters per call, both from the RPC (VF-29). */
export const MAX_CONTRACTS_PER_FILTER = 5;
export const MAX_FILTERS_PER_CALL = 5;
/** What one call can cover. More registered SACs need several streams, which the MVP does not have. */
export const MAX_SAC_CONTRACTS_PER_CALL = MAX_CONTRACTS_PER_FILTER * MAX_FILTERS_PER_CALL;

export type SacFilterErrorReason = "too_many_contracts" | "invalid_contract_id";

/** A registry that cannot be turned into a valid request. Never retried: the data has to change. */
export class SacFilterError extends Error {
  override readonly name = "SacFilterError";

  constructor(
    readonly reason: SacFilterErrorReason,
    message: string,
  ) {
    super(message);
  }
}

const symbol = (name: string): string => xdr.ScVal.scvSymbol(name).toXDR("base64");

/**
 * `["transfer", from, to, asset...]`, `["mint", to, asset...]`, `["burn", from, asset...]` and `["clawback", from, asset...]`,
 * as base64 `ScVal` segments and wildcards. A burn and a clawback take from a vault what a transfer out would (I-09).
 */
const TOPIC_PATTERNS: readonly (readonly string[])[] = [
  [symbol("transfer"), "*", "*", "**"],
  [symbol("mint"), "*", "**"],
  [symbol("burn"), "*", "**"],
  [symbol("clawback"), "*", "**"],
];

/**
 * Filters for `getEvents` covering the given SAC contract ids. The result is the same for the same set in any order
 * and with duplicates, so a registry refresh that changed nothing does not change the request.
 *
 * @throws SacFilterError for a value that is not a contract strkey, or for more than 25 distinct contracts
 */
export function buildSacEventFilters(contractIds: readonly string[]): EventFilter[] {
  const unique = [...new Set(contractIds)].sort();
  for (const id of unique) {
    if (!StrKey.isValidContract(id)) throw new SacFilterError("invalid_contract_id", "A registered SAC contract id is not a valid contract address.");
  }
  if (unique.length > MAX_SAC_CONTRACTS_PER_CALL) {
    throw new SacFilterError("too_many_contracts", `${unique.length} SACs are registered and one getEvents call covers at most ${MAX_SAC_CONTRACTS_PER_CALL}.`);
  }
  const filters: EventFilter[] = [];
  for (let i = 0; i < unique.length; i += MAX_CONTRACTS_PER_FILTER) {
    filters.push({
      type: "contract",
      contractIds: unique.slice(i, i + MAX_CONTRACTS_PER_FILTER),
      topics: TOPIC_PATTERNS.map((pattern) => [...pattern]),
    });
  }
  return filters;
}

/** Event ids are `<19-digit TOID>-<10-digit index>`, and an RPC cursor has the same shape (VF-27, VF-28). */
const EVENT_ID = /^(\d{19})-(\d{10})$/;

/**
 * The ledger an event id or cursor refers to: the TOID's high 32 bits. For the cursor of a short page it is the last
 * ledger the node scanned. `null` when the text is not an event id, because the cursor is the node's to define.
 */
export function ledgerOfEventId(id: string): number | null {
  const match = EVENT_ID.exec(id);
  if (match?.[1] === undefined) return null;
  // 19 digits stay below 2^64, so the ledger stays below 2^32 and fits a number.
  return Number(BigInt(match[1]) >> 32n);
}

/**
 * Compares two event ids or cursors. Both have a fixed width, so text order is numeric order.
 * `null` when either is not an event id.
 */
export function compareEventIds(a: string, b: string): -1 | 0 | 1 | null {
  if (!EVENT_ID.test(a) || !EVENT_ID.test(b)) return null;
  return a === b ? 0 : a < b ? -1 : 1;
}
