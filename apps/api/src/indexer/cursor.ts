import { ledgerOfEventId } from "@muxpay/stellar";

/**
 * Cursors of the node's `getEvents`, measured in R-03 and I-06/I-07 (VF-28, VF-50): `<19-digit TOID>-<10-digit index>`.
 * The node itself returns the end of the span it scanned as `<TOID>-4294967295`, and a cursor resumes strictly after
 * the position it names.
 */
const END_OF_LEDGER_INDEX = 4_294_967_295;
const MAX_LEDGER = 2 ** 31 - 1;

/** The cursor that names the end of `ledger`: a request from it starts at `ledger + 1`. */
export function endOfLedgerCursor(ledger: number): string {
  if (!Number.isSafeInteger(ledger) || ledger < 0 || ledger > MAX_LEDGER) throw new RangeError("ledger must be an integer from 0 to 2^31 - 1.");
  const toid = (BigInt(ledger) << 32n) | 0xffff_ffffn;
  return `${toid.toString().padStart(19, "0")}-${END_OF_LEDGER_INDEX}`;
}

/**
 * The first ledger a request has to scan to continue after `cursor`. A cursor that ends a ledger (the node's cursor
 * for a short page) continues in the next one; the id of an event continues in its own ledger, whose earlier events
 * are read again and are harmless (they are stored already). `null` when the text is not a cursor.
 */
export function firstLedgerToRead(cursor: string): number | null {
  const ledger = ledgerOfEventId(cursor);
  if (ledger === null) return null;
  return cursor.endsWith(`-${END_OF_LEDGER_INDEX}`) ? ledger + 1 : ledger;
}
