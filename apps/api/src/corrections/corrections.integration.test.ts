import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, fakeStrkey, fakeWasmHash, shouldRunDatabaseTests, type TestDatabase } from "../database/test-database.js";
import { customerBalance, reversalPayable, unattributedBalance, vaultHoldings, vaultOutflows } from "../ledger/balances.js";
import { postMovement } from "../ledger/movement-posting.js";
import { postPayment } from "../ledger/payment-posting.js";
import { accountAddress, contractAddress, eventIdAt } from "../testing/sac-events.js";
import { insertPaymentRow } from "../testing/payment-rows.js";
import { createTestApp, type TestApp } from "../testing/test-app.js";

/**
 * Manual corrections (P-05): a reversal and an adjustment add journals, never edit one. Real HTTP application, real
 * database: the history stays, the balances move by the compensating amount, and every correction is audited.
 */

let db: TestDatabase;
let api: TestApp;
let seed = 70_000;
const next = (): number => ++seed;

beforeAll(async () => {
  if (!shouldRunDatabaseTests) return;
  db = await createTestDatabase();
  api = await createTestApp(db.url, db.prisma);
}, 60_000);
afterAll(async () => {
  if (api) await api.close();
  if (db) await db.drop();
});

interface Body {
  id?: string;
  status?: string;
  code?: string;
  [key: string]: unknown;
}
const send = async (path: string, key: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: Body }> => {
  const res = await api.call(path, { method: "POST", key, body: body ?? {}, headers });
  return { status: res.status, body: (await res.json()) as Body };
};

async function setup(name: string) {
  const admin = await api.tenantKey(name, ["read", "write", "admin"]);
  const n = next() * 10;
  const asset = await db.prisma.asset.create({
    data: { network: "testnet", sacContractId: contractAddress(n), code: "MUXUSD", issuer: accountAddress(n), decimals: 7 },
  });
  const vault = await db.prisma.vault.create({
    data: { tenantId: admin.tenantId, network: "testnet", contractId: contractAddress(n + 1), wasmHash: fakeWasmHash(n), status: "verified" },
  });
  await db.prisma.vaultAsset.create({ data: { vaultId: vault.id, assetId: asset.id } });
  const customer = await db.prisma.customer.create({ data: { tenantId: admin.tenantId } });
  const destination = await db.prisma.destination.create({
    data: { tenantId: admin.tenantId, customerId: customer.id, vaultId: vault.id, muxId: "7", wAddress: fakeStrkey("W", n) },
  });
  return { key: admin.key, tenantId: admin.tenantId, assetId: asset.id, vaultId: vault.id, customerId: customer.id, destinationId: destination.id };
}
type World = Awaited<ReturnType<typeof setup>>;

/** A payment booked the way the indexer books it: the row, its payment journal. */
async function payment(w: World, amount: bigint, attributed: boolean): Promise<string> {
  const customerId = attributed ? w.customerId : null;
  const paymentId = await insertPaymentRow(db.pool, {
    tenantId: w.tenantId,
    vaultId: w.vaultId,
    assetId: w.assetId,
    amount: amount.toString(),
    customerId,
    destinationId: attributed ? w.destinationId : null,
  });
  await db.prisma.$transaction((tx) => postPayment(tx, { tenantId: w.tenantId, paymentId, vaultId: w.vaultId, assetId: w.assetId, amount, customerId }));
  return paymentId;
}

const balancesOf = async (w: World) => ({
  holdings: await vaultHoldings(db.prisma, w.vaultId, w.assetId),
  customer: await customerBalance(db.prisma, w.tenantId, w.customerId, w.assetId),
  unattributed: await unattributedBalance(db.prisma, w.vaultId, w.assetId),
  owedBack: await reversalPayable(db.prisma, w.vaultId, w.assetId),
});

