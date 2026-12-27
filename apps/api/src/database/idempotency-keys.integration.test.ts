import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, failure, shouldRunDatabaseTests, type TestDatabase } from "./test-database.js";

let db: TestDatabase;

describe.skipIf(!shouldRunDatabaseTests)("idempotency_keys table", { tags: ["integration"] }, () => {
  beforeAll(async () => {
    db = await createTestDatabase();
  }, 60_000);
  afterAll(async () => {
    await db.drop();
  });

  const tenant = async (): Promise<string> => {
    const { rows } = await db.pool.query<{ id: string }>(`INSERT INTO tenants (id, name) VALUES (gen_random_uuid(), 't') RETURNING id`);
    const [row] = rows;
    if (row === undefined) throw new Error("no tenant");
    return row.id;
  };
  const insert = (tenantId: string, key: string, status: number | null = null, body: string | null = null) =>
    db.pool.query(`INSERT INTO idempotency_keys (tenant_id, key, request_hash, response_status, response_body) VALUES ($1, $2, 'h', $3, $4)`, [
      tenantId,
      key,
      status,
      body,
    ]);

  it("lets two tenants use the same key, and refuses the same key twice in one tenant", async () => {
    const [a, b] = [await tenant(), await tenant()];
    await insert(a, "k1");
    await insert(b, "k1");
    expect(await failure(insert(a, "k1"))).toMatchObject({ code: "23505" });
  });

  it("refuses an empty key and a key over 255 characters, and accepts exactly 255", async () => {
    const t = await tenant();
    expect(await failure(insert(t, ""))).toMatchObject({ code: "23514", constraint: "idempotency_keys_key_length" });
    expect(await failure(insert(t, "k".repeat(256)))).toMatchObject({ code: "23514", constraint: "idempotency_keys_key_length" });
    await insert(t, "k".repeat(255));
  });

  it("accepts a running row and a finished one, and refuses a body without a status or a failure status", async () => {
    const t = await tenant();
    await insert(t, "running");
    await insert(t, "done", 201, '{"id":"x"}');
    await insert(t, "done-empty", 204);
    expect(await failure(insert(t, "no-status", null, "{}"))).toMatchObject({ constraint: "idempotency_keys_response_state" });
    expect(await failure(insert(t, "failed", 500, "{}"))).toMatchObject({ constraint: "idempotency_keys_response_state" });
    expect(await failure(insert(t, "client-error", 422))).toMatchObject({ constraint: "idempotency_keys_response_state" });
  });

  it("refuses a tenant that does not exist", async () => {
    expect(await failure(insert("00000000-0000-7000-8000-000000000000", "k"))).toMatchObject({ code: "23503" });
  });
});
