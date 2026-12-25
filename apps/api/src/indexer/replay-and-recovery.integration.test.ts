import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PrismaPg } from "@prisma/adapter-pg";
import pg from "pg";
import type { GetEventsRequest, GetEventsResponse, RpcContractEvent } from "@muxpay/stellar";
import { PrismaClient } from "../generated/prisma/client.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestDatabase, resetDatabase, shouldRunDatabaseTests, type TestDatabase } from "../database/test-database.js";
import { accountAddress, contractAddress, eventIdAt, removalEvent, sacEvent } from "../testing/sac-events.js";
import { IndexerLoop, type EventPage, type EventSource, type IndexerLogger } from "./indexer-loop.js";
import { StreamLockLostError } from "./stream-errors.js";
import { PaymentMatcher } from "./payment-matcher.js";
import { PostgresPageSink, type PostgresPageSinkOptions } from "./postgres-page-sink.js";

/**
 * I-05: the proof that the indexer does nothing twice and leaves nothing half done (T-02, FR-14, NFR-02, NFR-07).
 *
 * Every scenario runs the real loop or the real sink, the real parser and matcher, the ledger and the outbox, against a
 * real Postgres; only the node is scripted. Each ends by comparing the whole picture of the database, not one table:
 * raw events, payments, vault movements, accounts, journals, postings, webhook events and deliveries, and the cursor.
 * The picture holds no generated id, so a run that was interrupted and resumed can be compared with a clean one.
 *
 * A crash is injected where one really happens, inside the transaction: a trigger on the table raises while the page
 * is being written, and in one case the backend is killed. No production code has a hook for it.
 */

let db: TestDatabase;
const quiet: IndexerLogger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };

// --- the world ---------------------------------------------------------------------------------------------

const uuid = (n: number): string => `00000000-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
const ID = { tenant: uuid(1), vault: uuid(2), asset: uuid(3), c1: uuid(4), c2: uuid(5), d1: uuid(6), d2: uuid(7), ep1: uuid(8), ep2: uuid(9) };
const SAC = contractAddress(1);
const VAULT = contractAddress(2);
const WALLET = contractAddress(3);

/** One tenant, one vault holding one asset, two customers with a destination each, and two subscribed endpoints. */
async function buildWorld(): Promise<void> {
  const p = db.prisma;
  await p.tenant.create({ data: { id: ID.tenant, name: "replay" } });
  await p.asset.create({ data: { id: ID.asset, network: "testnet", sacContractId: SAC, code: "MUXUSD", issuer: accountAddress(1), decimals: 7 } });
  await p.vault.create({ data: { id: ID.vault, tenantId: ID.tenant, network: "testnet", contractId: VAULT, wasmHash: "ab".repeat(32), status: "verified" } });
  await p.vaultAsset.create({ data: { vaultId: ID.vault, assetId: ID.asset } });
  await p.customer.create({ data: { id: ID.c1, tenantId: ID.tenant } });
  await p.customer.create({ data: { id: ID.c2, tenantId: ID.tenant } });
  await p.destination.create({ data: { id: ID.d1, tenantId: ID.tenant, customerId: ID.c1, vaultId: ID.vault, muxId: "7", wAddress: `W${"A".repeat(68)}` } });
  await p.destination.create({ data: { id: ID.d2, tenantId: ID.tenant, customerId: ID.c2, vaultId: ID.vault, muxId: "8", wAddress: `W${"B".repeat(68)}` } });
  for (const [id, events] of [
    [ID.ep1, ["payment.confirmed", "payment.unattributed"]],
    [ID.ep2, ["payment.confirmed"]],
  ] as const) {
    await p.webhookEndpoint.create({
      data: {
        id,
        tenantId: ID.tenant,
        url: `https://hooks.example.test/${id}`,
        events: [...events],
        secretCiphertext: new Uint8Array(40),
        secretKeyId: `k_${"0".repeat(16)}`,
      },
    });
  }
}

