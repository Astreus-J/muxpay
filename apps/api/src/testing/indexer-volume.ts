import { randomUUID } from "node:crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { fakeStrkey, fakeWasmHash, type TestDatabase } from "../database/test-database.js";
import { PrismaClient } from "../generated/prisma/client.js";
import { PaymentMatcher } from "../indexer/payment-matcher.js";
import { PostgresPageSink } from "../indexer/postgres-page-sink.js";
import type { EventPage, IndexerLogger } from "../indexer/indexer-loop.js";
import { accountAddress, contractAddress } from "./sac-events.js";
import { syntheticLedger, type LoadMix, type LoadVault, type SyntheticLoadSpec } from "./synthetic-load.js";

/**
 * The volume measurement of the indexer (QA-07): synthetic ledgers go through the real sink and the real matcher
 * against a real Postgres, the way a page from the node would, and the run reports what it cost.
 *
 * What is measured is the work after the node: storing the raw events, matching, booking the ledger, queuing the
 * webhooks and moving the cursor, one transaction per page. Getting the events from the node is not in it, and neither is
 * the making of the events, which happens between pages and is not timed.
 */

/** The most events one page of the node can hold (VF-27). */
export const MAX_PAGE_EVENTS = 10_000;
/** What `INDEXER_PAGE_LIMIT` is when nobody sets it (`common/config.ts`). */
export const DEFAULT_PAGE_LIMIT = 1_000;

export interface VolumeWorldSpec {
  /** One vault per tenant. */
  tenants: number;
  /** Destinations (customers with a `W...` address) of every vault. */
  destinationsPerVault: number;
  /** Seed that keeps the addresses of this world apart from every other world in the database. */
  firstSeed: number;
}

export interface VolumeWorld {
  sac: string;
  assetId: string;
  vaults: (LoadVault & { tenantId: string; vaultId: string })[];
  destinations: number;
}

/** Rows in bulk: a world of thousands of destinations must not take longer to make than to measure. */
export async function seedVolumeWorld(db: TestDatabase, spec: VolumeWorldSpec): Promise<VolumeWorld> {
  const sac = contractAddress(spec.firstSeed);
  const asset = await db.prisma.asset.create({
    data: { network: "testnet", sacContractId: sac, code: "MUXUSD", issuer: accountAddress(spec.firstSeed), decimals: 7 },
  });
  const vaults: VolumeWorld["vaults"] = [];
  let destinationSeed = spec.firstSeed * 1_000;
  for (let t = 0; t < spec.tenants; t += 1) {
    const seed = spec.firstSeed + 1 + t;
    const tenant = await db.prisma.tenant.create({ data: { name: `volume-${spec.firstSeed}-${t}` } });
    const contractId = contractAddress(seed);
    const vault = await db.prisma.vault.create({
      data: { tenantId: tenant.id, network: "testnet", contractId, wasmHash: fakeWasmHash(seed), status: "verified" },
    });
    await db.prisma.vaultAsset.create({ data: { vaultId: vault.id, assetId: asset.id } });
    await db.prisma.webhookEndpoint.create({
      data: {
        tenantId: tenant.id,
        url: `https://hooks.example.test/volume/${seed}`,
        events: ["payment.confirmed", "payment.unattributed"],
        secretCiphertext: new Uint8Array(40),
        secretKeyId: `k_${"0".repeat(16)}`,
      },
    });
    const customerIds = Array.from({ length: spec.destinationsPerVault }, () => randomUUID());
    await db.prisma.customer.createMany({ data: customerIds.map((id) => ({ id, tenantId: tenant.id })) });
    const muxIds = customerIds.map((_, i) => BigInt(i + 1));
    await db.prisma.destination.createMany({
      data: customerIds.map((customerId, i) => ({
        tenantId: tenant.id,
        customerId,
        vaultId: vault.id,
        muxId: String(i + 1),
        wAddress: fakeStrkey("W", (destinationSeed += 1)),
      })),
    });
    vaults.push({ tenantId: tenant.id, vaultId: vault.id, contractId, muxIds });
  }
  return { sac, assetId: asset.id, vaults, destinations: spec.tenants * spec.destinationsPerVault };
}

