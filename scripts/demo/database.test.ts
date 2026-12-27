import { describe, expect, it } from "vitest";
import { COUNTS_SQL, CURSORS_SQL, REWIND_SQL, endOfLedgerCursor, postgresDatabase } from "./database.ts";

interface Call {
  text: string;
  values: readonly unknown[] | undefined;
}

function fakePool(rows: Record<string, unknown>[], rowCount: number | null = rows.length) {
  const calls: Call[] = [];
  let ended = false;
  return {
    calls,
    get ended() {
      return ended;
    },
    query(text: string, values?: readonly unknown[]) {
      calls.push({ text, values });
      return Promise.resolve({ rows, rowCount });
    },
    end() {
      ended = true;
      return Promise.resolve();
    },
  };
}

describe("postgresDatabase", () => {
  it("counts the rows the evidence shows, in one statement, and fingerprints the payments", async () => {
    const pool = fakePool([{ raw_events: 5, payments: 5, unattributed: 2, journals: 5, postings: 10, digest: "d41d8cd9" }]);
    const counts = await postgresDatabase("postgres://unused", pool).counts();
    expect(counts).toEqual({ rawEvents: 5, payments: 5, unattributed: 2, journals: 5, postings: 10, digest: "d41d8cd9" });
    expect(pool.calls).toEqual([{ text: COUNTS_SQL, values: undefined }]);
    for (const table of ["raw_events", "payments", "journals", "postings"]) expect(COUNTS_SQL).toContain(`FROM ${table}`);
    expect(COUNTS_SQL).toMatch(/status = 'unattributed'/);
    expect(COUNTS_SQL).toMatch(/ORDER BY id/);
    expect(COUNTS_SQL).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b/i);
  });

  it("refuses an answer that has no count, instead of reading it as zero", async () => {
    const pool = fakePool([{ raw_events: "5" }]);
    await expect(postgresDatabase("postgres://unused", pool).counts()).rejects.toThrow(/did not answer with the count raw_events/);
    await expect(postgresDatabase("postgres://unused", fakePool([])).counts()).rejects.toThrow(/did not answer with the count/);
  });

  it("reads the cursors of the streams", async () => {
    const pool = fakePool([{ stream_key: "stellar:testnet:sac-events", last_ledger: 6_417_100, status: "running" }]);
    expect(await postgresDatabase("postgres://unused", pool).cursors()).toEqual([
      { streamKey: "stellar:testnet:sac-events", lastLedger: 6_417_100, status: "running" },
    ]);
    expect(pool.calls[0]?.text).toBe(CURSORS_SQL);
  });

  it("moves a running cursor to the end of the ledger before, and says when it moved nothing", async () => {
    const pool = fakePool([], 1);
    await postgresDatabase("postgres://unused", pool).rewind("stellar:testnet:sac-events", 6_417_044);
    expect(pool.calls[0]).toEqual({ text: REWIND_SQL, values: [endOfLedgerCursor(6_417_044), 6_417_044, "stellar:testnet:sac-events"] });
    expect(REWIND_SQL).toMatch(/WHERE stream_key = \$3 AND status = 'running'/);
    await expect(postgresDatabase("postgres://unused", fakePool([], 0)).rewind("x", 5)).rejects.toThrow(
      /was not moved: it does not exist or it is not running/,
    );
  });

  it("closes its connection", async () => {
    const pool = fakePool([]);
    await postgresDatabase("postgres://unused", pool).close();
    expect(pool.ended).toBe(true);
  });
});