/** Ten events in four pages of three (the last of one): every kind the matcher knows, one of them two in a ledger. */
const SCRIPT: RpcContractEvent[] = [
  sacEvent({ sac: SAC, ledger: 100, to: VAULT, amount: 500n, muxId: 7n }), //                 confirmed, customer 1
  sacEvent({ sac: SAC, ledger: 100, index: 1, to: VAULT, amount: 300n, muxId: 8n }), //       confirmed, customer 2
  sacEvent({ sac: SAC, ledger: 101, to: VAULT, amount: 120n }), //                            unattributed: no mux id
  sacEvent({ sac: SAC, ledger: 102, to: VAULT, amount: 3n, muxId: 99n }), //                  unattributed: nobody has 99
  sacEvent({ sac: SAC, ledger: 103, to: VAULT, amount: 40n, muxId: 7n, kind: "mint" }), //    confirmed, a mint
  sacEvent({ sac: SAC, ledger: 104, to: WALLET, amount: 77n }), //                            ignored: not our vault
  removalEvent({ sac: SAC, ledger: 105, from: VAULT, amount: 25n, kind: "burn" }), //         a movement out of the vault
  sacEvent({ sac: SAC, ledger: 106, to: VAULT, amount: 1n, muxId: 8n }), //                   confirmed, customer 2
  sacEvent({ sac: SAC, ledger: 107, to: VAULT, amount: 0n, muxId: 7n }), //                   ignored: moved nothing
  sacEvent({ sac: SAC, ledger: 108, to: VAULT, amount: 9_000n, muxId: 7n }), //               confirmed, customer 1
];
const PAGE_SIZE = 3;
const pagesOf = (events: RpcContractEvent[], size = PAGE_SIZE): RpcContractEvent[][] => {
  const pages: RpcContractEvent[][] = [];
  for (let i = 0; i < events.length; i += size) pages.push(events.slice(i, i + size));
  return pages;
};
const LAST_ID = SCRIPT[SCRIPT.length - 1]?.id ?? "";

// --- driving the sink --------------------------------------------------------------------------------------

/** The sink as the loop uses it: the page carries the cursor it was read from and the one it ends at. */
class Feeder {
  readonly sink: PostgresPageSink;
  private cursor: string | null = null;
  private ready = false;

  constructor(
    readonly streamKey: string,
    readonly sacs: string[] = [SAC],
    prisma: PostgresPageSinkOptions["prisma"] = db.prisma,
  ) {
    this.sink = new PostgresPageSink({
      prisma,
      databaseUrl: db.url,
      network: "testnet",
      handler: new PaymentMatcher({ network: "testnet", logger: quiet }),
      logger: quiet,
      streamKey,
      lockRetryMs: 20,
    });
  }

  async page(events: RpcContractEvent[], options: { cursor?: string; previousCursor?: string | null } = {}): Promise<EventPage> {
    if (!this.ready) {
      this.cursor = await this.sink.resumeCursor(new AbortController().signal);
      this.ready = true;
    }
    return {
      events,
      cursor: options.cursor ?? events[events.length - 1]?.id ?? eventIdAt(1),
      previousCursor: options.previousCursor === undefined ? this.cursor : options.previousCursor,
      latestLedger: 1_000_000,
      oldestLedger: 2,
      contractIds: [...this.sacs].sort(),
    };
  }

  async accept(events: RpcContractEvent[], options: { cursor?: string; previousCursor?: string | null } = {}): Promise<void> {
    const page = await this.page(events, options);
    await this.sink.accept(page);
    this.cursor = page.cursor;
  }

  /** Where this feeder believes the stream is; a feeder whose page failed keeps asking from the same place. */
  reset(cursor: string | null): void {
    this.cursor = cursor;
  }

  close(): Promise<void> {
    return this.sink.close();
  }
}

const feeders: Feeder[] = [];
let streamNo = 0;
function feeder(streamKey = `test:replay-${++streamNo}`): Feeder {
  const made = new Feeder(streamKey);
  feeders.push(made);
  return made;
}

/** Applies the whole script, page by page. */
async function runScript(f: Feeder, events = SCRIPT): Promise<void> {
  for (const page of pagesOf(events)) await f.accept(page);
}

// --- the picture of the database --------------------------------------------------------------------------

type Rows = Record<string, unknown>[];
interface Picture {
  rawEvents: Rows;
  payments: Rows;
  movements: Rows;
  accounts: Rows;
  journals: Rows;
  postings: Rows;
  webhookEvents: Rows;
  deliveries: Rows;
  cursors: Rows;
}

