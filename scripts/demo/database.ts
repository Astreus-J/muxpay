import { Pool } from "pg";
import { DemoError } from "./config.ts";
import type { Counts, CursorState, Database } from "./beats.ts";

const END_OF_LEDGER_INDEX = 4_294_967_295;
const MAX_LEDGER = 2 ** 31 - 1;

/**
 * The `getEvents` cursor that names the end of `ledger`: a request from it starts at `ledger + 1` (VF-28, VF-50). The same
 * shape the indexer stores in `chain_cursors.cursor`; `apps/api/src/indexer/cursor.ts` is the owner of the rule.
 */
export function endOfLedgerCursor(ledger: number): string {
  if (!Number.isSafeInteger(ledger) || ledger < 0 || ledger > MAX_LEDGER) throw new RangeError("ledger must be an integer from 0 to 2^31 - 1.");
  const toid = (BigInt(ledger) << 32n) | 0xffff_ffffn;
  return `${toid.toString().padStart(19, "0")}-${END_OF_LEDGER_INDEX}`;
}

/** What the evidence counts. One statement, so the numbers are of one moment. `digest` fingerprints the content of every payment. */
export const COUNTS_SQL = `
  SELECT
    (SELECT count(*) FROM raw_events)::int AS raw_events,
    (SELECT count(*) FROM payments)::int AS payments,
    (SELECT count(*) FROM payments WHERE status = 'unattributed')::int AS unattributed,
    (SELECT count(*) FROM journals)::int AS journals,
    (SELECT count(*) FROM postings)::int AS postings,
    (SELECT coalesce(md5(string_agg(id::text || ':' || status::text || ':' || coalesce(customer_id::text, '-') || ':' || amount::text, ',' ORDER BY id)), '')
       FROM payments) AS digest
`;

export const CURSORS_SQL = "SELECT stream_key, last_ledger, status::text AS status FROM chain_cursors ORDER BY stream_key";
export const REWIND_SQL = "UPDATE chain_cursors SET cursor = $1, last_ledger = $2, updated_at = now() WHERE stream_key = $3 AND status = 'running'";

interface Queryable {
  query(text: string, values?: readonly unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
  end(): Promise<void>;
}

/** The demo's read of the database, and the one write it makes: moving a stopped indexer's cursor back (the replay beat). */
export function postgresDatabase(url: string, pool: Queryable = new Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 5_000 })): Database {
  const count = (row: Record<string, unknown> | undefined, column: string): number => {
    const value = row?.[column];
    if (typeof value !== "number") throw new DemoError(`The database did not answer with the count ${column}.`);
    return value;
  };
  return {
    async counts(): Promise<Counts> {
      const row = (await pool.query(COUNTS_SQL)).rows[0];
      return {
        rawEvents: count(row, "raw_events"),
        payments: count(row, "payments"),
        unattributed: count(row, "unattributed"),
        journals: count(row, "journals"),
        postings: count(row, "postings"),
        digest: typeof row?.digest === "string" ? row.digest : "",
      };
    },
    async cursors(): Promise<CursorState[]> {
      return (await pool.query(CURSORS_SQL)).rows.map((row) => ({
        streamKey: String(row.stream_key),
        lastLedger: count(row, "last_ledger"),
        status: String(row.status),
      }));
    },
    async rewind(streamKey: string, ledger: number): Promise<void> {
      const result = await pool.query(REWIND_SQL, [endOfLedgerCursor(ledger), ledger, streamKey]);
      if (result.rowCount !== 1) throw new DemoError(`The cursor of ${streamKey} was not moved: it does not exist or it is not running.`);
    },
    close: () => pool.end(),
  };
}
