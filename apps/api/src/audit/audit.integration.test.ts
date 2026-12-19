import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTenantKey, revokeApiKey } from "../auth/seed.js";
import { createTestDatabase, failure, resetDatabase, shouldRunDatabaseTests, type TestDatabase } from "../database/test-database.js";
import { TenantDbService } from "../database/tenant-db.js";
import type { PrismaService } from "../database/prisma.service.js";
import { recordAudit } from "./audit.js";
import { AuditService } from "./audit.service.js";

const PEPPER = "audit-test-pepper-0123456789abcdef";
const RESTRICTED_BY_FOREIGN_KEY = ["23503", "23001"];

let db: TestDatabase;

beforeAll(async () => {
  if (shouldRunDatabaseTests) db = await createTestDatabase();
}, 60_000);

beforeEach(async () => {
  if (shouldRunDatabaseTests) await resetDatabase(db);
});

afterAll(async () => {
  if (db) await db.drop();
});

const prisma = () => db.prisma as unknown as PrismaService;
const entries = (where: Record<string, unknown> = {}) => db.prisma.auditLog.findMany({ where, orderBy: { createdAt: "asc" } });

async function oneEntry() {
  const seeded = await createTenantKey(prisma(), PEPPER, { name: "tenant-a" });
  const [row] = await entries({ action: "api_key.created" });
  if (row === undefined) throw new Error("no entry");
  return { seeded, row };
}

describe.skipIf(!shouldRunDatabaseTests)("audit_log is append-only", { tags: ["integration"] }, () => {
  it("refuses UPDATE, DELETE and TRUNCATE, also for the owner", async () => {
    const { row } = await oneEntry();
    for (const sql of [`UPDATE audit_log SET action = 'api_key.revoked' WHERE id = '${row.id}'`, `DELETE FROM audit_log`, `TRUNCATE audit_log`]) {
      const error = await failure(db.pool.query(sql));
      expect(error, sql).toMatchObject({ code: "23000" });
      expect(error?.message, sql).toContain("append-only");
    }
    expect(await entries()).toHaveLength(1);
    expect((await entries())[0]).toMatchObject({ id: row.id, action: "api_key.created" });
  });

  it("refuses the same through Prisma", async () => {
    const { row } = await oneEntry();
    expect(await failure(db.prisma.auditLog.update({ where: { id: row.id }, data: { ip: "1.2.3.4" } }))).toBeDefined();
    expect(await failure(db.prisma.auditLog.deleteMany())).toBeDefined();
    expect(await entries()).toHaveLength(1);
  });

  it("keeps a tenant, and a key that acted, from being deleted while the trail names them", async () => {
    const { seeded } = await oneEntry();
    await recordAudit(db.prisma, {
      tenantId: seeded.tenantId,
      actorKeyId: seeded.keyId,
      action: "webhook_endpoint.created",
      resourceType: "webhook_endpoint",
      resourceId: "e1",
    });
    // A RESTRICT foreign key answers 23503 up to Postgres 18 and 23001 from 19.
    const deleteKey = await failure(db.pool.query("DELETE FROM api_keys WHERE id = $1", [seeded.keyId]));
    const deleteTenant = await failure(db.pool.query("DELETE FROM tenants WHERE id = $1", [seeded.tenantId]));
    expect(RESTRICTED_BY_FOREIGN_KEY).toContain(deleteKey?.code);
    expect(RESTRICTED_BY_FOREIGN_KEY).toContain(deleteTenant?.code);
  });
});

describe.skipIf(!shouldRunDatabaseTests)("audit_log constraints", { tags: ["integration"] }, () => {
  const insert = (overrides: Record<string, string | null> = {}, tenantId = "") =>
    db.pool.query(
      `INSERT INTO audit_log (id, tenant_id, actor_key_id, action, resource_type, resource_id, details)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6::jsonb)`,
      [
        tenantId,
        overrides["actor"] ?? null,
        overrides["action"] ?? "api_key.created",
        overrides["type"] ?? "api_key",
        overrides["id"] ?? "k1",
        overrides["details"] ?? "{}",
      ],
    );

  it("takes a well-formed row, with or without an actor", async () => {
    const { seeded } = await oneEntry();
    expect(await failure(insert({}, seeded.tenantId))).toBeUndefined();
    expect(await failure(insert({ actor: seeded.keyId }, seeded.tenantId))).toBeUndefined();
  });

  it("refuses an action that is not `<resource>.<verb>`, empty names and details that are not an object", async () => {
    const { seeded } = await oneEntry();
    for (const [name, overrides] of [
      ["action", { action: "created" }],
      ["action case", { action: "Api_Key.Created" }],
      ["empty type", { type: "" }],
      ["empty id", { id: "" }],
      ["details array", { details: "[]" }],
      ["details string", { details: '"x"' }],
    ] as const) {
      expect(await failure(insert(overrides, seeded.tenantId)), name).toMatchObject({ code: "23514" });
    }
  });

  it("refuses an actor key of another tenant", async () => {
    const { seeded } = await oneEntry();
    const other = await createTenantKey(prisma(), PEPPER, { name: "tenant-b" });
    expect(await failure(insert({ actor: other.keyId }, seeded.tenantId))).toMatchObject({ code: "23503" });
  });

  it("refuses an unknown tenant", async () => {
    expect(await failure(insert({}, "00000000-0000-4000-8000-000000000000"))).toMatchObject({ code: "23503" });
  });
});

