import os from "node:os";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, failure, shouldRunDatabaseTests, type TestDatabase } from "../database/test-database.js";
import { AcceptGapError, acceptGap, type AcceptGapErrorCode } from "./accept-gap.js";
import { endOfLedgerCursor } from "./cursor.js";
import { PostgresPageSink } from "./postgres-page-sink.js";

/**
 * `accept-gap` against a real Postgres (I-06): what it changes, what it refuses and leaves untouched, that it cannot run
 * beside an indexer, and that the record of who accepted a loss cannot be edited.
 */

let db: TestDatabase;
let counter = 0;
const sinks: PostgresPageSink[] = [];

const quiet = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
const eventId = (ledger: number): string => `${(BigInt(ledger) << 32n).toString().padStart(19, "0")}-0000000000`;

/** A stream stopped at a gap: its cursor is in ledger `at`, the stream needs `from` and the node began at `gapTo`. */
async function stoppedStream(options: { at?: number; from?: number; gapTo?: number | null; status?: "gap" | "running" } = {}): Promise<string> {
  const streamKey = `test:gap-${++counter}`;
  const at = options.at ?? 100;
  const status = options.status ?? "gap";
  const gapTo = options.gapTo === undefined ? 5_000 : options.gapTo;
  if (status === "gap") {
    await db.pool.query(
      `INSERT INTO chain_cursors (stream_key, network, cursor, last_ledger, status, gap_from, gap_to, gap_detected_at)
       VALUES ($1, 'testnet', $2, $3, 'gap', $4, $5, now())`,
      [streamKey, eventId(at), at, options.from ?? at + 1, gapTo],
    );
  } else {
    await db.pool.query(`INSERT INTO chain_cursors (stream_key, network, cursor, last_ledger) VALUES ($1, 'testnet', $2, $3)`, [streamKey, eventId(at), at]);
  }
  return streamKey;
}

interface CursorRow {
  cursor: string;
  last_ledger: number;
  status: string;
  gap_from: number | null;
  gap_to: number | null;
  gap_detected_at: Date | null;
}
interface AuditRow {
  id: string;
  stream_key: string;
  network: string;
  from_ledger: number;
  to_ledger: number;
  ledgers_skipped: number;
  cursor_before: string;
  cursor_after: string;
  operator: string;
  os_user: string;
  reason: string | null;
  accepted_at: Date;
}
const row = async (streamKey: string): Promise<CursorRow | undefined> =>
  (
    await db.pool.query<CursorRow>(`SELECT cursor, last_ledger, status, gap_from, gap_to, gap_detected_at FROM chain_cursors WHERE stream_key = $1`, [
      streamKey,
    ])
  ).rows[0];
const audits = async (streamKey: string): Promise<AuditRow[]> =>
  (await db.pool.query<AuditRow>(`SELECT * FROM gap_acceptances WHERE stream_key = $1 ORDER BY accepted_at`, [streamKey])).rows;

const accept = (streamKey: string, toLedger: number, extra: { operator?: string; reason?: string; osUser?: string } = {}) =>
  acceptGap({ prisma: db.prisma, databaseUrl: db.url }, { streamKey, toLedger, operator: extra.operator ?? "ana", ...extra });

async function refusal(promise: Promise<unknown>): Promise<AcceptGapError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AcceptGapError) return error;
    throw error;
  }
  throw new Error("expected accept-gap to be refused");
}
const refusedWith = async (code: AcceptGapErrorCode, promise: Promise<unknown>): Promise<void> => expect((await refusal(promise)).code).toBe(code);

