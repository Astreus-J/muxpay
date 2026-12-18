import type { QueryResultRow } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Prisma } from "../generated/prisma/client.js";
import { MAX_U64, allocateMuxId, toBigInt } from "./mux-id.js";
import { createTestDatabase, fakeStrkey, fakeWasmHash, shouldRunDatabaseTests, type TestDatabase } from "./test-database.js";

let db: TestDatabase;
let seed = 1000;
const next = () => ++seed;

const q = <R extends QueryResultRow = Record<string, unknown>>(text: string, values: unknown[] = []) => db.pool.query<R>(text, values);

function onlyRow<R>(rows: R[]): R {
  const [row] = rows;
  if (row === undefined) throw new Error("query returned no rows");
  return row;
}

/** The Postgres error an operation raises, as code + constraint, or undefined when it succeeds. */
async function failure(work: Promise<unknown>): Promise<{ code?: string; constraint?: string; message: string } | undefined> {
  try {
    await work;
    return undefined;
  } catch (err) {
    const e = err as { code?: string; constraint?: string; message: string };
    return { ...(e.code === undefined ? {} : { code: e.code }), ...(e.constraint === undefined ? {} : { constraint: e.constraint }), message: e.message };
  }
}

async function tenant(): Promise<string> {
  const { rows } = await q<{ id: string }>(`INSERT INTO tenants (id, name) VALUES (gen_random_uuid(), $1) RETURNING id`, [`t${next()}`]);
  return onlyRow(rows).id;
}
async function customer(tenantId: string, externalId: string | null = null): Promise<string> {
  const { rows } = await q<{ id: string }>(`INSERT INTO customers (id, tenant_id, external_id) VALUES (gen_random_uuid(), $1, $2) RETURNING id`, [
    tenantId,
    externalId,
  ]);
  return onlyRow(rows).id;
}
async function vault(tenantId: string, opts: { network?: string; contractId?: string } = {}): Promise<string> {
  const n = next();
  const { rows } = await q<{ id: string }>(
    `INSERT INTO vaults (id, tenant_id, network, contract_id, wasm_hash) VALUES (gen_random_uuid(), $1, $2::network, $3, $4) RETURNING id`,
    [tenantId, opts.network ?? "testnet", opts.contractId ?? fakeStrkey("C", n), fakeWasmHash(n)],
  );
  return onlyRow(rows).id;
}
async function destination(t: string, c: string, v: string, mux: string | bigint | number, w?: string) {
  return q<{ id: string }>(
    `INSERT INTO destinations (id, tenant_id, customer_id, vault_id, mux_id, w_address) VALUES (gen_random_uuid(), $1, $2, $3, $4, $5) RETURNING id`,
    [t, c, v, String(mux), w ?? fakeStrkey("W", next())],
  );
}

