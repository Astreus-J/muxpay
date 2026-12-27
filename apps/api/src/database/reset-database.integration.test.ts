import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, fakeStrkey, fakeWasmHash, resetDatabase, shouldRunDatabaseTests, type TestDatabase } from "./test-database.js";

let db: TestDatabase;

describe.skipIf(!shouldRunDatabaseTests)("resetDatabase", { tags: ["integration"] }, () => {
  beforeAll(async () => {
    db = await createTestDatabase();
  }, 60_000);
  afterAll(async () => {
    if (db) await db.drop();
  });

  /** A tenant with a vault, an asset and one balanced journal: rows in the registry and in the append-only ledger. */
  async function populate(seed: number): Promise<void> {
    const tenant = await db.prisma.tenant.create({ data: { name: `t${seed}` } });
    const vault = await db.prisma.vault.create({
      data: { tenantId: tenant.id, network: "testnet", contractId: fakeStrkey("C", seed), wasmHash: fakeWasmHash(seed) },
    });
    const customer = await db.prisma.customer.create({ data: { tenantId: tenant.id } });
    const asset = await db.prisma.asset.create({ data: { network: "testnet", sacContractId: fakeStrkey("C", seed + 1_000), code: "MUXUSD", decimals: 7 } });
    const holdings = await db.prisma.account.create({ data: { tenantId: tenant.id, type: "vault_holdings", vaultId: vault.id, assetId: asset.id } });
    const owed = await db.prisma.account.create({ data: { tenantId: tenant.id, type: "customer", customerId: customer.id, assetId: asset.id } });
    await db.prisma.$transaction(async (tx) => {
      const journal = await tx.journal.create({ data: { tenantId: tenant.id, kind: "adjustment" } });
      await tx.posting.createMany({
        data: [
          { tenantId: tenant.id, journalId: journal.id, accountId: holdings.id, assetId: asset.id, amount: "10" },
          { tenantId: tenant.id, journalId: journal.id, accountId: owed.id, assetId: asset.id, amount: "-10" },
        ],
      });
    });
  }

  const firstValue = async (sql: string): Promise<number> => {
    const { rows } = await db.pool.query<{ value: number }>(sql);
    const [row] = rows;
    if (row === undefined) throw new Error(`no row from: ${sql}`);
    return row.value;
  };
  const count = (table: string): Promise<number> => firstValue(`SELECT COUNT(*)::int AS value FROM ${table}`);

  it("empties the registry and the append-only ledger, which refuses an ordinary TRUNCATE", async () => {
    await populate(1);
    await expect(db.pool.query("TRUNCATE postings")).rejects.toMatchObject({ code: "23000" });

    await resetDatabase(db);

    for (const table of ["tenants", "vaults", "customers", "assets", "accounts", "journals", "postings", "vault_mux_counters"])
      expect(await count(table), table).toBe(0);
  });

  it("keeps the schema and restarts the sequences, so every test sees the same ids", async () => {
    await populate(2);
    await resetDatabase(db);
    await populate(3);
    expect(await firstValue("SELECT MIN(id)::int AS value FROM postings")).toBe(1);
  });

  it("does not weaken the append-only guard for the connections used afterwards", async () => {
    await resetDatabase(db);
    await populate(4);
    await expect(db.pool.query("TRUNCATE postings")).rejects.toMatchObject({ code: "23000" });
  });
});
