import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { testConfig } from "../common/test-config.js";
import { createTestDatabase, fakeStrkey, fakeWasmHash, shouldRunDatabaseTests, type TestDatabase } from "../database/test-database.js";
import type { PrismaService } from "../database/prisma.service.js";
import { PrismaAssetRegistry } from "./prisma-asset-registry.js";

let db: TestDatabase;
let seed = 5000;
const next = (): number => ++seed;

const one = async <R>(rows: Promise<{ rows: R[] }>): Promise<R> => {
  const row = (await rows).rows[0];
  if (row === undefined) throw new Error("no row");
  return row;
};

async function tenant(): Promise<string> {
  return (await one<{ id: string }>(db.pool.query(`INSERT INTO tenants (id, name) VALUES (gen_random_uuid(), $1) RETURNING id`, [`t${next()}`]))).id;
}

async function asset(network: "testnet" | "mainnet"): Promise<{ id: string; sac: string }> {
  const sac = fakeStrkey("C", next());
  const row = await one<{ id: string }>(
    db.pool.query(
      `INSERT INTO assets (id, network, sac_contract_id, code, issuer, decimals) VALUES (gen_random_uuid(), $1::network, $2, 'TEST', NULL, 7) RETURNING id`,
      [network, sac],
    ),
  );
  return { id: row.id, sac };
}

async function vault(tenantId: string, network: "testnet" | "mainnet", status: "pending" | "verified" | "disabled"): Promise<string> {
  const n = next();
  return (
    await one<{ id: string }>(
      db.pool.query(
        `INSERT INTO vaults (id, tenant_id, network, contract_id, wasm_hash, status) VALUES (gen_random_uuid(), $1, $2::network, $3, $4, $5::vault_status) RETURNING id`,
        [tenantId, network, fakeStrkey("C", n), fakeWasmHash(n), status],
      ),
    )
  ).id;
}

const hold = (vaultId: string, assetId: string, enabled = true): Promise<unknown> =>
  db.pool.query(`INSERT INTO vault_assets (vault_id, asset_id, enabled) VALUES ($1, $2, $3)`, [vaultId, assetId, enabled]);

const registry = (network: "testnet" | "mainnet" = "testnet"): PrismaAssetRegistry =>
  new PrismaAssetRegistry(db.prisma as unknown as PrismaService, testConfig({ STELLAR_NETWORK: network }));

describe.skipIf(!shouldRunDatabaseTests)("PrismaAssetRegistry", { tags: ["integration"] }, () => {
  beforeAll(async () => {
    db = await createTestDatabase();
  }, 60_000);
  afterAll(async () => {
    if (db) await db.drop();
  });

  it("lists the assets that a verified vault holds enabled, on the indexer's network, once and sorted", async () => {
    const t1 = await tenant();
    const t2 = await tenant();
    const shared = await asset("testnet");
    const other = await asset("testnet");
    const followed = await vault(t1, "testnet", "verified");
    const alsoFollowed = await vault(t2, "testnet", "verified");
    await hold(followed, shared.id);
    await hold(alsoFollowed, shared.id); // two tenants, same asset: one entry
    await hold(followed, other.id);

    const ids = await registry().listSacContractIds();

    expect(ids).toEqual([shared.sac, other.sac].sort());
  });

  it("leaves out everything else", async () => {
    const t = await tenant();
    const pending = await asset("testnet");
    const disabledVault = await asset("testnet");
    const disabledHolding = await asset("testnet");
    const unheld = await asset("testnet");
    const mainnet = await asset("mainnet");
    const kept = await asset("testnet");

    await hold(await vault(t, "testnet", "pending"), pending.id);
    await hold(await vault(t, "testnet", "disabled"), disabledVault.id);
    await hold(await vault(t, "testnet", "verified"), disabledHolding.id, false);
    await hold(await vault(t, "mainnet", "verified"), mainnet.id);
    await hold(await vault(t, "testnet", "verified"), kept.id);

    const ids = await registry().listSacContractIds();

    expect(ids).toContain(kept.sac);
    for (const left of [pending, disabledVault, disabledHolding, unheld, mainnet]) expect(ids).not.toContain(left.sac);
  });

  it("does not follow an asset of another network held by a vault of this one, nor the reverse", async () => {
    // Nothing in the schema ties the two networks together, so the registry has to.
    const t = await tenant();
    const mainnetAsset = await asset("mainnet");
    const testnetAsset = await asset("testnet");
    await hold(await vault(t, "testnet", "verified"), mainnetAsset.id); // testnet vault, mainnet asset
    await hold(await vault(t, "mainnet", "verified"), testnetAsset.id); // mainnet vault, testnet asset

    for (const network of ["testnet", "mainnet"] as const) {
      const ids = await registry(network).listSacContractIds();
      expect(ids, network).not.toContain(mainnetAsset.sac);
      expect(ids, network).not.toContain(testnetAsset.sac);
    }
  });

  it("follows the network of the indexer", async () => {
    const t = await tenant();
    const main = await asset("mainnet");
    await hold(await vault(t, "mainnet", "verified"), main.id);

    expect(await registry("mainnet").listSacContractIds()).toContain(main.sac);
    expect(await registry("testnet").listSacContractIds()).not.toContain(main.sac);
  });

  it("reads the database on every call, so a vault verified a moment ago is followed at once", async () => {
    const t = await tenant();
    const later = await asset("testnet");
    const v = await vault(t, "testnet", "pending");
    await hold(v, later.id);
    expect(await registry().listSacContractIds()).not.toContain(later.sac);

    await db.pool.query(`UPDATE vaults SET status = 'verified' WHERE id = $1`, [v]);
    expect(await registry().listSacContractIds()).toContain(later.sac);

    await db.pool.query(`UPDATE vault_assets SET enabled = false WHERE vault_id = $1`, [v]);
    expect(await registry().listSacContractIds()).not.toContain(later.sac);
  });
});
