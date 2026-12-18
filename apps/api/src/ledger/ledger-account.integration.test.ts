import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, fakeStrkey, fakeWasmHash, shouldRunDatabaseTests, type TestDatabase } from "../database/test-database.js";
import { ensureAccount } from "./ledger-account.js";

let db: TestDatabase;
let tenantId: string;
let vaultId: string;
let customerId: string;
let assetId: string;

beforeAll(async () => {
  if (!shouldRunDatabaseTests) return;
  db = await createTestDatabase();
  tenantId = (await db.prisma.tenant.create({ data: { name: "t" } })).id;
  vaultId = (await db.prisma.vault.create({ data: { tenantId, network: "testnet", contractId: fakeStrkey("C", 1), wasmHash: fakeWasmHash(1) } })).id;
  customerId = (await db.prisma.customer.create({ data: { tenantId } })).id;
  assetId = (await db.prisma.asset.create({ data: { network: "testnet", sacContractId: fakeStrkey("C", 2), code: "MUXUSD", decimals: 7 } })).id;
}, 60_000);
afterAll(async () => {
  if (db) await db.drop();
});

describe.skipIf(!shouldRunDatabaseTests)("ensureAccount", { tags: ["integration"] }, () => {
  it("creates a vault account bound to its vault and no customer", async () => {
    const created = await ensureAccount(db.prisma, { type: "vault_holdings", tenantId, vaultId, assetId });
    expect(created).toMatchObject({ type: "vault_holdings", tenantId, vaultId, customerId: null, assetId });
  });

  it("creates a customer account bound to its customer and no vault", async () => {
    const created = await ensureAccount(db.prisma, { type: "customer", tenantId, customerId, assetId });
    expect(created).toMatchObject({ type: "customer", tenantId, vaultId: null, customerId, assetId });
  });

  it("returns the same account on every call", async () => {
    const key = { type: "unattributed", tenantId, vaultId, assetId } as const;
    const [first, second] = [await ensureAccount(db.prisma, key), await ensureAccount(db.prisma, key)];
    expect(second.id).toBe(first.id);
  });

  it("keeps accounts of different types apart", async () => {
    const holdings = await ensureAccount(db.prisma, { type: "vault_holdings", tenantId, vaultId, assetId });
    const unattributed = await ensureAccount(db.prisma, { type: "unattributed", tenantId, vaultId, assetId });
    expect(unattributed.id).not.toBe(holdings.id);
  });

  it("creates one account when many callers race for the same key", async () => {
    const racingCustomer = (await db.prisma.customer.create({ data: { tenantId } })).id;
    const key = { type: "customer", tenantId, customerId: racingCustomer, assetId } as const;
    const accounts = await Promise.all(Array.from({ length: 20 }, () => ensureAccount(db.prisma, key)));
    expect(new Set(accounts.map((account) => account.id)).size).toBe(1);
    expect(await db.prisma.account.count({ where: { customerId: racingCustomer } })).toBe(1);
  });
});