const QUERIES: Record<keyof Picture, string> = {
  rawEvents: `SELECT event_id, ledger, tx_hash, contract_id, value FROM raw_events ORDER BY event_id`,
  payments: `SELECT event_id, status, amount::text, customer_id, destination_id, from_address, vault_id FROM payments ORDER BY event_id`,
  movements: `SELECT event_id, kind, amount::text, counterparty FROM vault_movements ORDER BY event_id`,
  accounts: `SELECT type, vault_id, customer_id, asset_id FROM accounts ORDER BY type, customer_id NULLS FIRST, vault_id NULLS FIRST`,
  journals: `SELECT j.kind, COALESCE(p.event_id, m.event_id) AS event_id
               FROM journals j LEFT JOIN payments p ON p.id = j.payment_id LEFT JOIN vault_movements m ON m.id = j.movement_id
              ORDER BY 2, 1`,
  postings: `SELECT COALESCE(p.event_id, m.event_id) AS event_id, j.kind, a.type, a.customer_id, po.amount::text
               FROM postings po
               JOIN journals j ON j.id = po.journal_id
               JOIN accounts a ON a.id = po.account_id
               LEFT JOIN payments p ON p.id = j.payment_id
               LEFT JOIN vault_movements m ON m.id = j.movement_id
              ORDER BY 1, 2, 3, 4 NULLS FIRST, 5`,
  webhookEvents: `SELECT we.type, p.event_id FROM webhook_events we LEFT JOIN payments p ON p.id = we.payment_id ORDER BY 2, 1`,
  deliveries: `SELECT p.event_id, we.type, wd.endpoint_id, wd.status
                 FROM webhook_deliveries wd
                 JOIN webhook_events we ON we.id = wd.event_id
                 LEFT JOIN payments p ON p.id = we.payment_id
                ORDER BY 1, 2, 3`,
  cursors: `SELECT stream_key, cursor, last_ledger, status FROM chain_cursors ORDER BY stream_key`,
};

async function picture(): Promise<Picture> {
  const out = {} as Picture;
  for (const key of Object.keys(QUERIES) as (keyof Picture)[]) out[key] = (await db.pool.query(QUERIES[key])).rows as Rows;
  return out;
}
const withoutCursors = (p: Picture): Omit<Picture, "cursors"> => {
  const rest: Partial<Picture> = { ...p };
  delete rest.cursors;
  return rest as Omit<Picture, "cursors">;
};
const sizes = (p: Picture): Record<keyof Picture, number> =>
  Object.fromEntries((Object.keys(p) as (keyof Picture)[]).map((key) => [key, p[key].length])) as Record<keyof Picture, number>;

/** What a clean run of the script leaves, computed once. Every scenario that ends "as if nothing happened" is held to it. */
let reference: Picture;
const REFERENCE_STREAM = "test:replay-reference";

const storedCursor = async (key: string): Promise<string | undefined> =>
  (await db.pool.query<{ cursor: string }>(`SELECT cursor FROM chain_cursors WHERE stream_key = $1`, [key])).rows[0]?.cursor;

async function fresh(): Promise<void> {
  await resetDatabase(db);
  await buildWorld();
}

// --- fault injection: a trigger that raises inside the transaction -------------------------------------------

async function injectFailure(table: string, when: "INSERT" | "INSERT OR UPDATE" = "INSERT"): Promise<void> {
  await db.pool.query(`CREATE OR REPLACE FUNCTION inject_crash() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'injected crash while writing %', TG_TABLE_NAME USING ERRCODE = 'XX000'; END $$`);
  await db.pool.query(`CREATE TRIGGER inject_crash BEFORE ${when} ON ${table} FOR EACH ROW EXECUTE FUNCTION inject_crash()`);
}
async function removeInjectedFailure(table: string): Promise<void> {
  await db.pool.query(`DROP TRIGGER IF EXISTS inject_crash ON ${table}`);
}

