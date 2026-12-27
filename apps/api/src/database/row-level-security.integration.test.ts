import { PrismaPg } from "@prisma/adapter-pg";
import type { PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "../generated/prisma/client.js";
import { inTenantSession } from "./tenant-db.js";
import type { PrismaService } from "./prisma.service.js";
import { createTestDatabase, failure, fakeStrkey, fakeWasmHash, shouldRunDatabaseTests, type TestDatabase } from "./test-database.js";

/**
 * The second layer of tenant isolation (B-12, ADR-0016): even a query that forgets the tenant sees only the caller's
 * rows, because the database filters them. The tests send the forgetful queries on purpose.
 */

let db: TestDatabase;
let a: string;
let b: string;
let aCustomer: string;
let bCustomer: string;

beforeAll(async () => {
  if (!shouldRunDatabaseTests) return;
  db = await createTestDatabase();
  a = (await db.prisma.tenant.create({ data: { name: "a" } })).id;
  b = (await db.prisma.tenant.create({ data: { name: "b" } })).id;
  aCustomer = (await db.prisma.customer.create({ data: { tenantId: a, name: "ca" } })).id;
  bCustomer = (await db.prisma.customer.create({ data: { tenantId: b, name: "cb" } })).id;
  for (const [tenantId, seed] of [
    [a, 1],
    [b, 2],
  ] as const) {
    await db.prisma.vault.create({
      data: { tenantId, network: "testnet", contractId: fakeStrkey("C", seed), wasmHash: fakeWasmHash(seed), status: "verified" },
    });
    await db.prisma.auditLog.create({ data: { tenantId, action: "api_key.created", resourceType: "api_key", resourceId: `r${seed}`, details: {} } });
    await db.prisma.webhookEndpoint.create({
      data: {
        tenantId,
        url: `https://hooks.example.test/${seed}`,
        events: ["payment.confirmed"],
        secretCiphertext: new Uint8Array(32),
        secretKeyId: `k_${"0".repeat(16)}`,
      },
    });
  }
}, 60_000);

afterAll(async () => {
  if (db) await db.drop();
});

/** Runs `work` in a transaction as the tenant role with `tenant` set (or nothing set), then rolls back. */
async function asTenant<T>(tenant: string | null, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await db.pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE muxpay_tenant");
    if (tenant !== null) await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenant]);
    return await work(client);
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    client.release();
  }
}

const count = async (client: PoolClient, table: string, where = "true"): Promise<number> =>
  Number((await client.query<{ n: string }>(`SELECT count(*) AS n FROM ${table} WHERE ${where}`)).rows[0]?.n);

