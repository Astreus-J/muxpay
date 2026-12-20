import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TenantContext } from "../auth/tenant-context.js";
import { PrismaClient } from "../generated/prisma/client.js";
import { scopeTo, TenantDbService } from "./tenant-db.js";
import { createTestDatabase, fakeStrkey, fakeWasmHash, shouldRunDatabaseTests, type TestDatabase } from "./test-database.js";
import type { PrismaService } from "./prisma.service.js";

let db: TestDatabase;
let logged: PrismaClient;
let service: TenantDbService;
const sql: string[] = [];
let seed = 5000;

const ctx = (tenantId: string): TenantContext => ({ tenantId, keyId: "key", scopes: ["read", "write"] });
let a: TenantContext;
let b: TenantContext;
let aCustomer: string;
let bCustomer: string;

beforeAll(async () => {
  if (!shouldRunDatabaseTests) return;
  db = await createTestDatabase();
  // A second client on the same database that records every statement it sends.
  logged = new PrismaClient({ adapter: new PrismaPg({ connectionString: db.url }), log: [{ emit: "event", level: "query" }] });
  (logged as unknown as { $on(event: "query", cb: (e: { query: string }) => void): void }).$on("query", (e) => sql.push(e.query));
  service = new TenantDbService(logged as unknown as PrismaService);

  const [ta, tb] = [await db.prisma.tenant.create({ data: { name: "a" } }), await db.prisma.tenant.create({ data: { name: "b" } })];
  [a, b] = [ctx(ta.id), ctx(tb.id)];
  aCustomer = (await db.prisma.customer.create({ data: { tenantId: ta.id, name: "ca" } })).id;
  bCustomer = (await db.prisma.customer.create({ data: { tenantId: tb.id, name: "cb" } })).id;
}, 60_000);

afterAll(async () => {
  if (logged) await logged.$disconnect();
  if (db) await db.drop();
});

/** Statements a callback sent to the database. */
async function statements(run: () => Promise<unknown>): Promise<string[]> {
  const before = sql.length;
  await run().catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 20));
  return sql.slice(before).filter((s) => !/^(BEGIN|COMMIT|ROLLBACK)/.test(s));
}

describe.skipIf(!shouldRunDatabaseTests)("no query without a TenantContext", { tags: ["integration"] }, () => {
  it("refuses to hand out a client without one", () => {
    // @ts-expect-error a TenantContext argument is required by the type
    expect(() => service.forTenant()).toThrow(/TenantContext is required/);
    expect(() => service.forTenant({ tenantId: "", keyId: "k", scopes: [] })).toThrow(/TenantContext is required/);
    expect(() => service.forTenant({} as TenantContext)).toThrow(/TenantContext is required/);
  });

  it("exposes only the eleven tenant-owned models: no raw SQL, no transactions, no tenants, no global tables", () => {
    const client = service.forTenant(a) as unknown as Record<string, unknown>;
    expect(Object.keys(client).sort()).toEqual([
      "apiKey",
      "auditLog",
      "customer",
      "destination",
      "idempotencyKey",
      "payment",
      "posting",
      "vault",
      "webhookAttempt",
      "webhookDelivery",
      "webhookEndpoint",
    ]);
    for (const forbidden of ["$queryRaw", "$executeRaw", "$queryRawUnsafe", "$transaction", "tenant", "asset", "vaultAsset", "vaultMuxCounter"]) {
      expect(client[forbidden], forbidden).toBeUndefined();
    }
  });

  it("denies an operation it does not know instead of running it unscoped", async () => {
    const hook = scopeTo(a.tenantId);
    await expect(hook({ operation: "executeRaw", args: {}, query: () => Promise.resolve("ran") })).rejects.toThrow(/not allowed on a tenant client/);
    await expect(hook({ operation: "findRaw", args: {}, query: () => Promise.resolve("ran") })).rejects.toThrow(/not allowed/);
  });

  it("puts tenant_id in the SQL of every operation it allows", async () => {
    const c = service.forTenant(a);
    const ops: [string, () => Promise<unknown>][] = [
      ["findMany", () => c.customer.findMany()],
      ["findFirst", () => c.customer.findFirst()],
      ["findFirstOrThrow", () => c.customer.findFirstOrThrow()],
      ["count", () => c.customer.count()],
      ["aggregate", () => c.customer.aggregate({ _count: true })],
      ["groupBy", () => c.customer.groupBy({ by: ["name"], _count: true })],
      ["findUnique", () => c.customer.findUnique({ where: { id: aCustomer } })],
      ["findUniqueOrThrow", () => c.customer.findUniqueOrThrow({ where: { id: aCustomer } })],
      ["update", () => c.customer.update({ where: { id: aCustomer }, data: { name: "ca" } })],
      ["updateMany", () => c.customer.updateMany({ data: { name: "ca" } })],
      ["updateManyAndReturn", () => c.customer.updateManyAndReturn({ data: { name: "ca" } })],
      ["deleteMany", () => c.customer.deleteMany({ where: { name: "never-exists" } })],
      ["delete", () => c.customer.delete({ where: { id: "00000000-0000-7000-8000-000000000000" } })],
      ["create", () => c.customer.create({ data: { tenantId: a.tenantId, name: "x" } })],
      ["createMany", () => c.customer.createMany({ data: [{ tenantId: a.tenantId, name: "y" }] })],
      ["createManyAndReturn", () => c.customer.createManyAndReturn({ data: [{ tenantId: a.tenantId, name: "z" }] })],
      ["upsert", () => c.customer.upsert({ where: { id: aCustomer }, update: { name: "ca" }, create: { tenantId: a.tenantId, name: "ca" } })],
      ["vault.findMany", () => c.vault.findMany()],
      ["destination.findMany", () => c.destination.findMany()],
      ["apiKey.findMany", () => c.apiKey.findMany()],
      ["payment.findMany", () => c.payment.findMany()],
      ["payment.findUnique", () => c.payment.findUnique({ where: { id: aCustomer } })],
      ["posting.groupBy", () => c.posting.groupBy({ by: ["assetId"], _sum: { amount: true } })],
      ["webhookEndpoint.findMany", () => c.webhookEndpoint.findMany()],
      ["webhookDelivery.findMany", () => c.webhookDelivery.findMany()],
      ["webhookAttempt.findMany", () => c.webhookAttempt.findMany()],
    ];
    for (const [name, run] of ops) {
      const executed = await statements(run);
      const touching = executed.filter((s) => /FROM|UPDATE|DELETE|INSERT/.test(s));
      expect(touching.length, name).toBeGreaterThan(0);
      for (const statement of touching) {
        // Inserts carry tenant_id as a column; reads, updates and deletes must filter by it.
        expect(statement, `${name}: ${statement}`).toContain('"tenant_id"');
      }
    }
  });
});