describe.skipIf(!shouldRunDatabaseTests)("replay and recovery of the indexer (I-05)", { tags: ["integration"] }, () => {
  beforeAll(async () => {
    db = await createTestDatabase();
    await fresh();
    const f = new Feeder(REFERENCE_STREAM);
    await runScript(f);
    await f.close();
    reference = await picture();
  }, 120_000);
  beforeEach(fresh);
  afterEach(async () => {
    for (const made of feeders.splice(0)) await made.close();
  });
  afterAll(async () => {
    if (db) await db.drop();
  });

  describe("the reference run", () => {
    it("books what the script says, so that 'the same as the reference' means something", () => {
      expect(sizes(reference)).toEqual({
        rawEvents: 10,
        payments: 7, // 4 confirmed + 2 unattributed + the mint; the wallet's transfer, the zero and the burn are not payments
        movements: 1,
        accounts: reference.accounts.length,
        journals: 8, // 7 payments + 1 movement
        postings: reference.postings.length,
        webhookEvents: 7,
        deliveries: 2 * 5 + 2, // 5 confirmed (both endpoints) + 2 unattributed (one endpoint)
        cursors: 1,
      });
      expect(reference.payments.map((r) => r["status"])).toEqual([
        "confirmed",
        "confirmed",
        "unattributed",
        "unattributed",
        "confirmed",
        "confirmed",
        "confirmed",
      ]);
      expect(reference.postings.length).toBeGreaterThan(0);
      expect(reference.cursors[0]).toMatchObject({ stream_key: REFERENCE_STREAM, cursor: LAST_ID });
    });

    it("is the same on every run: the picture holds no generated value", async () => {
      await resetDatabase(db);
      await buildWorld();
      const f = feeder(REFERENCE_STREAM);
      await runScript(f);
      expect(await picture()).toEqual(reference);
    });
  });

  describe("a page that comes again", () => {
    it("adds nothing when each page is delivered a second time, right after the first", async () => {
      const f = feeder(REFERENCE_STREAM);
      for (const events of pagesOf(SCRIPT)) {
        await f.accept(events);
        const after = await picture();
        await f.accept(events, { previousCursor: events[events.length - 1]?.id ?? null }); // the node sent the same page again
        expect(await picture()).toEqual(after);
      }
      expect(await picture()).toEqual(reference);
    });

    it("adds nothing when the whole script is delivered again after it finished", async () => {
      const f = feeder(REFERENCE_STREAM);
      await runScript(f);
      for (const events of pagesOf(SCRIPT)) await f.accept(events, { previousCursor: LAST_ID, cursor: LAST_ID });
      expect(await picture()).toEqual(reference);
    });

    it("adds nothing when the same events come in pages cut differently", async () => {
      const f = feeder(REFERENCE_STREAM);
      await runScript(f);
      for (const size of [1, 2, 4, 10]) for (const events of pagesOf(SCRIPT, size)) await f.accept(events, { previousCursor: LAST_ID, cursor: LAST_ID });
      expect(await picture()).toEqual(reference);
    });
  });

  describe("pages that overlap", () => {
    it("books each event once when every page repeats the last two events of the one before", async () => {
      const f = feeder(REFERENCE_STREAM);
      let cursor: string | null = null;
      for (let end = 3; ; end = Math.min(end + 3, SCRIPT.length)) {
        const events = SCRIPT.slice(Math.max(0, end - 5), end); // three new events and two that were already applied
        await f.accept(events, { previousCursor: cursor });
        cursor = events[events.length - 1]?.id ?? null;
        if (end === SCRIPT.length) break;
      }
      expect(await picture()).toEqual(reference);
    });

    it("books each event once when a page starts in the middle of the previous one", async () => {
      const f = feeder(REFERENCE_STREAM);
      await f.accept(SCRIPT.slice(0, 6));
      await f.accept(SCRIPT.slice(3, 10));
      expect(await picture()).toEqual(reference);
    });
  });

  describe("a crash inside the transaction", () => {
    // [table, the page that crashes]. Page 0 is the first of the script; page 2 holds the burn, the only vault movement.
    const POINTS: [string, number][] = [
      ["raw_events", 0],
      ["payments", 0],
      ["accounts", 0],
      ["journals", 0],
      ["postings", 0],
      ["webhook_events", 0],
      ["webhook_deliveries", 0],
      ["vault_movements", 2],
      ["journals", 2],
      ["postings", 2],
    ];
    it.each(POINTS)("while writing %s of page %i: nothing of the page stays, and the page then applies as if it never failed", async (table, index) => {
      const f = feeder(REFERENCE_STREAM);
      const pages = pagesOf(SCRIPT);
      for (const events of pages.slice(0, index)) await f.accept(events);
      const before = await picture();

      await injectFailure(table);
      await expect(f.accept(pages[index] ?? [])).rejects.toThrow(/injected crash/);
      await removeInjectedFailure(table);
      expect(await picture()).toEqual(before); // zero partial effect: not a row in any table, not the cursor

      for (const events of pages.slice(index)) await f.accept(events);
      expect(await picture()).toEqual(reference);
    });

    it.each([0, 3])("while moving the cursor of page %i: the events, payments and notifications of the page are undone with it", async (index) => {
      const f = feeder(REFERENCE_STREAM);
      const pages = pagesOf(SCRIPT);
      for (const events of pages.slice(0, index)) await f.accept(events);
      const before = await picture();

      await injectFailure("chain_cursors", "INSERT OR UPDATE");
      await expect(f.accept(pages[index] ?? [])).rejects.toThrow(/injected crash/);
      await removeInjectedFailure("chain_cursors");
      expect(await picture()).toEqual(before);

      for (const events of pages.slice(index)) await f.accept(events);
      expect(await picture()).toEqual(reference);
    });

    it("a crash on every page in turn, each retried once, ends in the reference picture", async () => {
      const f = feeder(REFERENCE_STREAM);
      for (const [index, events] of pagesOf(SCRIPT).entries()) {
        const before = await picture();
        const table = ["raw_events", "payments", "postings", "chain_cursors"][index % 4] ?? "payments";
        await injectFailure(table, table === "chain_cursors" ? "INSERT OR UPDATE" : "INSERT");
        await expect(f.accept(events)).rejects.toThrow(/injected crash/);
        await removeInjectedFailure(table);
        expect(await picture()).toEqual(before);
        await f.accept(events);
      }
      expect(await picture()).toEqual(reference);
    });

    it("a backend killed in the middle of the transaction leaves nothing, and the page applies afterwards", async () => {
      // The page goes through a pool of its own, so that the server ending one of its connections is reported to a listener
      // here and not to the pool of the other tests.
      const pool = new pg.Pool({ connectionString: db.url, max: 5 });
      pool.on("error", () => undefined);
      const doomed = new PrismaClient({ adapter: new PrismaPg(pool) });
      const f = new Feeder(REFERENCE_STREAM, [SAC], doomed);
      feeders.push(f);
      const pages = pagesOf(SCRIPT);
      await f.accept(pages[0] ?? []);
      const before = await picture();

      // The page stalls inside the transaction, after its raw events and payments are written and before its postings.
      await db.pool.query(`CREATE OR REPLACE FUNCTION stall() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(2); RETURN NEW; END $$`);
      await db.pool.query(`CREATE TRIGGER stall BEFORE INSERT ON postings FOR EACH ROW EXECUTE FUNCTION stall()`);
      const attempt = f.accept(pages[1] ?? []);
      const outcome = attempt.then(
        () => "applied",
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      );
      let killed = 0;
      for (let tries = 0; tries < 100 && killed === 0; tries++) {
        const { rows } = await db.pool.query<{ killed: boolean }>(
          `SELECT pg_terminate_backend(pid) AS killed FROM pg_stat_activity WHERE wait_event = 'PgSleep' AND datname = current_database() AND pid <> pg_backend_pid()`,
        );
        killed = rows.filter((r) => r.killed).length;
        if (killed === 0) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(killed).toBeGreaterThan(0);
      expect(await outcome).not.toBe("applied");
      await db.pool.query(`DROP TRIGGER stall ON postings`);
      expect(await picture()).toEqual(before);

      f.reset(pages[0]?.[pages[0].length - 1]?.id ?? null);
      for (const events of pages.slice(1)) await f.accept(events);
      expect(await picture()).toEqual(reference);
      await doomed.$disconnect();
      await pool.end().catch(() => undefined);
    }, 30_000);
  });

  describe("two indexers at once", () => {
    it("on one stream, the same page sent by both at the same moment is applied once; the one without the stream lock is refused", async () => {
      const key = "test:replay-race";
      const a = feeder(key);
      const b = feeder(key);
      const pages = pagesOf(SCRIPT);
      const page = await a.page(pages[0] ?? []); // only `a` takes the lock; `b` skips it, as a second indexer would if the lock failed
      const results = await Promise.allSettled([a.sink.accept(page), b.sink.accept(page)]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const refused = results.find((r) => r.status === "rejected");
      expect(refused?.status === "rejected" ? refused.reason : undefined).toBeInstanceOf(StreamLockLostError);

      a.reset(pages[0]?.[pages[0].length - 1]?.id ?? null);
      for (const events of pages.slice(1)) await a.accept(events);
      expect(withoutCursors(await picture())).toEqual(withoutCursors(reference));
    });

    it("on two streams that read the same events at the same moment, the books are those of one", async () => {
      // Not a configuration the product allows (one stream per network, and the lock): the check is that the database
      // alone, with no lock and no shared cursor, still cannot double anything.
      const a = feeder("test:replay-twin-a");
      const b = feeder("test:replay-twin-b");
      await Promise.all([runScript(a), runScript(b)]);
      expect(withoutCursors(await picture())).toEqual(withoutCursors(reference));
    });

    it("the second real loop waits for the first, takes over from its cursor and repeats nothing", async () => {
      const node = new ScriptedNode(SCRIPT);
      const key = "test:replay-loops";
      const first = loop(key, node);
      await until(async () => (await storedCursor(key)) !== undefined, "the first loop to store a page");
      const second = loop(key, node); // the first holds the stream lock: this one stands by
      await until(async () => (await storedCursor(key)) === LAST_ID, "the stream to reach the last event");
      await first.stop();
      await second.stop();
      expect(withoutCursors(await picture())).toEqual(withoutCursors(reference));
    });
  });

  describe("a restart in the middle of the stream", () => {
    it("a loop stopped after some pages and a new one started from the stored cursor end in the reference picture", async () => {
      const node = new ScriptedNode(SCRIPT);
      const key = "test:replay-restart";
      const first = loop(key, node);
      await until(async () => ((await storedCursor(key)) ?? "") >= (pagesOf(SCRIPT)[1]?.[2]?.id ?? ""), "the first loop to pass its second page");
      await first.stop();
      const midway = await storedCursor(key);
      expect(midway).toBeDefined();
      expect(midway === LAST_ID).toBe(false);

      node.requests.length = 0;
      const second = loop(key, node);
      await until(async () => (await storedCursor(key)) === LAST_ID, "the second loop to reach the last event");
      await second.stop();
      expect(node.requests[0]).toMatchObject({ cursor: midway }); // it asked from where the first stopped, not from the start
      expect(withoutCursors(await picture())).toEqual(withoutCursors(reference));
    });

    it("a node that fails and a matcher that fails along the way change nothing in the end", async () => {
      const node = new ScriptedNode(SCRIPT);
      node.faults = 3;
      const key = "test:replay-faults";
      // The first two notifications to be written fail; a sequence is not rolled back, so the third attempt goes through.
      await db.pool.query(`DROP SEQUENCE IF EXISTS crash_count`);
      await db.pool.query(`CREATE SEQUENCE crash_count`);
      await db.pool.query(`CREATE OR REPLACE FUNCTION inject_crash() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF nextval('crash_count') <= 2 THEN RAISE EXCEPTION 'injected crash while writing %', TG_TABLE_NAME USING ERRCODE = 'XX000'; END IF; RETURN NEW; END $$`);
      await db.pool.query(`CREATE TRIGGER inject_crash BEFORE INSERT ON webhook_events FOR EACH ROW EXECUTE FUNCTION inject_crash()`);
      const run = loop(key, node);
      await until(async () => (await storedCursor(key)) === LAST_ID, "the stream to reach the last event", 15_000).catch(async (error: unknown) => {
        await db.pool.query(`DROP TRIGGER IF EXISTS inject_crash ON webhook_events`);
        throw error;
      });
      await db.pool.query(`DROP TRIGGER IF EXISTS inject_crash ON webhook_events`);
      expect(Number((await db.pool.query<{ last_value: string }>(`SELECT last_value FROM crash_count`)).rows[0]?.last_value)).toBeGreaterThanOrEqual(3); // both injected crashes were hit
      await db.pool.query(`DROP SEQUENCE crash_count`);
      await run.stop();
      expect(withoutCursors(await picture())).toEqual(withoutCursors(reference));
    }, 30_000);
  });

  describe("a replay of everything", () => {
    it("with the cursor gone, the loop reads the whole range again and the picture does not change", async () => {
      const node = new ScriptedNode(SCRIPT);
      const key = "test:replay-from-scratch";
      const first = loop(key, node);
      await until(async () => (await storedCursor(key)) === LAST_ID, "the stream to reach the last event");
      await first.stop();
      const done = await picture();

      await db.pool.query(`DELETE FROM chain_cursors WHERE stream_key = $1`, [key]);
      node.requests.length = 0;
      const again = loop(key, node);
      await until(async () => (await storedCursor(key)) === LAST_ID, "the replay to reach the last event");
      await again.stop();

      expect(node.requests.length).toBeGreaterThan(0);
      expect(await picture()).toEqual(done);
      expect(withoutCursors(await picture())).toEqual(withoutCursors(reference));
    });

    it("with the cursor moved back to every point of the range in turn, the picture does not change", async () => {
      const f = feeder("test:replay-rewind");
      await runScript(f);
      const done = await picture();
      for (const point of SCRIPT.map((e) => e.id)) {
        await db.pool.query(`UPDATE chain_cursors SET cursor = $2, last_ledger = $3 WHERE stream_key = $1`, [
          "test:replay-rewind",
          point,
          Number(BigInt(point.slice(0, 19)) >> 32n),
        ]);
        f.reset(point);
        for (const events of pagesOf(SCRIPT.slice(SCRIPT.findIndex((e) => e.id === point) + 1))) await f.accept(events);
        // The events from the cursor on were all stored before: the page that ends at the last event moves the cursor there again.
        await db.pool.query(`UPDATE chain_cursors SET cursor = $2, last_ledger = $3 WHERE stream_key = $1`, ["test:replay-rewind", LAST_ID, 108]);
        f.reset(LAST_ID);
        expect(await picture()).toEqual(done);
      }
    });
  });

  describe("events recorded from the real testnet", () => {
    const readFixture = <T>(name: string): T =>
      JSON.parse(readFileSync(fileURLToPath(new URL(`../../../../packages/stellar/fixtures/${name}`, import.meta.url)), "utf8")) as T;
    interface Recorded {
      txHash: string;
      ledger: number;
      sacContractId: string;
      vaultContractId?: string;
      destinationW: string;
      event: { id: string; ledgerClosedAt: string; topicXdr: string[]; valueXdr: string };
    }
    const asRpc = (r: Recorded): RpcContractEvent => ({
      id: r.event.id,
      type: "contract",
      ledger: r.ledger,
      ledgerClosedAt: r.event.ledgerClosedAt,
      contractId: r.sacContractId,
      txHash: r.txHash,
      topic: r.event.topicXdr,
      value: r.event.valueXdr,
    });

    it("the R-01 payment, and the E-02 edge cases, are booked once and a replay of all of them adds nothing", async () => {
      const cap84 = readFixture<Recorded & { muxId: string }>("cap84-sac-transfer-event.json");
      const edge = ["id-zero", "id-u64-max", "undeployed", "mint"].map((name) => readFixture<Recorded>(`r02/${name}.json`));
      const recorded = [cap84, ...edge].sort((a, b) => a.event.id.localeCompare(b.event.id));
      const sac = cap84.sacContractId;
      const vault = cap84.vaultContractId ?? "";

      await resetDatabase(db);
      const p = db.prisma;
      await p.tenant.create({ data: { id: ID.tenant, name: "recorded" } });
      await p.asset.create({
        data: {
          id: ID.asset,
          network: "testnet",
          sacContractId: sac,
          code: "MUXUSD",
          issuer: "GCQYJYGHWE67K5YODSVHRWF45NQLO45KFXXJGXWFKFMUZ4ESQW7BTE6M",
          decimals: 7,
        },
      });
      await p.vault.create({
        data: {
          id: ID.vault,
          tenantId: ID.tenant,
          network: "testnet",
          contractId: vault,
          wasmHash: "3d10b58a7fece8c7ae4c5c3592cb8a662b6ee3e4b14614a8571ccea02472a1eb",
          status: "verified",
        },
      });
      await p.vaultAsset.create({ data: { vaultId: ID.vault, assetId: ID.asset } });
      await p.customer.create({ data: { id: ID.c1, tenantId: ID.tenant } });
      await p.destination.create({
        data: { id: ID.d1, tenantId: ID.tenant, customerId: ID.c1, vaultId: ID.vault, muxId: cap84.muxId, wAddress: cap84.destinationW },
      });

      const events = recorded.map(asRpc);
      const lastRecordedId = events[events.length - 1]?.id ?? "";
      const f = new Feeder("test:replay-recorded", [sac]);
      feeders.push(f);
      for (const event of events) await f.accept([event]);
      const done = await picture();

      // Of the five: the R-01 payment is the customer's; ids 0 and 2^64-1 and the mint to id 1002 have no destination;
      // the transfer to a contract that is not the vault is not ours.
      expect(done.payments.map((r) => [r["status"], r["amount"]])).toEqual(expect.arrayContaining([["confirmed", "250000000"]]));
      expect(done.payments).toHaveLength(4);
      expect(done.payments.filter((r) => r["status"] === "unattributed")).toHaveLength(3);
      expect(done.rawEvents).toHaveLength(5);

      for (let round = 0; round < 3; round++) for (const event of events) await f.accept([event], { previousCursor: lastRecordedId, cursor: lastRecordedId });
      expect(await picture()).toEqual(done);
    });
  });
});

// --- the scripted node and the real loop ---------------------------------------------------------------

/** A node holding a fixed list of events; it answers `getEvents` for a cursor or a start ledger, in pages of the limit asked. */
class ScriptedNode implements EventSource {
  readonly requests: GetEventsRequest[] = [];
  /** How many of the next calls answer with an error before the node behaves. */
  faults = 0;
  constructor(private readonly events: RpcContractEvent[]) {}

  getHealth(): Promise<{ status: string; latestLedger: number; oldestLedger: number; ledgerRetentionWindow: number }> {
    return Promise.resolve({ status: "healthy", latestLedger: 1_000, oldestLedger: 2, ledgerRetentionWindow: 998 });
  }

  getEvents(request: GetEventsRequest): Promise<GetEventsResponse> {
    this.requests.push(request);
    if (this.faults > 0) {
      this.faults -= 1;
      return Promise.reject(new Error("node unavailable"));
    }
    const after = request.cursor;
    const from = request.startLedger ?? 0;
    const matching = this.events.filter((e) => (after !== undefined ? e.id > after : e.ledger >= from));
    const page = matching.slice(0, request.limit ?? PAGE_SIZE);
    const cursor = page[page.length - 1]?.id ?? after ?? eventIdAt(request.startLedger ?? 2);
    return Promise.resolve({ events: page, cursor, latestLedger: 1_000, oldestLedger: 2 });
  }
}

interface RunningLoop {
  stop(): Promise<void>;
}
const loops: { loop: IndexerLoop; sink: PostgresPageSink; running: Promise<void> }[] = [];

/** The real loop with the real sink and matcher, started; it runs until stopped. */
function loop(streamKey: string, node: ScriptedNode): RunningLoop {
  const sink = new PostgresPageSink({
    prisma: db.prisma,
    databaseUrl: db.url,
    network: "testnet",
    handler: new PaymentMatcher({ network: "testnet", logger: quiet }),
    logger: quiet,
    streamKey,
    lockRetryMs: 20,
  });
  const indexer = new IndexerLoop(
    node,
    { listSacContractIds: () => Promise.resolve([SAC]) },
    sink,
    { pageLimit: PAGE_SIZE, pollIntervalMs: 20, startLedger: 2, errorBackoff: { baseMs: 10, maxMs: 20 } },
    quiet,
  );
  const running = indexer.run();
  running.catch(() => undefined);
  const entry = { loop: indexer, sink, running };
  loops.push(entry);
  return {
    stop: async () => {
      await indexer.stop();
      await running.catch(() => undefined);
      await sink.close();
    },
  };
}

afterEach(async () => {
  for (const entry of loops.splice(0)) {
    await entry.loop.stop();
    await entry.running.catch(() => undefined);
    await entry.sink.close();
  }
});

async function until(condition: () => boolean | Promise<boolean>, what: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
