import type { QueryResultRow } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, failure, fakeStrkey, fakeWasmHash, shouldRunDatabaseTests, type TestDatabase } from "../database/test-database.js";
import { insertPaymentRow } from "../testing/payment-rows.js";
import { canTransition, PAYMENT_STATUSES, type PaymentStatus } from "./payment-status.js";

let db: TestDatabase;
let seed = 9100;
const next = () => ++seed;

beforeAll(async () => {
  if (shouldRunDatabaseTests) db = await createTestDatabase();
}, 60_000);
afterAll(async () => {
  if (db) await db.drop();
});

const q = <R extends QueryResultRow = Record<string, unknown>>(text: string, values: unknown[] = []) => db.pool.query<R>(text, values);
async function insertedId(text: string, values: unknown[]): Promise<string> {
  const [row] = (await q<{ id: string }>(text, values)).rows;
  if (row === undefined) throw new Error("query returned no rows");
  return row.id;
}

async function world() {
  const tenantId = await insertedId(`INSERT INTO tenants (id, name) VALUES (gen_random_uuid(), $1) RETURNING id`, [`t${next()}`]);
  const customerId = await insertedId(`INSERT INTO customers (id, tenant_id) VALUES (gen_random_uuid(), $1) RETURNING id`, [tenantId]);
  const otherCustomerId = await insertedId(`INSERT INTO customers (id, tenant_id) VALUES (gen_random_uuid(), $1) RETURNING id`, [tenantId]);
  const n = next();
  const assetId = await insertedId(
    `INSERT INTO assets (id, network, sac_contract_id, code, decimals) VALUES (gen_random_uuid(), 'testnet', $1, 'MUXUSD', 7) RETURNING id`,
    [fakeStrkey("C", n)],
  );
  const vaultId = await insertedId(
    `INSERT INTO vaults (id, tenant_id, network, contract_id, wasm_hash) VALUES (gen_random_uuid(), $1, 'testnet', $2, $3) RETURNING id`,
    [tenantId, fakeStrkey("C", n + 1000), fakeWasmHash(n)],
  );
  return { tenantId, customerId, otherCustomerId, assetId, vaultId };
}

type World = Awaited<ReturnType<typeof world>>;

async function paymentIn(w: World, status: PaymentStatus): Promise<string> {
  return insertPaymentRow(db.pool, {
    tenantId: w.tenantId,
    vaultId: w.vaultId,
    assetId: w.assetId,
    status,
    customerId: status === "unattributed" ? null : w.customerId,
  });
}

/** An unattributed payment needs a customer to become confirmed; every other move leaves the customer alone. */
async function move(w: World, id: string, from: PaymentStatus, to: PaymentStatus) {
  return from === "unattributed" && to === "confirmed"
    ? q(`UPDATE payments SET status = 'confirmed', customer_id = $2 WHERE id = $1`, [id, w.customerId])
    : q(`UPDATE payments SET status = $2::payment_status WHERE id = $1`, [id, to]);
}

const statusOf = async (id: string) =>
  (await q<{ status: string; customer_id: string | null }>(`SELECT status, customer_id FROM payments WHERE id = $1`, [id])).rows[0];

