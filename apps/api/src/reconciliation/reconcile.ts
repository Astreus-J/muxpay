import type { ReconciliationMismatchCause } from "@muxpay/shared";

/**
 * Compares what a vault holds on chain with what the subledger says it holds (P-04, ADR-0015), as a pure function: the
 * service supplies the two balances and what it knows about how far the indexer got.
 *
 * `matched`: the two agree. `mismatch`: they differ. `in_flight`: they differ, but the indexer is behind the chain by no
 * more than the tolerance, so the difference may be ledgers it has not applied yet: ask again in a few seconds. Only a
 * `mismatch` is announced by webhook.
 *
 * The causes are candidates read from facts the system holds, not proofs:
 *  - `unindexed_ledger`: the indexer has not applied ledgers up to the one the chain was read at, or it has a gap, or a
 *    gap was accepted after the vault was registered, so some ledgers were never read;
 *  - `unattributed`: the chain holds more than the books (difference above zero): money arrived that the books never
 *    booked, for example before the vault was registered or while an asset was switched off;
 *  - `clawback`: the chain holds less than the books and the balance entry says the issuer can claw it back without a
 *    transfer the vault signs.
 */

export type ReconciliationStatus = "matched" | "in_flight" | "mismatch";

export interface ReconciliationFacts {
  /** The vault's balance of the token on chain, at `chainLedger`. */
  onChain: bigint;
  /** `VAULT_HOLDINGS` of the vault and asset, as of `indexedLedger`. */
  subledger: bigint;
  /** The ledger the indexer had scanned up to when the subledger was read; 0 when it never ran. */
  indexedLedger: number;
  /** The ledger the chain balance is as of. */
  chainLedger: number;
  /** The indexer's stream has an unaccepted gap. */
  streamHasGap: boolean;
  /** Ledgers of this vault's life were given up with `accept-gap`. */
  gapAccepted: boolean;
  /** The balance entry on chain says the issuer can claw back; null when there is no entry. */
  clawbackEnabled: boolean | null;
  /** In-flight tolerance, in ledgers. */
  toleranceLedgers: number;
}

export interface ReconciliationOutcome {
  status: ReconciliationStatus;
  /** `onChain - subledger`: positive when the chain holds more than the books. */
  difference: bigint;
  /** How many ledgers the chain read is ahead of the indexer, never negative. */
  lagLedgers: number;
  causes: ReconciliationMismatchCause[];
}

export function reconcile(facts: ReconciliationFacts): ReconciliationOutcome {
  const difference = facts.onChain - facts.subledger;
  const lagLedgers = Math.max(0, facts.chainLedger - facts.indexedLedger);
  if (difference === 0n) return { status: "matched", difference, lagLedgers, causes: [] };

  const causes: ReconciliationMismatchCause[] = [];
  if (lagLedgers > 0 || facts.streamHasGap || facts.gapAccepted) causes.push("unindexed_ledger");
  if (difference > 0n) causes.push("unattributed");
  if (difference < 0n && facts.clawbackEnabled === true) causes.push("clawback");

  const inFlight = lagLedgers > 0 && lagLedgers <= facts.toleranceLedgers && !facts.streamHasGap;
  return { status: inFlight ? "in_flight" : "mismatch", difference, lagLedgers, causes };
}
