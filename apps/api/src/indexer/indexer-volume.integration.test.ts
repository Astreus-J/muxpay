import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, shouldRunDatabaseTests, type TestDatabase } from "../database/test-database.js";
import { customerBalance, unattributedBalance, vaultHoldings } from "../ledger/balances.js";
import { MAX_PAGE_EVENTS, runVolume, seedVolumeWorld, type VolumeWorld } from "../testing/indexer-volume.js";
import { mixCounts, DEFAULT_MIX } from "../testing/synthetic-load.js";

/**
 * The volume harness (QA-07) at a size that fits a normal test run: it must feed pages of thousands of events through
 * the real sink and matcher and book every one of them, because a measurement of a pipeline that quietly drops events
 * would be a measurement of nothing. The full-size run is `npm run test:volume`.
 */

let db: TestDatabase;
let world: VolumeWorld;

describe.skipIf(!shouldRunDatabaseTests)("the indexer volume harness", { tags: ["integration"] }, () => {
  beforeAll(async () => {
    db = await createTestDatabase();
    world = await seedVolumeWorld(db, { tenants: 2, destinationsPerVault: 40, firstSeed: 70_000 });
  }, 60_000);
  afterAll(async () => {
    if (db) await db.drop();
  });

  it("books every event of the mix, in pages of the size asked for, and reports what it did", async () => {
    const run = { ledgers: 3, eventsPerLedger: 100, startLedger: 1_000, pageLimit: 120 };
    const report = await runVolume(db, world, run);

    const perLedger = mixCounts(run.eventsPerLedger, DEFAULT_MIX);
    const payments = 3 * (perLedger.confirmed + perLedger.unknownId + perLedger.plain);
    expect(report.events).toBe(300);
    expect(report.pages).toBe(3); // 120, 120 and the 60 left, each page ending inside a ledger
    expect(report.stored).toEqual({
      rawEvents: 300,
      payments,
      confirmed: 3 * perLedger.confirmed,
      unattributed: 3 * (perLedger.unknownId + perLedger.plain),
      postings: 2 * payments, // two legs a payment
      webhookEvents: payments,
      webhookDeliveries: payments, // one subscribed endpoint a tenant
    });
    expect(report.eventsPerSecond).toBeGreaterThan(0);
    expect(report.queries).toBeGreaterThan(0);
    expect(report.dbMs).toBeGreaterThan(0);
    expect(report.nodeCpuMs).toBeGreaterThan(0);
    // The CPU of the pages, not of the process since it started: a few threads at most work while the sink does.
    expect(report.nodeCpuMs).toBeLessThan(report.elapsedMs * 3);
    expect(report.dbMs).toBeLessThanOrEqual(report.elapsedMs);
    expect(report.pageMs.max).toBeGreaterThanOrEqual(report.pageMs.median);
    expect(report.memoryMb.rssPeak).toBeGreaterThanOrEqual(report.memoryMb.rssAtStart);
  }, 120_000);

  it("does not count a payment that was never made: events for no vault are stored and nothing more", async () => {
    const before = await db.pool.query<{ n: string }>("SELECT count(*) AS n FROM payments");
    const report = await runVolume(db, world, {
      ledgers: 2,
      eventsPerLedger: 100,
      startLedger: 5_000,
      mix: { confirmed: 0, unknownId: 0, plain: 0, noise: 1 },
    });
    const after = await db.pool.query<{ n: string }>("SELECT count(*) AS n FROM payments");
    expect(after.rows[0]?.n).toBe(before.rows[0]?.n);
    expect(report.events).toBe(200);
  }, 120_000);

  it("counts the queries of the pages it timed and nothing before them, so the same work costs the same however it is paged", async () => {
    const noise = { confirmed: 0, unknownId: 0, plain: 0, noise: 1 };
    const two = await runVolume(db, world, { ledgers: 2, eventsPerLedger: 100, startLedger: 20_000, mix: noise, pageLimit: 100 });
    const four = await runVolume(db, world, { ledgers: 2, eventsPerLedger: 100, startLedger: 21_000, mix: noise, pageLimit: 50 });

    expect([two.pages, four.pages]).toEqual([2, 4]);
    expect(two.queries % two.pages).toBe(0);
    expect(four.queries / four.pages).toBe(two.queries / two.pages);
  }, 60_000);

  it("keeps the books of every vault equal to the payments it matched", async () => {
    for (const vault of world.vaults) {
      const { rows } = await db.pool.query<{ status: string; total: string }>(
        "SELECT status, sum(amount)::text AS total FROM payments WHERE vault_id = $1 GROUP BY status",
        [vault.vaultId],
      );
      const total = (status: string): bigint => BigInt(rows.find((row) => row.status === status)?.total ?? "0");
      expect(await vaultHoldings(db.prisma, vault.vaultId, world.assetId)).toBe(total("confirmed") + total("unattributed"));
      expect(await unattributedBalance(db.prisma, vault.vaultId, world.assetId)).toBe(total("unattributed"));
      const customers = await db.prisma.customer.findMany({ where: { tenantId: vault.tenantId }, select: { id: true } });
      let held = 0n;
      for (const customer of customers) held += await customerBalance(db.prisma, vault.tenantId, customer.id, world.assetId);
      expect(held).toBe(total("confirmed"));
    }
  }, 60_000);

  it.each([0, 1.5, MAX_PAGE_EVENTS + 1])("refuses a page limit of %s, which the node would refuse too", async (pageLimit) => {
    await expect(runVolume(db, world, { ledgers: 1, eventsPerLedger: 10, startLedger: 90_000, pageLimit })).rejects.toThrow(RangeError);
  });
});