describe.skipIf(!shouldRunDatabaseTests)("payment status transitions in the database", { tags: ["integration"] }, () => {
  const pairs = PAYMENT_STATUSES.flatMap((from) => PAYMENT_STATUSES.filter((to) => to !== from).map((to) => [from, to] as const));

  it.each(pairs)("%s -> %s is accepted exactly when canTransition says so", async (from, to) => {
    const w = await world();
    const id = await paymentIn(w, from);
    const error = await failure(move(w, id, from, to));
    if (canTransition(from, to)) {
      expect(error).toBeUndefined();
      expect((await statusOf(id))?.status).toBe(to);
    } else {
      expect(error).toMatchObject({ code: "23000" });
      expect(error?.message).toContain("cannot become");
      expect((await statusOf(id))?.status).toBe(from);
    }
  });

  it("refuses a payment confirmed without a customer", async () => {
    const w = await world();
    const id = await paymentIn(w, "unattributed");
    const error = await failure(q(`UPDATE payments SET status = 'confirmed' WHERE id = $1`, [id]));
    expect(error?.message).toContain("payments_confirmed_has_customer");
    expect((await statusOf(id))?.status).toBe("unattributed");
  });

  it("refuses to insert a confirmed payment without a customer, or an unattributed one with a customer", async () => {
    const w = await world();
    const confirmed = await failure(
      insertPaymentRow(db.pool, { tenantId: w.tenantId, vaultId: w.vaultId, assetId: w.assetId, status: "confirmed", customerId: null }),
    );
    expect(confirmed?.message).toContain("payments_confirmed_has_customer");
    const unattributed = await failure(
      insertPaymentRow(db.pool, { tenantId: w.tenantId, vaultId: w.vaultId, assetId: w.assetId, status: "unattributed", customerId: w.customerId }),
    );
    expect(unattributed?.message).toContain("payments_unattributed_has_no_customer");
  });

  it("gives a customer only to an unattributed payment that becomes confirmed", async () => {
    const w = await world();
    const id = await paymentIn(w, "unattributed");
    await q(`UPDATE payments SET status = 'confirmed', customer_id = $2 WHERE id = $1`, [id, w.customerId]);
    expect(await statusOf(id)).toMatchObject({ status: "confirmed", customer_id: w.customerId });
  });

  it("does not let a confirmed payment change customer, with or without a status change", async () => {
    const w = await world();
    const id = await paymentIn(w, "confirmed");
    const sameStatus = await failure(q(`UPDATE payments SET customer_id = $2 WHERE id = $1`, [id, w.otherCustomerId]));
    expect(sameStatus?.message).toContain("only when an unattributed payment is confirmed");
    const reversing = await failure(q(`UPDATE payments SET status = 'reversed', customer_id = $2 WHERE id = $1`, [id, w.otherCustomerId]));
    expect(reversing?.message).toContain("keeps its customer");
    expect(await statusOf(id)).toMatchObject({ status: "confirmed", customer_id: w.customerId });
  });

  it("does not let a confirmed or reversed payment change its destination either, whatever the status does", async () => {
    const w = await world();
    const destinationId = await insertedId(
      `INSERT INTO destinations (id, tenant_id, customer_id, vault_id, mux_id, w_address) VALUES (gen_random_uuid(), $1, $2, $3, $4, $5) RETURNING id`,
      [w.tenantId, w.customerId, w.vaultId, String(next()), fakeStrkey("W", next())],
    );
    const destinationOf = async (id: string) =>
      (await q<{ destination_id: string | null }>(`SELECT destination_id FROM payments WHERE id = $1`, [id])).rows[0]?.destination_id;
    const confirmed = await insertPaymentRow(db.pool, {
      tenantId: w.tenantId,
      vaultId: w.vaultId,
      assetId: w.assetId,
      status: "confirmed",
      customerId: w.customerId,
      destinationId,
    });

    const sameStatus = await failure(q(`UPDATE payments SET destination_id = NULL WHERE id = $1`, [confirmed]));
    expect(sameStatus).toMatchObject({ code: "23000" });
    expect(sameStatus?.message).toContain("only when an unattributed payment is confirmed");
    const reversing = await failure(q(`UPDATE payments SET status = 'reversed', destination_id = NULL WHERE id = $1`, [confirmed]));
    expect(reversing).toMatchObject({ code: "23000" });
    expect(reversing?.message).toContain("keeps its customer and destination");
    expect(await destinationOf(confirmed)).toBe(destinationId);

    await q(`UPDATE payments SET status = 'reversed' WHERE id = $1`, [confirmed]);
    const afterReversal = await failure(q(`UPDATE payments SET destination_id = NULL WHERE id = $1`, [confirmed]));
    expect(afterReversal).toMatchObject({ code: "23000" });
    expect(await destinationOf(confirmed)).toBe(destinationId);
  });

  it("refuses a change of customer with the integrity-constraint code on every path", async () => {
    const w = await world();
    const confirmed = await paymentIn(w, "confirmed");
    const sameStatus = await failure(q(`UPDATE payments SET customer_id = $2 WHERE id = $1`, [confirmed, w.otherCustomerId]));
    const reversing = await failure(q(`UPDATE payments SET status = 'reversed', customer_id = $2 WHERE id = $1`, [confirmed, w.otherCustomerId]));
    expect([sameStatus?.code, reversing?.code]).toEqual(["23000", "23000"]);
  });

  it("does not let an unattributed payment get a customer without being confirmed", async () => {
    const w = await world();
    const id = await paymentIn(w, "unattributed");
    const error = await failure(q(`UPDATE payments SET customer_id = $2 WHERE id = $1`, [id, w.customerId]));
    expect(error).toBeDefined();
    expect((await statusOf(id))?.customer_id).toBeNull();
  });

  it("keeps what a reversed payment had", async () => {
    const w = await world();
    const id = await paymentIn(w, "confirmed");
    await q(`UPDATE payments SET status = 'reversed' WHERE id = $1`, [id]);
    expect(await statusOf(id)).toMatchObject({ status: "reversed", customer_id: w.customerId });
    expect(await failure(q(`UPDATE payments SET customer_id = NULL WHERE id = $1`, [id]))).toBeDefined();
    expect(await failure(q(`UPDATE payments SET status = 'confirmed' WHERE id = $1`, [id]))).toBeDefined();
  });

  it("lets an update that changes neither status nor owner through", async () => {
    const w = await world();
    const id = await paymentIn(w, "confirmed");
    expect(await failure(q(`UPDATE payments SET status = 'confirmed' WHERE id = $1`, [id]))).toBeUndefined();
  });
});