/** What the chain would say the vault holds: payments in, refunds out. Faked here as a number the test keeps. */
async function refund(w: World, amount: bigint): Promise<void> {
  const eventId = eventIdAt(9_000_000 + next(), 0);
  await db.pool.query(
    `INSERT INTO raw_events (network, event_id, ledger, closed_at, tx_hash, contract_id, topics, value)
     SELECT v.network, $2, 1, now(), $3, a.sac_contract_id, '[]', 'AAAA' FROM vaults v, assets a WHERE v.id = $1 AND a.id = $4`,
    [w.vaultId, eventId, "cd".repeat(32), w.assetId],
  );
  const { rows } = await db.pool.query<{ id: string }>(
    `INSERT INTO vault_movements (id, tenant_id, network, event_id, vault_id, asset_id, kind, amount, counterparty, tx_hash, ledger, occurred_at)
     SELECT gen_random_uuid(), $1, v.network, $2, v.id, $4, 'outflow', $5, $6, $3, 1, now() FROM vaults v WHERE v.id = $7 RETURNING id`,
    [w.tenantId, eventId, "cd".repeat(32), w.assetId, amount.toString(), fakeStrkey("C", next()), w.vaultId],
  );
  const movementId = rows[0]?.id ?? "";
  await db.prisma.$transaction((tx) => postMovement(tx, { tenantId: w.tenantId, movementId, vaultId: w.vaultId, assetId: w.assetId, amount }));
}
const journalsOf = (paymentId: string) => db.prisma.journal.findMany({ where: { paymentId }, orderBy: { id: "asc" }, include: { postings: true } });