describe.skipIf(!shouldRunDatabaseTests)("rows of another tenant", { tags: ["integration"] }, () => {
  it("are invisible to reads", async () => {
    const c = service.forTenant(a);
    expect((await c.customer.findMany()).map((r) => r.id)).toEqual(expect.arrayContaining([aCustomer]));
    expect((await c.customer.findMany()).map((r) => r.id)).not.toContain(bCustomer);
    expect(await c.customer.findUnique({ where: { id: bCustomer } })).toBeNull();
    expect(await c.customer.findFirst({ where: { id: bCustomer } })).toBeNull();
    expect(await c.customer.count({ where: { id: bCustomer } })).toBe(0);
  });

  it("hide the delivery log and its attempts, even when the attempts are asked for by delivery id", async () => {
    const endpoint = await db.prisma.webhookEndpoint.create({
      data: {
        tenantId: b.tenantId,
        url: "https://hooks.example.test/b",
        events: ["reconciliation.mismatch"],
        secretCiphertext: new Uint8Array(32),
        secretKeyId: `k_${"0".repeat(16)}`,
      },
    });
    const eventId = `evt_${"b".repeat(32)}`;
    await db.prisma.webhookEvent.create({
      data: { id: eventId, tenantId: b.tenantId, type: "reconciliation.mismatch", dedupeKey: `k:${eventId}`, payload: { id: eventId } },
    });
    const delivery = await db.prisma.webhookDelivery.create({
      data: { tenantId: b.tenantId, eventId, endpointId: endpoint.id, status: "failed", attemptCount: 1, nextAttemptAt: null },
    });
    await db.prisma.webhookAttempt.create({
      data: { tenantId: b.tenantId, deliveryId: delivery.id, attemptNumber: 1, attemptedAt: new Date(), statusCode: 500, durationMs: 12, error: "HTTP 500" },
    });

    const mine = service.forTenant(a);
    expect(await mine.webhookDelivery.findMany()).toEqual([]);
    expect(await mine.webhookAttempt.findMany()).toEqual([]);
    expect(await mine.webhookAttempt.findMany({ where: { deliveryId: delivery.id } })).toEqual([]);
    expect(await mine.webhookAttempt.count()).toBe(0);

    const theirs = service.forTenant(b);
    expect(await theirs.webhookDelivery.findMany()).toHaveLength(1);
    expect(await theirs.webhookAttempt.findMany({ where: { deliveryId: delivery.id } })).toHaveLength(1);
  });

  it("cannot be updated, deleted or upserted over", async () => {
    const c = service.forTenant(a);
    await expect(c.customer.update({ where: { id: bCustomer }, data: { name: "hacked" } })).rejects.toMatchObject({ code: "P2025" });
    await expect(c.customer.delete({ where: { id: bCustomer } })).rejects.toMatchObject({ code: "P2025" });
    expect((await c.customer.updateMany({ where: { id: bCustomer }, data: { name: "hacked" } })).count).toBe(0);
    expect((await c.customer.deleteMany({ where: { id: bCustomer } })).count).toBe(0);
    await expect(
      c.customer.upsert({ where: { id: bCustomer }, update: { name: "hacked" }, create: { id: bCustomer, tenantId: a.tenantId, name: "hacked" } }),
    ).rejects.toMatchObject({ code: "P2002" });
    const untouched = await db.prisma.customer.findUniqueOrThrow({ where: { id: bCustomer } });
    expect(untouched).toMatchObject({ name: "cb", tenantId: b.tenantId });
  });

  it("cannot be targeted by naming the other tenant explicitly", async () => {
    const c = service.forTenant(a);
    await expect(c.customer.findMany({ where: { tenantId: b.tenantId } })).rejects.toThrow(/another tenant/);
    await expect(c.customer.findUnique({ where: { tenantId_externalId: { tenantId: b.tenantId, externalId: "x" } } })).rejects.toThrow(/another tenant/);
    await expect(c.customer.create({ data: { tenantId: b.tenantId, name: "planted" } })).rejects.toThrow(/another tenant/);
    await expect(
      c.customer.createMany({
        data: [
          { tenantId: a.tenantId, name: "ok" },
          { tenantId: b.tenantId, name: "planted" },
        ],
      }),
    ).rejects.toThrow(/another tenant/);
    await expect(c.customer.update({ where: { id: aCustomer }, data: { tenantId: b.tenantId } })).rejects.toThrow(/another tenant/);
    await expect(c.customer.updateMany({ data: { tenantId: b.tenantId } })).rejects.toThrow(/another tenant/);
    expect(await db.prisma.customer.count({ where: { name: "planted" } })).toBe(0);
  });

  it("does not let a tenant move its own row to another tenant", async () => {
    const c = service.forTenant(a);
    await expect(c.customer.update({ where: { id: aCustomer }, data: { tenantId: b.tenantId } })).rejects.toThrow();
    expect((await db.prisma.customer.findUniqueOrThrow({ where: { id: aCustomer } })).tenantId).toBe(a.tenantId);
  });

  it("are not reachable through a destination built from another tenant's vault or customer", async () => {
    const vaultOfB = await db.prisma.vault.create({
      data: { tenantId: b.tenantId, network: "testnet", contractId: fakeStrkey("C", ++seed), wasmHash: fakeWasmHash(seed) },
    });
    const c = service.forTenant(a);
    await expect(
      c.destination.create({ data: { tenantId: a.tenantId, customerId: aCustomer, vaultId: vaultOfB.id, muxId: "1", wAddress: fakeStrkey("W", ++seed) } }),
    ).rejects.toMatchObject({
      code: "P2003",
    }); // the composite foreign key from B-02 is the last line of defence
  });

  it("get the caller's tenant on create even when the data omits it", async () => {
    const c = service.forTenant(a);
    const created = await c.customer.create({ data: { name: "no-tenant-given" } as never });
    expect(created.tenantId).toBe(a.tenantId);
    const many = await c.customer.createManyAndReturn({ data: [{ name: "m1" }, { name: "m2" }] as never });
    expect(many.map((r) => r.tenantId)).toEqual([a.tenantId, a.tenantId]);
    const upserted = await c.customer.upsert({
      where: { id: "00000000-0000-7000-8000-0000000000aa" },
      update: {},
      create: { id: "00000000-0000-7000-8000-0000000000aa", name: "u" } as never,
    });
    expect(upserted.tenantId).toBe(a.tenantId);
  });

  it("are hidden from the other tenant's list as well (both directions)", async () => {
    expect((await service.forTenant(b).customer.findMany()).map((r) => r.id)).not.toContain(aCustomer);
    expect(await service.forTenant(b).customer.create({ data: { tenantId: b.tenantId, name: "second" } })).toMatchObject({ tenantId: b.tenantId });
  });
});