export interface VolumeRun {
  ledgers: number;
  eventsPerLedger: number;
  /** The first ledger. Event ids are unique per database, so two runs in one database need ranges of their own. */
  startLedger: number;
  mix?: LoadMix;
  seed?: number;
  /** Events per page, like `INDEXER_PAGE_LIMIT` (1000 by default in the API, 10000 at most). A page may end inside a ledger, as the node's pages do. */
  pageLimit?: number;
}

export interface VolumeReport {
  events: number;
  ledgers: number;
  eventsPerLedger: number;
  pages: number;
  pageLimit: number;
  /** What the sink did with them, read back from the database. */
  stored: { rawEvents: number; payments: number; confirmed: number; unattributed: number; postings: number; webhookEvents: number; webhookDeliveries: number };
  /** Milliseconds spent inside `PostgresPageSink.accept`, summed over the pages. The making of the events is not in it. */
  elapsedMs: number;
  eventsPerSecond: number;
  /** Milliseconds the queries took, as Prisma reports them, summed; the rest of `elapsedMs` is the work in Node. */
  dbMs: number;
  dbShare: number;
  queries: number;
  /** CPU of the Node process (user and system) inside `accept`, the making of the events left out; the database server's CPU is not part of it. */
  nodeCpuMs: number;
  pageMs: { median: number; p95: number; max: number };
  memoryMb: { rssAtStart: number; rssPeak: number; heapPeak: number };
}

const silent: IndexerLogger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
const mb = (bytes: number): number => Math.round((bytes / 1024 / 1024) * 10) / 10;
const quantile = (sorted: number[], q: number): number => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
const round = (value: number): number => Math.round(value * 10) / 10;

/** The median, the 95th percentile and the slowest of the page times, in milliseconds. */
export function summarizePages(pageTimes: number[]): VolumeReport["pageMs"] {
  const sorted = [...pageTimes].sort((x, y) => x - y);
  return { median: round(quantile(sorted, 0.5)), p95: round(quantile(sorted, 0.95)), max: round(sorted[sorted.length - 1] ?? 0) };
}

/** Counts of what a run wrote, read after it with the owner's role, so row-level security does not hide any. */
async function stored(db: TestDatabase, vaultIds: string[]): Promise<VolumeReport["stored"]> {
  const one = async (sql: string, params: unknown[] = []): Promise<number> => Number((await db.pool.query<{ n: string }>(sql, params)).rows[0]?.n ?? 0);
  return {
    rawEvents: await one("SELECT count(*) AS n FROM raw_events"),
    payments: await one("SELECT count(*) AS n FROM payments WHERE vault_id = ANY($1::uuid[])", [vaultIds]),
    confirmed: await one("SELECT count(*) AS n FROM payments WHERE vault_id = ANY($1::uuid[]) AND status = 'confirmed'", [vaultIds]),
    unattributed: await one("SELECT count(*) AS n FROM payments WHERE vault_id = ANY($1::uuid[]) AND status = 'unattributed'", [vaultIds]),
    postings: await one(
      "SELECT count(*) AS n FROM postings p JOIN journals j ON j.id = p.journal_id JOIN payments pay ON pay.id = j.payment_id WHERE pay.vault_id = ANY($1::uuid[])",
      [vaultIds],
    ),
    webhookEvents: await one("SELECT count(*) AS n FROM webhook_events"),
    webhookDeliveries: await one("SELECT count(*) AS n FROM webhook_deliveries"),
  };
}

