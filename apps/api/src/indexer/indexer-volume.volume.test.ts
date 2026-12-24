import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import os from "node:os";
import { afterAll, describe, it } from "vitest";
import { createTestDatabase, shouldRunDatabaseTests, type TestDatabase } from "../database/test-database.js";
import { runVolume, seedVolumeWorld, type VolumeReport, type VolumeRun, type VolumeWorldSpec } from "../testing/indexer-volume.js";
import type { LoadMix } from "../testing/synthetic-load.js";

/**
 * QA-07: how much the in-process matcher can take. Run it with `npm run test:volume`; it takes minutes and prints the
 * report. Set `VOLUME_REPORT` to a file to keep the numbers as JSON (the files docs/research/measurements/qa-07-indexer-volume-run*.json
 * are the ones that docs/research/indexer-volume.md quotes).
 *
 * Every scenario has a database of its own, so what one run wrote cannot slow the next. The numbers belong to the machine
 * that produced them; the report records which, and none of it is a promise about another one.
 */

const WORLD: Omit<VolumeWorldSpec, "firstSeed"> = { tenants: 5, destinationsPerVault: 200 };
const NOTHING_BUT = (kind: keyof LoadMix): LoadMix => ({ confirmed: 0, unknownId: 0, plain: 0, noise: 0, [kind]: 1 });

interface Scenario {
  name: string;
  what: string;
  run: Omit<VolumeRun, "startLedger">;
}

const SCENARIOS: Scenario[] = [
  {
    name: "ignored-only",
    what: "Every event goes to a wallet that is not a vault: stored in raw_events, matched to nothing",
    run: { ledgers: 5, eventsPerLedger: 2_000, mix: NOTHING_BUT("noise") },
  },
  {
    name: "payments-only",
    what: "Every event is a payment for a known customer: a payment, a journal with two postings and a queued webhook each",
    run: { ledgers: 1, eventsPerLedger: 1_000, mix: NOTHING_BUT("confirmed") },
  },
  {
    name: "default-mix",
    what: "60% known customers, 5% unknown mux ids, 5% plain transfers to a vault, 30% other wallets; the page limit is the API's default",
    run: { ledgers: 2, eventsPerLedger: 1_500 },
  },
  { name: "page-100", what: "The same default mix with pages of 100 events", run: { ledgers: 1, eventsPerLedger: 1_000, pageLimit: 100 } },
  { name: "page-500", what: "The same default mix with pages of 500 events", run: { ledgers: 1, eventsPerLedger: 1_000, pageLimit: 500 } },
];

interface Result {
  name: string;
  what: string;
  run: Omit<VolumeRun, "startLedger">;
  report: VolumeReport;
}
interface Oversized {
  name: "oversized-page";
  what: string;
  pageLimit: number;
  events: number;
  outcome: "committed" | "rolled_back";
  elapsedMs: number;
  error?: string;
  /** Rows left in the database: after a rollback there are none, which is what makes the retry safe. */
  rawEventsAfter: number;
  paymentsAfter: number;
}

const results: Result[] = [];
let oversized: Oversized | undefined;
let firstSeed = 200_000;

async function withDatabase<T>(use: (db: TestDatabase) => Promise<T>): Promise<T> {
  const db = await createTestDatabase();
  try {
    return await use(db);
  } finally {
    await db.drop();
  }
}

describe.skipIf(!shouldRunDatabaseTests)("indexer volume (QA-07)", { tags: ["volume"] }, () => {
  afterAll(() => {
    const cpus = os.cpus();
    const document = {
      measuredAt: new Date().toISOString(),
      machine: {
        cpu: cpus[0]?.model ?? "unknown",
        cores: cpus.length,
        memoryGb: Math.round((os.totalmem() / 1024 ** 3) * 10) / 10,
        node: process.version,
        platform: `${os.platform()} ${os.release()}`,
      },
      world: WORLD,
      scenarios: results,
      oversized,
    };
    const text = `${JSON.stringify(document, (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value), 2)}\n`;
    const target = process.env["VOLUME_REPORT"];
    if (target !== undefined && target !== "") {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, text);
    }
    process.stdout.write(text);
  });

  it.each(SCENARIOS)(
    "$name: $what",
    async ({ name, what, run }) => {
      firstSeed += 10;
      const report = await withDatabase(async (db) => {
        const world = await seedVolumeWorld(db, { ...WORLD, firstSeed });
        return runVolume(db, world, { ...run, startLedger: 1_000 });
      });
      results.push({ name, what, run, report });
    },
    900_000,
  );

  it("oversized-page: one page of 10000 events with the default mix, past what the sink's transaction can do in its 60 seconds", async () => {
    firstSeed += 10;
    const pageLimit = 10_000;
    await withDatabase(async (db) => {
      const world = await seedVolumeWorld(db, { ...WORLD, firstSeed });
      const started = performance.now();
      let outcome: Oversized["outcome"] = "committed";
      let error: string | undefined;
      try {
        await runVolume(db, world, { ledgers: 1, eventsPerLedger: pageLimit, startLedger: 1_000, pageLimit });
      } catch (err) {
        outcome = "rolled_back";
        error = (err instanceof Error ? err.message : String(err)).split("\n").find((line) => line.includes("transaction")) ?? "failed";
      }
      const count = async (table: string): Promise<number> =>
        Number((await db.pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`)).rows[0]?.n ?? 0);
      oversized = {
        name: "oversized-page",
        what: "A page at the node's largest size (10000 events, about 7000 payments) with the default mix",
        pageLimit,
        events: pageLimit,
        outcome,
        elapsedMs: Math.round(performance.now() - started),
        ...(error === undefined ? {} : { error }),
        rawEventsAfter: await count("raw_events"),
        paymentsAfter: await count("payments"),
      };
    });
  }, 900_000);
});