describe.skipIf(!shouldRunDatabaseTests)("registry migration", { tags: ["integration"] }, () => {
  // Inside the tagged suite, so a run that filters it out (npm test) never creates a database.
  beforeAll(async () => {
    db = await createTestDatabase();
  }, 60_000);
  afterAll(async () => {
    if (db) await db.drop();
  });

  it("applies to a clean database and creates every B-02 table", async () => {
    const { rows } = await q<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name <> '_prisma_migrations' ORDER BY 1`,
    );
    expect(rows.map((r) => r.table_name)).toEqual([
      "api_keys",
      "assets",
      "customers",
      "destinations",
      "tenants",
      "vault_assets",
      "vault_mux_counters",
      "vaults",
    ]);
  });

  describe("UNIQUE(network, contract_id) on vaults", () => {
    it("rejects the same contract twice, even for another tenant", async () => {
      const contractId = fakeStrkey("C", next());
      await vault(await tenant(), { contractId });
      const error = await failure(vault(await tenant(), { contractId }));
      expect(error).toMatchObject({ code: "23505", constraint: "vaults_network_contract_id_key" });
    });

    it("allows the same contract id on another network", async () => {
      const contractId = fakeStrkey("C", next());
      const t = await tenant();
      await vault(t, { contractId, network: "testnet" });
      expect(await failure(vault(t, { contractId, network: "mainnet" }))).toBeUndefined();
    });
  });

  describe("UNIQUE(vault_id, mux_id) on destinations", () => {
    it("rejects a duplicate mux id inside one vault and allows it in another", async () => {
      const t = await tenant();
      const c = await customer(t);
      const v1 = await vault(t);
      const v2 = await vault(t);
      await destination(t, c, v1, 7);
      expect(await failure(destination(t, c, v1, 7))).toMatchObject({ code: "23505", constraint: "destinations_vault_id_mux_id_key" });
      expect(await failure(destination(t, c, v2, 7))).toBeUndefined();
    });

    it("rejects a duplicate W address", async () => {
      const t = await tenant();
      const c = await customer(t);
      const v = await vault(t);
      const w = fakeStrkey("W", next());
      await destination(t, c, v, 1, w);
      expect(await failure(destination(t, c, v, 2, w))).toMatchObject({ code: "23505", constraint: "destinations_w_address_key" });
    });
  });

  describe("composite foreign keys keep references inside one tenant", () => {
    it("accepts a customer and a vault of the same tenant", async () => {
      const t = await tenant();
      expect(await failure(destination(t, await customer(t), await vault(t), 1))).toBeUndefined();
    });

    it("rejects another tenant's customer", async () => {
      const [a, b] = [await tenant(), await tenant()];
      const error = await failure(destination(a, await customer(b), await vault(a), 1));
      expect(error).toMatchObject({ code: "23503", constraint: "destinations_tenant_id_customer_id_fkey" });
    });

    it("rejects another tenant's vault", async () => {
      const [a, b] = [await tenant(), await tenant()];
      const error = await failure(destination(a, await customer(a), await vault(b), 1));
      expect(error).toMatchObject({ code: "23503", constraint: "destinations_tenant_id_vault_id_fkey" });
    });

    it("rejects a destination whose tenant_id matches neither side", async () => {
      const [a, b, c] = [await tenant(), await tenant(), await tenant()];
      const error = await failure(destination(c, await customer(a), await vault(b), 1));
      expect(error?.code).toBe("23503");
    });

    it("does not let a customer or vault change tenant after the fact", async () => {
      const [a, b] = [await tenant(), await tenant()];
      const cu = await customer(a);
      const v = await vault(a);
      await destination(a, cu, v, 1);
      expect(await failure(q(`UPDATE customers SET tenant_id = $1 WHERE id = $2`, [b, cu]))).toMatchObject({ code: "23503" });
      expect(await failure(q(`UPDATE vaults SET tenant_id = $1 WHERE id = $2`, [b, v]))).toMatchObject({ code: "23503" });
    });
  });

  describe("customers", () => {
    it("enforces UNIQUE(tenant_id, external_id) but allows many NULL external ids", async () => {
      const [a, b] = [await tenant(), await tenant()];
      await customer(a, "ext-1");
      expect(await failure(customer(a, "ext-1"))).toMatchObject({ code: "23505", constraint: "customers_tenant_id_external_id_key" });
      expect(await failure(customer(b, "ext-1"))).toBeUndefined();
      await customer(a);
      expect(await failure(customer(a))).toBeUndefined();
    });
  });

  describe("mux id allocation", () => {
    it("creates the counter row with every vault, starting at 1", async () => {
      const v = await vault(await tenant());
      const { rows } = await q(`SELECT next_id::text FROM vault_mux_counters WHERE vault_id = $1`, [v]);
      expect(rows).toEqual([{ next_id: "1" }]);
    });

    it("returns 1, 2, 3 in order and keeps vaults independent", async () => {
      const t = await tenant();
      const [v1, v2] = [await vault(t), await vault(t)];
      const ids = [];
      for (let i = 0; i < 3; i++) ids.push(await allocateMuxId(db.prisma, v1));
      expect(ids).toEqual([1n, 2n, 3n]);
      expect(await allocateMuxId(db.prisma, v2)).toBe(1n);
    });

    it("gives 40 concurrent callers distinct, consecutive ids", async () => {
      const v = await vault(await tenant());
      const results = await Promise.all(Array.from({ length: 40 }, () => db.prisma.$transaction((tx) => allocateMuxId(tx, v))));
      expect(new Set(results).size).toBe(40);
      expect(results.sort((x, y) => Number(x - y))).toEqual(Array.from({ length: 40 }, (_, i) => BigInt(i + 1)));
      const { rows } = await q<{ next_id: string }>(`SELECT next_id::text FROM vault_mux_counters WHERE vault_id = $1`, [v]);
      expect(onlyRow(rows).next_id).toBe("41");
    });

    it("hands the id back when the transaction rolls back, since nobody saw it", async () => {
      const v = await vault(await tenant());
      class Rollback extends Error {}
      await db.prisma
        .$transaction(async (tx) => {
          expect(await allocateMuxId(tx, v)).toBe(1n);
          throw new Rollback();
        })
        .catch((err: unknown) => {
          if (!(err instanceof Rollback)) throw err; // only the deliberate rollback is swallowed
        });
      expect(await allocateMuxId(db.prisma, v)).toBe(1n);
    });

    it("fails for a vault that does not exist", async () => {
      const error = await failure(q(`SELECT allocate_mux_id(gen_random_uuid())`));
      expect(error).toMatchObject({ code: "P0002" });
    });

    it("never goes backwards", async () => {
      const v = await vault(await tenant());
      await allocateMuxId(db.prisma, v);
      await allocateMuxId(db.prisma, v);
      expect(await failure(q(`UPDATE vault_mux_counters SET next_id = 1 WHERE vault_id = $1`, [v]))).toMatchObject({ code: "23000" });
    });

    it("hands out 2^64 - 1 and then refuses to go past it", async () => {
      const v = await vault(await tenant());
      await q(`UPDATE vault_mux_counters SET next_id = 18446744073709551615 WHERE vault_id = $1`, [v]);
      expect(await allocateMuxId(db.prisma, v)).toBe(MAX_U64);
      expect(await failure(q(`SELECT allocate_mux_id($1)`, [v]))).toMatchObject({ code: "23514", constraint: "vault_mux_counters_next_id_range" });
    });
  });

  describe("format and range checks", () => {
    it.each([
      ["a vault contract id that is not a C address", (t: string) => vault(t, { contractId: "G" + fakeStrkey("C", 1).slice(1) }), "vaults_contract_id_format"],
      ["a vault contract id of the wrong length", (t: string) => vault(t, { contractId: fakeStrkey("C", 2).slice(0, 40) }), "vaults_contract_id_format"],
    ])("rejects %s", async (_name, run, constraint) => {
      expect(await failure(run(await tenant()))).toMatchObject({ code: "23514", constraint });
    });

    it("rejects a wasm hash that is not 64 lowercase hex characters", async () => {
      const t = await tenant();
      for (const hash of ["abc", "G".repeat(64), "A".repeat(64)]) {
        const error = await failure(
          q(`INSERT INTO vaults (id, tenant_id, network, contract_id, wasm_hash) VALUES (gen_random_uuid(), $1, 'testnet', $2, $3)`, [
            t,
            fakeStrkey("C", next()),
            hash,
          ]),
        );
        expect(error).toMatchObject({ code: "23514", constraint: "vaults_wasm_hash_format" });
      }
    });

    it("rejects mux id 0 and 2^64, accepts 1 and 2^64 - 1", async () => {
      const t = await tenant();
      const c = await customer(t);
      const v = await vault(t);
      expect(await failure(destination(t, c, v, 0))).toMatchObject({ constraint: "destinations_mux_id_u64" });
      expect(await failure(destination(t, c, v, 18446744073709551616n))).toMatchObject({ code: "23514" });
      expect(await failure(destination(t, c, v, 1))).toBeUndefined();
      expect(await failure(destination(t, c, v, MAX_U64))).toBeUndefined();
    });

    it("rejects a malformed W address and an api key hash that is not 32 bytes", async () => {
      const t = await tenant();
      const c = await customer(t);
      const v = await vault(t);
      expect(await failure(destination(t, c, v, 5, "W123"))).toMatchObject({ constraint: "destinations_w_address_format" });
      const error = await failure(
        q(`INSERT INTO api_keys (id, tenant_id, prefix, key_hash, scopes) VALUES (gen_random_uuid(), $1, $2, $3, '{}')`, [t, `p${next()}`, Buffer.alloc(31)]),
      );
      expect(error).toMatchObject({ constraint: "api_keys_key_hash_length" });
    });
  });

  describe("destination identity is immutable", () => {
    it("lets the label change and nothing else", async () => {
      const t = await tenant();
      const c = await customer(t);
      const v = await vault(t);
      const id = onlyRow((await destination(t, c, v, 1)).rows).id;
      expect(await failure(q(`UPDATE destinations SET label = 'renamed' WHERE id = $1`, [id]))).toBeUndefined();
      expect(await failure(q(`UPDATE destinations SET mux_id = 2 WHERE id = $1`, [id]))).toMatchObject({ code: "23000" });
      expect(await failure(q(`UPDATE destinations SET customer_id = $1 WHERE id = $2`, [await customer(t), id]))).toMatchObject({ code: "23000" });
      expect(await failure(q(`UPDATE destinations SET w_address = $1 WHERE id = $2`, [fakeStrkey("W", next()), id]))).toMatchObject({ code: "23000" });
    });
  });

  describe("through Prisma", () => {
    it("generates UUIDv7 ids", async () => {
      const row = await db.prisma.tenant.create({ data: { name: "uuid" } });
      expect(row.id[14]).toBe("7");
    });

    it("round-trips 2^64 - 1 exactly through numeric(20,0)", async () => {
      const t = await db.prisma.tenant.create({ data: { name: "u64" } });
      const c = await db.prisma.customer.create({ data: { tenantId: t.id } });
      const n = next();
      const v = await db.prisma.vault.create({ data: { tenantId: t.id, network: "testnet", contractId: fakeStrkey("C", n), wasmHash: fakeWasmHash(n) } });
      const d = await db.prisma.destination.create({
        data: { tenantId: t.id, customerId: c.id, vaultId: v.id, muxId: new Prisma.Decimal(MAX_U64.toString()), wAddress: fakeStrkey("W", n) },
      });
      const read = await db.prisma.destination.findUniqueOrThrow({ where: { id: d.id } });
      expect(toBigInt(read.muxId)).toBe(MAX_U64);
      expect(BigInt(Number(MAX_U64))).not.toBe(MAX_U64); // a JS number cannot hold it: why muxId never goes through Number
    });

    it("surfaces constraint violations as Prisma errors the HTTP filter maps", async () => {
      const t = await db.prisma.tenant.create({ data: { name: "p2002" } });
      const n = next();
      const data = { tenantId: t.id, network: "testnet" as const, contractId: fakeStrkey("C", n), wasmHash: fakeWasmHash(n) };
      await db.prisma.vault.create({ data });
      await expect(db.prisma.vault.create({ data })).rejects.toMatchObject({ code: "P2002" });
    });
  });
});

describe("toBigInt", () => {
  it.each([
    ["0", 0n],
    ["1", 1n],
    ["18446744073709551615", MAX_U64],
  ])("converts %s exactly", (text, expected) => {
    expect(toBigInt(text)).toBe(expected);
  });
  it("refuses negatives, values past u64 and non-integers", () => {
    expect(() => toBigInt("-1")).toThrow(RangeError);
    expect(() => toBigInt("18446744073709551616")).toThrow(RangeError);
    expect(() => toBigInt("1.5")).toThrow();
  });
});