/** Feeds the ledgers of `run` through the sink page by page and reports what it cost. */
export async function runVolume(db: TestDatabase, world: VolumeWorld, run: VolumeRun): Promise<VolumeReport> {
  const pageLimit = run.pageLimit ?? DEFAULT_PAGE_LIMIT;
  if (!Number.isSafeInteger(pageLimit) || pageLimit < 1 || pageLimit > MAX_PAGE_EVENTS)
    throw new RangeError(`The page limit is a whole number from 1 to ${MAX_PAGE_EVENTS}.`);
  const spec: SyntheticLoadSpec = {
    sac: world.sac,
    vaults: world.vaults,
    startLedger: run.startLedger,
    ledgers: run.ledgers,
    eventsPerLedger: run.eventsPerLedger,
  };
  if (run.mix !== undefined) spec.mix = run.mix;
  if (run.seed !== undefined) spec.seed = run.seed;

  let queries = 0;
  let dbMs = 0;
  const measured = new PrismaClient({ adapter: new PrismaPg({ connectionString: db.url }), log: [{ emit: "event", level: "query" }] });
  (measured as unknown as { $on(event: "query", listener: (event: { duration: number }) => void): void }).$on("query", (event) => {
    queries += 1;
    dbMs += event.duration;
  });
  const sink = new PostgresPageSink({
    prisma: measured,
    databaseUrl: db.url,
    network: "testnet",
    handler: new PaymentMatcher({ network: "testnet", logger: silent }),
    logger: silent,
    streamKey: `volume:${run.startLedger}`,
    lockRetryMs: 20,
  });
  const pageTimes: number[] = [];
  let events = 0;
  let rssPeak = 0;
  let heapPeak = 0;
  const sample = (): void => {
    const usage = process.memoryUsage();
    rssPeak = Math.max(rssPeak, usage.rss);
    heapPeak = Math.max(heapPeak, usage.heapUsed);
  };
  try {
    let cursor = await sink.resumeCursor(new AbortController().signal);
    // The connection and the first plans are paid for before the clock starts, as a running indexer has paid them long ago.
    await measured.$queryRaw`SELECT 1`;
    queries = 0;
    dbMs = 0;
    const rssAtStart = process.memoryUsage().rss;
    const sampler = setInterval(sample, 20);
    let cpuMs = 0;
    const waiting: ReturnType<typeof syntheticLedger> = [];
    const flush = async (count: number): Promise<void> => {
      const pageEvents = waiting.splice(0, count);
      const last = pageEvents[pageEvents.length - 1];
      if (last === undefined) return;
      const page: EventPage = {
        events: pageEvents,
        cursor: last.id,
        previousCursor: cursor,
        latestLedger: 100_000_000,
        oldestLedger: 2,
        contractIds: [world.sac],
      };
      const cpuStart = process.cpuUsage();
      const started = performance.now();
      await sink.accept(page);
      pageTimes.push(performance.now() - started);
      const used = process.cpuUsage(cpuStart);
      cpuMs += (used.user + used.system) / 1000;
      sample();
      cursor = page.cursor;
      events += pageEvents.length;
    };
    try {
      for (let offset = 0; offset < run.ledgers; offset += 1) {
        // Made between pages and not timed; no more than a page and a ledger of events are held at a time.
        waiting.push(...syntheticLedger(spec, offset));
        while (waiting.length >= pageLimit) await flush(pageLimit);
      }
      await flush(waiting.length);
    } finally {
      clearInterval(sampler);
    }
    const elapsedMs = pageTimes.reduce((sum, ms) => sum + ms, 0);
    return {
      events,
      ledgers: run.ledgers,
      eventsPerLedger: run.eventsPerLedger,
      pages: pageTimes.length,
      pageLimit,
      stored: await stored(
        db,
        world.vaults.map((vault) => vault.vaultId),
      ),
      elapsedMs: round(elapsedMs),
      eventsPerSecond: Math.round(events / (elapsedMs / 1000)),
      dbMs: round(dbMs),
      dbShare: Math.round((dbMs / elapsedMs) * 1000) / 1000,
      queries,
      nodeCpuMs: round(cpuMs),
      pageMs: summarizePages(pageTimes),
      memoryMb: { rssAtStart: mb(rssAtStart), rssPeak: mb(rssPeak), heapPeak: mb(heapPeak) },
    };
  } finally {
    await sink.close();
    await measured.$disconnect();
  }
}