describe.skipIf(!shouldRunDatabaseTests)("row-level security", { tags: ["integration"] }, () => {
  it("covers every table that has a tenant_id, so a table added later cannot be forgotten", async () => {
    const { rows } = await db.pool.query<{ table_name: string; secured: boolean; policies: string }>(`
      SELECT c.relname AS table_name, c.relrowsecurity AS secured,
             (SELECT count(*) FROM pg_policies p WHERE p.tablename = c.relname AND p.policyname = 'tenant_isolation')::text AS policies
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
       WHERE c.relkind = 'r' AND EXISTS (
         SELECT 1 FROM information_schema.columns k WHERE k.table_schema = 'public' AND k.table_name = c.relname AND k.column_name = 'tenant_id')
       ORDER BY 1`);
    expect(rows.length).toBeGreaterThanOrEqual(15);
    for (const row of rows)
      expect({ table: row.table_name, secured: row.secured, policies: row.policies }, row.table_name).toEqual({
        table: row.table_name,
        secured: true,
        policies: "1",
      });
  });

  it("shows a query with no tenant condition only the caller's rows", async () => {
    await asTenant(a, async (client) => {
      for (const table of ["customers", "vaults", "audit_log", "webhook_endpoints", "api_keys"]) {
        expect(await count(client, table, `tenant_id <> '${a}'`), table).toBe(0);
      }
      expect((await client.query<{ id: string }>("SELECT id FROM customers")).rows.map((row) => row.id)).toEqual([aCustomer]);
    });
    // The rows of the other tenant exist: the system role sees both.
    expect(await db.prisma.customer.count()).toBe(2);
    expect(await db.prisma.vault.count()).toBe(2);
  });

  it("does the same through the Prisma client, with the tenant condition left out on purpose", async () => {
    const forgetful = (tenantId: string) =>
      db.prisma.$extends({
        query: { customer: { $allOperations: inTenantSession(db.prisma as unknown as PrismaService, tenantId, ({ args, query }) => query(args)) } },
      });
    expect((await forgetful(a).customer.findMany()).map((row) => row.id)).toEqual([aCustomer]);
    expect((await forgetful(b).customer.findMany()).map((row) => row.id)).toEqual([bCustomer]);
    expect(await forgetful(a).customer.count()).toBe(1);
    expect(await forgetful(a).customer.findUnique({ where: { id: bCustomer } })).toBeNull();
    expect((await forgetful(a).customer.updateMany({ data: { name: "changed" } })).count).toBe(1);
    expect((await db.prisma.customer.findUniqueOrThrow({ where: { id: bCustomer } })).name).toBe("cb");
    expect((await forgetful(a).customer.deleteMany()).count).toBe(1);
    expect(await db.prisma.customer.findUnique({ where: { id: bCustomer } })).not.toBeNull();
    await db.prisma.customer.create({ data: { id: aCustomer, tenantId: a, name: "ca" } });
  });

  it("leaves no role and no tenant on the connection once a tenant operation is over, so the next query on it is the system role's", async () => {
    // One connection only: whatever the tenant operation leaves on it is what the next query meets, which is what a pool does.
    const single = new PrismaClient({ adapter: new PrismaPg({ connectionString: db.url, max: 1 }) });
    try {
      const scoped = single.$extends({
        query: { customer: { $allOperations: inTenantSession(single as unknown as PrismaService, a, ({ args, query }) => query(args)) } },
      });
      expect((await scoped.customer.findMany()).map((row) => row.id)).toEqual([aCustomer]);

      const [after] = await single.$queryRaw<
        { role: string; tenant: string | null }[]
      >`SELECT current_user AS role, current_setting('app.tenant_id', true) AS tenant`;
      expect(after?.role).not.toBe("muxpay_tenant");
      expect(after?.tenant ?? "").toBe("");
    } finally {
      await single.$disconnect();
    }
  });

  it("shows nothing when no tenant is set, or an empty one", async () => {
    await asTenant(null, async (client) => {
      for (const table of ["customers", "vaults", "audit_log", "webhook_endpoints", "api_keys"]) expect(await count(client, table), table).toBe(0);
    });
    await asTenant("", async (client) => {
      expect(await count(client, "customers")).toBe(0);
    });
  });

  it("does not carry a tenant from one transaction to the next on the same connection", async () => {
    const client = await db.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE muxpay_tenant");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [a]);
      expect(await count(client, "customers")).toBe(1);
      await client.query("COMMIT");
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE muxpay_tenant");
      expect(await count(client, "customers")).toBe(0);
      await client.query("COMMIT");
      expect((await client.query<{ current_user: string }>("SELECT current_user")).rows[0]?.current_user).not.toBe("muxpay_tenant");
    } finally {
      client.release();
    }
  });

  it("refuses to write a row of another tenant, or to hand one of its own rows over", async () => {
    await asTenant(a, async (client) => {
      const insert = failure(client.query("INSERT INTO customers (id, tenant_id, name) VALUES (gen_random_uuid(), $1, 'planted')", [b]));
      expect((await insert)?.code).toBe("42501");
    });
    await asTenant(a, async (client) => {
      const move = failure(client.query("UPDATE customers SET tenant_id = $1 WHERE id = $2", [b, aCustomer]));
      expect((await move)?.code).toBe("42501");
    });
    await asTenant(a, async (client) => {
      expect((await client.query("UPDATE customers SET name = 'x' WHERE id = $1", [bCustomer])).rowCount).toBe(0);
      expect((await client.query("DELETE FROM customers WHERE id = $1", [bCustomer])).rowCount).toBe(0);
    });
  });

  it("shows the assets of a vault only with a vault of the caller", async () => {
    const asset = await db.prisma.asset.create({ data: { network: "testnet", sacContractId: fakeStrkey("C", 90), code: "USDC", issuer: null, decimals: 7 } });
    const [vaultA, vaultB] = await Promise.all([a, b].map((tenantId) => db.prisma.vault.findFirstOrThrow({ where: { tenantId } })));
    await db.prisma.vaultAsset.createMany({
      data: [
        { vaultId: vaultA?.id ?? "", assetId: asset.id },
        { vaultId: vaultB?.id ?? "", assetId: asset.id },
      ],
    });
    await asTenant(a, async (client) => {
      expect((await client.query<{ vault_id: string }>("SELECT vault_id FROM vault_assets")).rows.map((row) => row.vault_id)).toEqual([vaultA?.id]);
      expect((await failure(client.query("INSERT INTO vault_assets (vault_id, asset_id) VALUES ($1, $2)", [vaultA?.id, asset.id])))?.code).toBe("42501");
    });
  });

  it("gives the tenant role no way to the chain tables, the tenants or the mux counters", async () => {
    for (const table of ["raw_events", "chain_cursors", "gap_acceptances", "tenants", "vault_mux_counters"]) {
      await asTenant(a, async (client) => {
        expect((await failure(client.query(`SELECT 1 FROM ${table}`)))?.code, table).toBe("42501");
      });
    }
    for (const statement of ["UPDATE payments SET status = 'reversed'", "DELETE FROM audit_log", "UPDATE audit_log SET details = '{}'"]) {
      await asTenant(a, async (client) => {
        expect((await failure(client.query(statement)))?.code, statement).toBe("42501");
      });
    }
  });

  it("gives the tenant role exactly the privileges the tenant-facing code needs on every table, and none on a table that is not listed", async () => {
    const readOnly = "SELECT";
    const writable = "SELECT,INSERT,UPDATE";
    const expected: Record<string, string> = {
      assets: readOnly,
      vault_assets: readOnly,
      accounts: readOnly,
      journals: readOnly,
      postings: readOnly,
      payments: readOnly,
      vault_movements: readOnly,
      webhook_events: readOnly,
      webhook_deliveries: readOnly,
      webhook_attempts: readOnly,
      vaults: writable,
      destinations: writable,
      webhook_endpoints: writable,
      api_keys: writable,
      customers: "SELECT,INSERT,UPDATE,DELETE",
      idempotency_keys: "SELECT,INSERT,UPDATE,DELETE",
      audit_log: "SELECT,INSERT",
    };
    const { rows } = await db.pool.query<{ table_name: string; granted: string }>(`
      SELECT c.relname AS table_name,
             concat_ws(',',
               CASE WHEN has_table_privilege('muxpay_tenant', c.oid, 'SELECT') THEN 'SELECT' END,
               CASE WHEN has_table_privilege('muxpay_tenant', c.oid, 'INSERT') THEN 'INSERT' END,
               CASE WHEN has_table_privilege('muxpay_tenant', c.oid, 'UPDATE') THEN 'UPDATE' END,
               CASE WHEN has_table_privilege('muxpay_tenant', c.oid, 'DELETE') THEN 'DELETE' END
             ) AS granted
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r'
      ORDER BY c.relname`);
    expect(Object.fromEntries(rows.map((row) => [row.table_name, row.granted]))).toEqual({
      ...Object.fromEntries(rows.map((row) => [row.table_name, ""])),
      ...expected,
    });
  });

  it("lets the tenant role change only the queue columns of a delivery, so a manual redelivery works and nothing else about the delivery can be rewritten", async () => {
    const { rows } = await db.pool.query<{ column_name: string; can_update: boolean }>(`
      SELECT column_name, has_column_privilege('muxpay_tenant', 'public.webhook_deliveries', column_name, 'UPDATE') AS can_update
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'webhook_deliveries'
      ORDER BY column_name`);
    const updatable = rows.filter((row) => row.can_update).map((row) => row.column_name);
    expect(updatable).toEqual(["delivered_at", "next_attempt_at", "status"]);
    expect(rows.length).toBeGreaterThan(updatable.length);
  });

  it("creates a vault's mux counter with its owner's rights and a fixed search path, so a tenant cannot put its own objects in front", async () => {
    const { rows } = await db.pool.query<{ prosecdef: boolean; proconfig: string[] | null }>(
      "SELECT prosecdef, proconfig FROM pg_proc WHERE proname = 'create_vault_mux_counter'",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.prosecdef).toBe(true);
    expect(rows[0]?.proconfig?.some((setting) => /^search_path=.*pg_temp/.test(setting))).toBe(true);
  });

  it("is a role that is not a superuser and does not bypass the policies", async () => {
    const { rows } = await db.pool.query<{ rolsuper: boolean; rolbypassrls: boolean; rolcanlogin: boolean }>(
      "SELECT rolsuper, rolbypassrls, rolcanlogin FROM pg_roles WHERE rolname = 'muxpay_tenant'",
    );
    expect(rows).toEqual([{ rolsuper: false, rolbypassrls: false, rolcanlogin: false }]);
  });

  it("leaves the system role, the one the indexer and the worker use, unfiltered", async () => {
    const { rows } = await db.pool.query<{ n: string }>("SELECT count(DISTINCT tenant_id) AS n FROM customers");
    expect(rows[0]?.n).toBe("2");
  });
});