describe.skipIf(!shouldRunDatabaseTests)("manual corrections", { tags: ["integration"] }, () => {
  describe("rate limit", () => {
    it("counts a reversal and an adjustment against the strict per-key limit, since both move money in the books", async () => {
      const w = await setup("strict-limit");
      const id = await payment(w, 100n, false);
      api.rateLimitBuckets.length = 0;

      expect((await send(`/v1/payments/${id}/reversal`, w.key, { reason: "limit" })).status).toBe(200);
      expect(api.rateLimitBuckets.filter((bucket) => bucket.startsWith("strict:"))).toHaveLength(1);

      const adjustment = { vaultId: w.vaultId, assetId: w.assetId, customerId: w.customerId, amount: "1", direction: "debit_customer", reason: "limit" };
      await send("/v1/adjustments", w.key, adjustment);
      expect(api.rateLimitBuckets.filter((bucket) => bucket.startsWith("strict:"))).toHaveLength(2);
    });
  });

  describe("POST /v1/payments/:id/reversal", () => {
    it("reverses a confirmed payment: the journal stays, the customer gives the amount up and the holdings do not move", async () => {
      const w = await setup("reverse-confirmed");
      const id = await payment(w, 1500n, true);
      expect(await balancesOf(w)).toEqual({ holdings: 1500n, customer: 1500n, unattributed: 0n, owedBack: 0n });
      const before = await journalsOf(id);

      const { status, body } = await send(`/v1/payments/${id}/reversal`, w.key, { reason: "Chargeback of invoice 42" });

      expect(status).toBe(200);
      expect(body).toMatchObject({ id, status: "reversed", amount: "1500", customerId: w.customerId });
      expect(await balancesOf(w)).toEqual({ holdings: 1500n, customer: 0n, unattributed: 0n, owedBack: 1500n });
      const after = await journalsOf(id);
      expect(after.map((journal) => journal.kind)).toEqual(["payment", "reversal"]);
      expect(after[0]).toEqual(before[0]); // history intact: the payment journal and its postings are as they were
      expect(after[1]?.postings.map((posting) => posting.amount.toString()).sort()).toEqual(["-1500", "1500"]);
    });

    it("reverses an unattributed payment out of the unattributed pool", async () => {
      const w = await setup("reverse-unattributed");
      const id = await payment(w, 900n, false);
      expect(await balancesOf(w)).toEqual({ holdings: 900n, customer: 0n, unattributed: 900n, owedBack: 0n });

      expect((await send(`/v1/payments/${id}/reversal`, w.key, { reason: "Sent by mistake" })).status).toBe(200);

      expect(await balancesOf(w)).toEqual({ holdings: 900n, customer: 0n, unattributed: 0n, owedBack: 900n });
    });

    it("keeps the vault holdings equal to the chain through the whole cycle: payment, reversal, refund", async () => {
      const w = await setup("reverse-cycle");
      let chain = 0n;
      const gap = async (): Promise<bigint> => chain - (await vaultHoldings(db.prisma, w.vaultId, w.assetId));

      const id = await payment(w, 1500n, true);
      chain += 1500n;
      expect(await gap(), "payment confirmed").toBe(0n);

      expect((await send(`/v1/payments/${id}/reversal`, w.key, { reason: "Refund requested" })).status).toBe(200);
      expect(await gap(), "reversed, money still in the vault").toBe(0n);

      await refund(w, 1500n);
      chain -= 1500n;
      expect(await gap(), "refund sent and booked").toBe(0n);
      expect(await balancesOf(w)).toEqual({ holdings: 0n, customer: 0n, unattributed: 0n, owedBack: 1500n });
      expect(await vaultOutflows(db.prisma, w.vaultId, w.assetId)).toBe(1500n);
    });

    it("shows what is owed back apart in the vault balances, and not as credited to customers", async () => {
      const w = await setup("reverse-view");
      await payment(w, 300n, true);
      const id = await payment(w, 200n, true);
      await send(`/v1/payments/${id}/reversal`, w.key, { reason: "x" });

      const res = await api.call(`/v1/vaults/${w.vaultId}/balances`, { key: w.key });

      expect(((await res.json()) as { assets: unknown[] }).assets).toEqual([
        { assetId: w.assetId, total: "500", attributed: "300", unattributed: "0", owedBack: "200", outflows: "0" },
      ]);
    });

    it("answers 409 for a payment that is already reversed and books nothing the second time", async () => {
      const w = await setup("reverse-twice");
      const id = await payment(w, 10n, true);
      await payment(w, 500n, true); // the customer still holds enough, so only the status can refuse the second reversal
      expect((await send(`/v1/payments/${id}/reversal`, w.key, { reason: "first" })).status).toBe(200);

      const second = await send(`/v1/payments/${id}/reversal`, w.key, { reason: "second" });

      expect(second.status).toBe(409);
      expect((await journalsOf(id)).map((journal) => journal.kind)).toEqual(["payment", "reversal"]);
      expect(await db.prisma.auditLog.count({ where: { tenantId: w.tenantId, action: "payment.reversed" } })).toBe(1);
    });

    it("lets only one of two concurrent reversals through", async () => {
      const w = await setup("reverse-race");
      const id = await payment(w, 77n, true);
      await payment(w, 500n, true); // enough left that the balance never refuses: the lock and the status do

      const results = await Promise.all([1, 2, 3, 4].map((n) => send(`/v1/payments/${id}/reversal`, w.key, { reason: `race ${n}` })));

      expect(results.map((result) => result.status).sort()).toEqual([200, 409, 409, 409]);
      expect(await balancesOf(w)).toEqual({ holdings: 577n, customer: 500n, unattributed: 0n, owedBack: 77n });
      expect(await journalsOf(id)).toHaveLength(2);
    });

    it("writes one audit row with the actor and the reason, in the same transaction", async () => {
      const w = await setup("reverse-audit");
      const id = await payment(w, 5n, true);
      await send(`/v1/payments/${id}/reversal`, w.key, { reason: "Duplicate of payment 41" });

      const rows = await db.prisma.auditLog.findMany({ where: { tenantId: w.tenantId, action: "payment.reversed" } });

      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ resourceType: "payment", resourceId: id });
      expect(rows[0]?.actorKeyId).not.toBeNull();
      expect(rows[0]?.details).toMatchObject({ reason: "Duplicate of payment 41", previousStatus: "confirmed", amount: "5" });
    });

    it("queues payment.reversed for the endpoints that subscribe to it, and for no one else", async () => {
      const w = await setup("reverse-webhook");
      const endpoint = (events: string[]) =>
        db.prisma.webhookEndpoint.create({
          data: {
            tenantId: w.tenantId,
            url: `https://hooks.example.test/${next()}`,
            events,
            secretCiphertext: new Uint8Array(40),
            secretKeyId: `k_${"0".repeat(16)}`,
          },
        });
      const subscribed = await endpoint(["payment.reversed"]);
      await endpoint(["payment.confirmed"]);
      const id = await payment(w, 12n, true);

      await send(`/v1/payments/${id}/reversal`, w.key, { reason: "x" });

      const events = await db.prisma.webhookEvent.findMany({ where: { paymentId: id, type: "payment.reversed" } });
      expect(events).toHaveLength(1);
      expect(events[0]?.payload).toMatchObject({ type: "payment.reversed", data: { id, status: "reversed", amount: "12", customerId: w.customerId } });
      const deliveries = await db.prisma.webhookDelivery.findMany({ where: { eventId: events[0]?.id ?? "" } });
      expect(deliveries.map((delivery) => delivery.endpointId)).toEqual([subscribed.id]);
    });

    it("refuses when the customer no longer holds the money, and leaves everything as it was", async () => {
      const w = await setup("reverse-spent");
      const id = await payment(w, 100n, true);
      await payment(w, 50n, false); // the pool holds 50, so the adjustment below can move it
      expect(
        (
          await send("/v1/adjustments", w.key, {
            vaultId: w.vaultId,
            assetId: w.assetId,
            customerId: w.customerId,
            amount: "100",
            direction: "debit_customer",
            reason: "moved",
          })
        ).status,
      ).toBe(201);

      const refused = await send(`/v1/payments/${id}/reversal`, w.key, { reason: "too late" });

      expect(refused.status).toBe(409);
      expect((await db.prisma.payment.findUniqueOrThrow({ where: { id } })).status).toBe("confirmed");
      expect(await journalsOf(id)).toHaveLength(1);
    });

    it("answers 404 for another tenant's payment and an unknown id, and 400 without a reason", async () => {
      const mine = await setup("reverse-mine");
      const other = await setup("reverse-other");
      const theirs = await payment(other, 1n, true);

      expect((await send(`/v1/payments/${theirs}/reversal`, mine.key, { reason: "x" })).status).toBe(404);
      expect((await send(`/v1/payments/${crypto.randomUUID()}/reversal`, mine.key, { reason: "x" })).status).toBe(404);
      expect((await send(`/v1/payments/${await payment(mine, 1n, true)}/reversal`, mine.key, {})).status).toBe(400);
      expect((await db.prisma.payment.findUniqueOrThrow({ where: { id: theirs } })).status).toBe("confirmed");
    });

    it("needs the admin scope", async () => {
      const w = await setup("reverse-scope");
      const id = await payment(w, 1n, true);
      const writer = await api.tenantKey("reverse-writer"); // read and write only

      expect((await send(`/v1/payments/${id}/reversal`, writer.key, { reason: "x" })).status).toBe(403);
      expect((await send(`/v1/payments/${id}/reversal`, "mp_test_nope", { reason: "x" })).status).toBe(401);
    });

    it("replays the same answer for the same Idempotency-Key", async () => {
      const w = await setup("reverse-idempotent");
      const id = await payment(w, 3n, true);
      const headers = { "idempotency-key": "reverse-once" };

      const first = await send(`/v1/payments/${id}/reversal`, w.key, { reason: "x" }, headers);
      const again = await send(`/v1/payments/${id}/reversal`, w.key, { reason: "x" }, headers);

      expect([first.status, again.status]).toEqual([200, 200]);
      expect(again.body).toEqual(first.body);
      expect(await journalsOf(id)).toHaveLength(2);
    });
  });

  describe("POST /v1/adjustments", () => {
    const adjustment = (w: World, amount: string, direction: "credit_customer" | "debit_customer") => ({
      vaultId: w.vaultId,
      assetId: w.assetId,
      customerId: w.customerId,
      amount,
      direction,
      reason: "Payer used the wrong address; invoice 9",
    });

    it("moves money from the unattributed pool to a customer and back, leaving the vault holdings alone", async () => {
      const w = await setup("adjust-roundtrip");
      await payment(w, 1000n, false);

      const credited = await send("/v1/adjustments", w.key, adjustment(w, "400", "credit_customer"));
      expect(credited.status).toBe(201);
      expect(credited.body).toMatchObject({ amount: "400", direction: "credit_customer" });
      expect(await balancesOf(w)).toEqual({ holdings: 1000n, customer: 400n, unattributed: 600n, owedBack: 0n });

      expect((await send("/v1/adjustments", w.key, adjustment(w, "150", "debit_customer"))).status).toBe(201);
      expect(await balancesOf(w)).toEqual({ holdings: 1000n, customer: 250n, unattributed: 750n, owedBack: 0n });

      const journals = await db.prisma.journal.findMany({ where: { tenantId: w.tenantId, kind: "adjustment" }, include: { postings: true } });
      expect(journals).toHaveLength(2);
      for (const journal of journals) {
        expect(journal).toMatchObject({ paymentId: null, movementId: null });
        expect(journal.postings.reduce((sum, posting) => sum + BigInt(posting.amount.toString()), 0n)).toBe(0n);
      }
    });

    it("refuses to take more than the pool or the customer holds", async () => {
      const w = await setup("adjust-limits");
      await payment(w, 100n, false);

      expect((await send("/v1/adjustments", w.key, adjustment(w, "101", "credit_customer"))).status).toBe(409);
      expect((await send("/v1/adjustments", w.key, adjustment(w, "1", "debit_customer"))).status).toBe(409);
      expect((await send("/v1/adjustments", w.key, adjustment(w, "100", "credit_customer"))).status).toBe(201);
      expect(await balancesOf(w)).toEqual({ holdings: 100n, customer: 100n, unattributed: 0n, owedBack: 0n });
      expect((await send("/v1/adjustments", w.key, adjustment(w, "1", "credit_customer"))).status).toBe(409);
    });

    it("never overdraws the pool when requests race", async () => {
      const w = await setup("adjust-race");
      await payment(w, 100n, false);

      const results = await Promise.all(Array.from({ length: 6 }, () => send("/v1/adjustments", w.key, adjustment(w, "40", "credit_customer"))));

      expect(results.map((result) => result.status).sort()).toEqual([201, 201, 409, 409, 409, 409]);
      expect(await balancesOf(w)).toEqual({ holdings: 100n, customer: 80n, unattributed: 20n, owedBack: 0n });
    });

    it("audits the adjustment with its reason and amount", async () => {
      const w = await setup("adjust-audit");
      await payment(w, 10n, false);
      const { body } = await send("/v1/adjustments", w.key, adjustment(w, "10", "credit_customer"));

      const rows = await db.prisma.auditLog.findMany({ where: { tenantId: w.tenantId, action: "ledger.adjusted" } });

      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ resourceType: "journal", resourceId: body.id });
      expect(rows[0]?.details).toMatchObject({
        reason: "Payer used the wrong address; invoice 9",
        amount: "10",
        direction: "credit_customer",
        customerId: w.customerId,
      });
    });

    it("answers 404 for another tenant's customer or vault, or an asset the vault does not hold", async () => {
      const mine = await setup("adjust-mine");
      const other = await setup("adjust-other");

      expect((await send("/v1/adjustments", mine.key, { ...adjustment(mine, "1", "credit_customer"), customerId: other.customerId })).status).toBe(404);
      expect((await send("/v1/adjustments", mine.key, { ...adjustment(mine, "1", "credit_customer"), vaultId: other.vaultId })).status).toBe(404);
      expect((await send("/v1/adjustments", mine.key, { ...adjustment(mine, "1", "credit_customer"), assetId: other.assetId })).status).toBe(404);
    });

    it("rejects an amount that is not a positive integer string, a missing reason and an unknown direction", async () => {
      const w = await setup("adjust-validation");
      for (const bad of [
        { amount: "0" },
        { amount: "-5" },
        { amount: "1.5" },
        { amount: "170141183460469231731687303715884105728" },
        { reason: "" },
        { direction: "sideways" },
      ]) {
        expect((await send("/v1/adjustments", w.key, { ...adjustment(w, "1", "credit_customer"), ...bad })).status, JSON.stringify(bad)).toBe(400);
      }
    });

    it("needs the admin scope", async () => {
      const w = await setup("adjust-scope");
      const writer = await api.tenantKey("adjust-writer");
      expect((await send("/v1/adjustments", writer.key, adjustment(w, "1", "credit_customer"))).status).toBe(403);
    });
  });
});