describe.skipIf(!shouldRunDatabaseTests)("API key actions", { tags: ["integration"] }, () => {
  it("logs the creation of a key with its prefix, scopes and operator, and never the key", async () => {
    const seeded = await createTenantKey(prisma(), PEPPER, { name: "tenant-a", scopes: ["read", "admin"], expiresInDays: 30, operator: "maria" });
    const rows = await entries();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      tenantId: seeded.tenantId,
      actorKeyId: null,
      action: "api_key.created",
      resourceType: "api_key",
      resourceId: seeded.keyId,
      ip: null,
      details: { prefix: seeded.prefix, scopes: ["read", "admin"], expiresAt: seeded.expiresAt?.toISOString(), operator: "maria" },
    });
    expect(JSON.stringify(rows[0])).not.toContain(seeded.key);
    expect(JSON.stringify(rows[0])).not.toContain(seeded.key.split("_").at(-1) ?? "never");
  });

  it("logs a key added to an existing tenant under that tenant", async () => {
    const first = await createTenantKey(prisma(), PEPPER, { name: "tenant-a" });
    const second = await createTenantKey(prisma(), PEPPER, { tenantId: first.tenantId });
    expect((await entries()).map((row) => [row.tenantId, row.resourceId])).toEqual([
      [first.tenantId, first.keyId],
      [first.tenantId, second.keyId],
    ]);
  });

  it("logs the revocation, and revokes the key", async () => {
    const seeded = await createTenantKey(prisma(), PEPPER, { name: "tenant-a" });
    const result = await revokeApiKey(prisma(), seeded.keyId, "maria");
    expect(result).toEqual({ tenantId: seeded.tenantId, keyId: seeded.keyId, changed: true });
    expect((await db.prisma.apiKey.findUniqueOrThrow({ where: { id: seeded.keyId } })).revokedAt).not.toBeNull();
    const rows = await entries({ action: "api_key.revoked" });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ tenantId: seeded.tenantId, resourceId: seeded.keyId, details: { prefix: seeded.prefix, operator: "maria" } });
  });

  it("changes nothing and writes nothing when the key was already revoked", async () => {
    const seeded = await createTenantKey(prisma(), PEPPER, { name: "tenant-a" });
    await revokeApiKey(prisma(), seeded.keyId);
    const revokedAt = (await db.prisma.apiKey.findUniqueOrThrow({ where: { id: seeded.keyId } })).revokedAt;
    expect((await revokeApiKey(prisma(), seeded.keyId)).changed).toBe(false);
    expect((await db.prisma.apiKey.findUniqueOrThrow({ where: { id: seeded.keyId } })).revokedAt).toEqual(revokedAt);
    expect(await entries({ action: "api_key.revoked" })).toHaveLength(1);
  });

  it("writes one entry when two operators revoke the same key at once", async () => {
    const seeded = await createTenantKey(prisma(), PEPPER, { name: "tenant-a" });
    const results = await Promise.all(Array.from({ length: 6 }, () => revokeApiKey(prisma(), seeded.keyId)));
    expect(results.filter((result) => result.changed)).toHaveLength(1);
    expect(await entries({ action: "api_key.revoked" })).toHaveLength(1);
  });

  it("writes nothing when another operator revokes the key between the read and the write", async () => {
    const seeded = await createTenantKey(prisma(), PEPPER, { name: "tenant-a" });
    await revokeApiKey(prisma(), seeded.keyId);
    const revokedAt = (await db.prisma.apiKey.findUniqueOrThrow({ where: { id: seeded.keyId } })).revokedAt;
    // The loser of the race read the key before the winner's commit, so it still sees an active key.
    const staleRead = {
      $transaction: <T>(work: (tx: unknown) => Promise<T>) =>
        db.prisma.$transaction((tx) =>
          work({
            apiKey: {
              findUnique: async (args: Parameters<typeof tx.apiKey.findUnique>[0]) => ({ ...(await tx.apiKey.findUnique(args)), revokedAt: null }),
              updateMany: tx.apiKey.updateMany.bind(tx.apiKey),
            },
            auditLog: tx.auditLog,
          }),
        ),
    } as unknown as Pick<PrismaService, "$transaction">;

    expect((await revokeApiKey(staleRead, seeded.keyId)).changed).toBe(false);
    expect((await db.prisma.apiKey.findUniqueOrThrow({ where: { id: seeded.keyId } })).revokedAt).toEqual(revokedAt);
    expect(await entries({ action: "api_key.revoked" })).toHaveLength(1);
  });

  it("refuses an id that is not a UUID before it asks the database", async () => {
    await expect(revokeApiKey(prisma(), "../../etc/passwd")).rejects.toThrow("--key-id must be a UUID");
    await expect(revokeApiKey(prisma(), "")).rejects.toThrow("--key-id must be a UUID");
  });

  it("creates no key when its audit entry cannot be written", async () => {
    const first = await createTenantKey(prisma(), PEPPER, { name: "tenant-a" });
    const before = await db.prisma.apiKey.count();
    await db.pool.query(`ALTER TABLE audit_log ADD CONSTRAINT never_created CHECK (action <> 'api_key.created') NOT VALID`);
    try {
      await expect(createTenantKey(prisma(), PEPPER, { tenantId: first.tenantId })).rejects.toThrow();
    } finally {
      await db.pool.query(`ALTER TABLE audit_log DROP CONSTRAINT never_created`);
    }
    expect(await db.prisma.apiKey.count()).toBe(before);
    expect(await entries({ action: "api_key.created" })).toHaveLength(1);
  });

  it("refuses a key that does not exist, and writes nothing", async () => {
    await expect(revokeApiKey(prisma(), "00000000-0000-4000-8000-000000000000")).rejects.toThrow("no API key");
    expect(await entries()).toHaveLength(0);
  });

  it("writes the entry in the transaction of the change: no entry, no revocation", async () => {
    const seeded = await createTenantKey(prisma(), PEPPER, { name: "tenant-a" });
    const broken = { $transaction: db.prisma.$transaction.bind(db.prisma) } as Pick<PrismaService, "$transaction">;
    await db.pool.query(`ALTER TABLE audit_log ADD CONSTRAINT never CHECK (action <> 'api_key.revoked')`);
    await expect(revokeApiKey(broken, seeded.keyId)).rejects.toThrow();
    expect((await db.prisma.apiKey.findUniqueOrThrow({ where: { id: seeded.keyId } })).revokedAt).toBeNull();
    await db.pool.query(`ALTER TABLE audit_log DROP CONSTRAINT never`);
  });
});