describe.skipIf(!shouldRunDatabaseTests)("acceptGap", { tags: ["integration"] }, () => {
  beforeAll(async () => {
    db = await createTestDatabase();
  }, 60_000);
  afterEach(async () => {
    for (const sink of sinks.splice(0)) await sink.close();
  });
  afterAll(async () => {
    if (db) await db.drop();
  });

  it("moves the cursor to just before the ledger it resumes at, and records who, what and why", async () => {
    const streamKey = await stoppedStream({ at: 100, from: 101, gapTo: 5_000 });

    const done = await accept(streamKey, 5_200, { operator: "Ana Souza", reason: "node was down for nine days", osUser: "deploy" });

    expect(done).toMatchObject({
      streamKey,
      fromLedger: 101,
      toLedger: 5_200,
      ledgersSkipped: 5_099,
      cursorBefore: eventId(100),
      cursorAfter: endOfLedgerCursor(5_199),
      operator: "Ana Souza",
    });
    expect(await row(streamKey)).toMatchObject({
      cursor: endOfLedgerCursor(5_199),
      last_ledger: 5_199,
      status: "running",
      gap_from: null,
      gap_to: null,
      gap_detected_at: null,
    });
    const audit = (await audits(streamKey))[0];
    if (audit === undefined) throw new Error("no audit row was written");
    expect(audit).toMatchObject({
      id: done.auditId,
      stream_key: streamKey,
      network: "testnet",
      from_ledger: 101,
      to_ledger: 5_200,
      ledgers_skipped: 5_099,
      cursor_before: eventId(100),
      cursor_after: endOfLedgerCursor(5_199),
      operator: "Ana Souza",
      os_user: "deploy",
      reason: "node was down for nine days",
    });
    expect(audit.accepted_at).toBeInstanceOf(Date);
  });

  it("reads the operating-system user from the system when none is given, and keeps no reason when none is given", async () => {
    const streamKey = await stoppedStream();
    await accept(streamKey, 5_001);
    const audit = (await audits(streamKey))[0];
    if (audit === undefined) throw new Error("no audit row was written");
    expect(audit.os_user).toBe(os.userInfo().username);
    expect(audit.reason).toBeNull();
  });

  it("accepts the oldest ledger the node served when the gap was found, and one more than the first ledger not read when that is unknown", async () => {
    const atEdge = await stoppedStream({ from: 101, gapTo: 5_000 });
    expect((await accept(atEdge, 5_000)).ledgersSkipped).toBe(4_899);
    const unknown = await stoppedStream({ from: 101, gapTo: null });
    expect((await accept(unknown, 102)).ledgersSkipped).toBe(1);
  });

  it("starts from the ledger the stream was in when its cursor is an event: that ledger was not fully read", async () => {
    const streamKey = await stoppedStream({ at: 100, from: 100, gapTo: 5_000 });
    expect((await accept(streamKey, 5_100)).fromLedger).toBe(100);
  });

  it("refuses a stream that does not exist", async () => {
    await refusedWith("stream_not_found", accept("test:nothing-here", 5_000));
  });

  it("refuses a stream that is not in a gap, and changes nothing", async () => {
    const streamKey = await stoppedStream({ status: "running" });
    await refusedWith("not_in_gap", accept(streamKey, 5_000));
    expect(await row(streamKey)).toMatchObject({ cursor: eventId(100), status: "running" });
    expect(await audits(streamKey)).toEqual([]);
  });

  it.each([
    ["the first ledger not read", 101],
    ["a ledger before it", 50],
    ["a ledger older than the node's window when the gap was found", 4_999],
  ])("refuses %s, and changes nothing", async (_name, toLedger) => {
    const streamKey = await stoppedStream({ at: 100, from: 101, gapTo: 5_000 });
    await refusedWith("bad_ledger", accept(streamKey, toLedger));
    expect(await row(streamKey)).toMatchObject({ cursor: eventId(100), status: "gap", gap_from: 101, gap_to: 5_000 });
    expect(await audits(streamKey)).toEqual([]);
  });

  it.each([
    ["the first ledger not read", 101],
    ["the ledger the cursor is in", 100],
    ["a ledger before it", 50],
  ])("refuses %s even when the node's window start is unknown, and changes nothing", async (_name, toLedger) => {
    const streamKey = await stoppedStream({ at: 100, from: 101, gapTo: null });
    await refusedWith("bad_ledger", accept(streamKey, toLedger));
    expect(await row(streamKey)).toMatchObject({ status: "gap", gap_from: 101 });
    expect(await audits(streamKey)).toEqual([]);
  });

  it("refuses input that is not a ledger or not an operator before touching anything", async () => {
    const streamKey = await stoppedStream();
    for (const toLedger of [0, 1, -3, 5_000.5, Number.NaN, 2 ** 31]) await refusedWith("bad_input", accept(streamKey, toLedger));
    await refusedWith("bad_input", accept(streamKey, 5_000, { operator: "   " }));
    await refusedWith("bad_input", accept(streamKey, 5_000, { operator: "a".repeat(101) }));
    await refusedWith("bad_input", accept(streamKey, 5_000, { reason: "x".repeat(501) }));
    await refusedWith("bad_input", accept(streamKey, 5_000, { operator: "ana\nroot" }));
    expect(await row(streamKey)).toMatchObject({ status: "gap" });
    expect(await audits(streamKey)).toEqual([]);
  });

  it("refuses while an indexer holds the stream's lock, changes nothing, and works once the indexer let go", async () => {
    const streamKey = await stoppedStream();
    const indexer = new PostgresPageSink({
      prisma: db.prisma,
      databaseUrl: db.url,
      network: "testnet",
      handler: { handle: () => Promise.resolve() },
      logger: quiet,
      streamKey,
      lockRetryMs: 20,
    });
    sinks.push(indexer);
    await indexer.resumeCursor(new AbortController().signal);

    const error = await refusal(accept(streamKey, 5_100));
    expect(error.code).toBe("stream_busy");
    expect(error.message).toContain("Stop the indexer");
    expect(await row(streamKey)).toMatchObject({ cursor: eventId(100), status: "gap" });
    expect(await audits(streamKey)).toEqual([]);

    await indexer.close();
    expect((await accept(streamKey, 5_100)).toLedger).toBe(5_100);
  });

  it("does not lock out another stream", async () => {
    const [busy, other] = [await stoppedStream(), await stoppedStream()];
    const indexer = new PostgresPageSink({
      prisma: db.prisma,
      databaseUrl: db.url,
      network: "testnet",
      handler: { handle: () => Promise.resolve() },
      logger: quiet,
      streamKey: busy,
      lockRetryMs: 20,
    });
    sinks.push(indexer);
    await indexer.resumeCursor(new AbortController().signal);
    expect((await accept(other, 5_100)).streamKey).toBe(other);
  });

  it("gives the lock back after it ran, and after it refused", async () => {
    const [refused, accepted] = [await stoppedStream({ status: "running" }), await stoppedStream()];
    await refusedWith("not_in_gap", accept(refused, 5_000));
    await accept(accepted, 5_000);
    for (const streamKey of [refused, accepted]) {
      const indexer = new PostgresPageSink({
        prisma: db.prisma,
        databaseUrl: db.url,
        network: "testnet",
        handler: { handle: () => Promise.resolve() },
        logger: quiet,
        streamKey,
        lockRetryMs: 20,
      });
      sinks.push(indexer);
      await expect(indexer.resumeCursor(AbortSignal.timeout(2_000))).resolves.toBeDefined();
    }
  });

  it("accepts a gap once: a second try finds the stream running again", async () => {
    const streamKey = await stoppedStream();
    await accept(streamKey, 5_100);
    await refusedWith("not_in_gap", accept(streamKey, 5_200));
    expect(await audits(streamKey)).toHaveLength(1);
  });

  it("two operators at once: one accepts, the other is refused, and one record exists", async () => {
    const streamKey = await stoppedStream();
    const results = await Promise.allSettled([accept(streamKey, 5_100, { operator: "ana" }), accept(streamKey, 5_300, { operator: "bruno" })]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((r) => r.status === "rejected");
    expect(rejected?.status === "rejected" && rejected.reason instanceof AcceptGapError && ["stream_busy", "not_in_gap"].includes(rejected.reason.code)).toBe(
      true,
    );
    expect(await audits(streamKey)).toHaveLength(1);
  });

  describe("the record of who accepted a loss", () => {
    it("cannot be edited, removed or truncated", async () => {
      const streamKey = await stoppedStream();
      await accept(streamKey, 5_100, { operator: "ana" });
      const edit = await failure(db.pool.query(`UPDATE gap_acceptances SET operator = 'someone else' WHERE stream_key = $1`, [streamKey]));
      expect(edit?.message).toContain("append-only");
      expect((await failure(db.pool.query(`DELETE FROM gap_acceptances WHERE stream_key = $1`, [streamKey])))?.message).toContain("append-only");
      expect((await failure(db.pool.query(`TRUNCATE gap_acceptances`)))?.message).toContain("append-only");
      expect((await audits(streamKey))[0]?.operator).toBe("ana");
    });

    it("survives the stream's own row", async () => {
      const streamKey = await stoppedStream();
      await accept(streamKey, 5_100);
      await db.pool.query(`DELETE FROM chain_cursors WHERE stream_key = $1`, [streamKey]);
      expect(await audits(streamKey)).toHaveLength(1);
    });

    it("refuses rows that make no sense, whoever inserts them", async () => {
      const insert = (overrides: Record<string, string>): Promise<unknown> => {
        const values = {
          from_ledger: "10",
          to_ledger: "20",
          ledgers_skipped: "10",
          cursor_before: `'${eventId(9)}'`,
          cursor_after: `'${endOfLedgerCursor(19)}'`,
          operator: "'ana'",
          os_user: "'root'",
          reason: "NULL",
          ...overrides,
        };
        return db.pool.query(
          `INSERT INTO gap_acceptances (id, stream_key, network, ${Object.keys(values).join(", ")}) VALUES (gen_random_uuid(), 'test:direct', 'testnet', ${Object.values(values).join(", ")})`,
        );
      };
      await insert({});
      expect((await failure(insert({ to_ledger: "10", ledgers_skipped: "0" })))?.constraint).toBe("gap_acceptances_ledgers");
      expect((await failure(insert({ ledgers_skipped: "9" })))?.constraint).toBe("gap_acceptances_ledgers");
      expect((await failure(insert({ from_ledger: "0", ledgers_skipped: "20" })))?.constraint).toBe("gap_acceptances_ledgers");
      expect((await failure(insert({ cursor_after: "'nope'" })))?.constraint).toBe("gap_acceptances_cursors");
      expect((await failure(insert({ operator: "'   '" })))?.constraint).toBe("gap_acceptances_operator");
      expect((await failure(insert({ os_user: "''" })))?.constraint).toBe("gap_acceptances_operator");
      expect((await failure(insert({ reason: "''" })))?.constraint).toBe("gap_acceptances_reason");
    });
  });
});