describe.skipIf(!shouldRunDatabaseTests)("AuditService", { tags: ["integration"] }, () => {
  const service = () => new AuditService(new TenantDbService(prisma()));

  it("writes the entry for the tenant and the key of the context, with the address", async () => {
    const seeded = await createTenantKey(prisma(), PEPPER, { name: "tenant-a" });
    const ctx = { tenantId: seeded.tenantId, keyId: seeded.keyId, scopes: ["admin"] } as const;
    await service().record(ctx, {
      action: "webhook_endpoint.created",
      resourceType: "webhook_endpoint",
      resourceId: "e1",
      ip: "203.0.113.9",
      details: { url: "https://x.example" },
    });
    expect((await entries({ action: "webhook_endpoint.created" }))[0]).toMatchObject({
      tenantId: seeded.tenantId,
      actorKeyId: seeded.keyId,
      resourceId: "e1",
      ip: "203.0.113.9",
      details: { url: "https://x.example" },
    });
  });

  it("refuses a detail that looks like a secret, and writes nothing", async () => {
    const seeded = await createTenantKey(prisma(), PEPPER, { name: "tenant-a" });
    const ctx = { tenantId: seeded.tenantId, keyId: seeded.keyId, scopes: ["admin"] } as const;
    await expect(
      service().record(ctx, { action: "webhook_endpoint.created", resourceType: "webhook_endpoint", resourceId: "e1", details: { secret: "whsec_x" } }),
    ).rejects.toThrow(TypeError);
    expect(await entries({ action: "webhook_endpoint.created" })).toHaveLength(0);
  });

  it("keeps a tenant's trail to itself", async () => {
    const a = await createTenantKey(prisma(), PEPPER, { name: "tenant-a" });
    const b = await createTenantKey(prisma(), PEPPER, { name: "tenant-b" });
    const tenantDb = new TenantDbService(prisma());
    const seenByA = await tenantDb.forTenant({ tenantId: a.tenantId, keyId: a.keyId, scopes: ["read"] }).auditLog.findMany();
    expect(seenByA.map((row) => row.tenantId)).toEqual([a.tenantId]);
    const seenByB = await tenantDb.forTenant({ tenantId: b.tenantId, keyId: b.keyId, scopes: ["read"] }).auditLog.findMany();
    expect(seenByB.map((row) => row.resourceId)).toEqual([b.keyId]);
  });

  it("cannot be made to write for another tenant", async () => {
    const a = await createTenantKey(prisma(), PEPPER, { name: "tenant-a" });
    const b = await createTenantKey(prisma(), PEPPER, { name: "tenant-b" });
    const client = new TenantDbService(prisma()).forTenant({ tenantId: a.tenantId, keyId: a.keyId, scopes: ["admin"] });
    await expect(
      recordAudit(client, { tenantId: b.tenantId, actorKeyId: null, action: "api_key.created", resourceType: "api_key", resourceId: "x" }),
    ).rejects.toThrow("tenant scope");
  });
});
