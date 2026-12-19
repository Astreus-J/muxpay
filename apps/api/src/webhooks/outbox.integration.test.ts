import { WebhookEventSchema } from "@muxpay/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase, failure, fakeStrkey, fakeWasmHash, shouldRunDatabaseTests, type TestDatabase } from "../database/test-database.js";
import { insertPaymentRow } from "../testing/payment-rows.js";
import { accountAddress, contractAddress } from "../testing/sac-events.js";
import { dedupeKeyOf, enqueuePaymentEvents, type PaymentToAnnounce } from "./outbox.js";

/**
 * The outbox against a real Postgres (W-03): what is written for a payment, who it fans out to, that a replay writes
 * nothing, that a rollback leaves nothing, and what the table itself refuses.
 */

let db: TestDatabase;
let seed = 50_000;
const next = (): number => ++seed;
const KEY_ID = `k_${"0".repeat(16)}`;

interface Tenant {
  tenantId: string;
  vaultId: string;
  customerId: string;
  destinationId: string;
}
interface World {
  assetId: string;
  a: Tenant;
  b: Tenant;
}

async function tenantWith(assetId: string): Promise<Tenant> {
  const n = next();
  const tenantId = (await db.prisma.tenant.create({ data: { name: `t${n}` } })).id;
  const vaultId = (
    await db.prisma.vault.create({ data: { tenantId, network: "testnet", contractId: contractAddress(n), wasmHash: fakeWasmHash(n), status: "verified" } })
  ).id;
  await db.prisma.vaultAsset.create({ data: { vaultId, assetId } });
  const customerId = (await db.prisma.customer.create({ data: { tenantId } })).id;
  const destinationId = (await db.prisma.destination.create({ data: { tenantId, customerId, vaultId, muxId: "7", wAddress: fakeStrkey("W", n) } })).id;
  return { tenantId, vaultId, customerId, destinationId };
}

async function world(): Promise<World> {
  const n = next();
  const assetId = (
    await db.prisma.asset.create({ data: { network: "testnet", sacContractId: contractAddress(n), code: "MUXUSD", issuer: accountAddress(n), decimals: 7 } })
  ).id;
  return { assetId, a: await tenantWith(assetId), b: await tenantWith(assetId) };
}

const ALL = ["payment.confirmed", "payment.unattributed", "reconciliation.mismatch"];

async function endpoint(tenantId: string, events: string[], status: "active" | "disabled" = "active"): Promise<string> {
  const row = await db.prisma.webhookEndpoint.create({
    data: {
      tenantId,
      url: `https://hooks.example.test/${next()}`,
      events,
      status,
      disabledAt: status === "disabled" ? new Date() : null,
      secretCiphertext: new Uint8Array(40),
      secretKeyId: KEY_ID,
    },
  });
  return row.id;
}

type Kind = "confirmed" | "unattributed";
/** A booked payment, as the matcher would have booked it, and what the outbox is told about it. */
async function booked(w: World, t: Tenant, kind: Kind, patch: { fromAddress?: string | null; amount?: string } = {}): Promise<PaymentToAnnounce> {
  const paymentId = await insertPaymentRow(db.pool, {
    tenantId: t.tenantId,
    vaultId: t.vaultId,
    assetId: w.assetId,
    status: kind,
    customerId: kind === "confirmed" ? t.customerId : null,
    destinationId: kind === "confirmed" ? t.destinationId : null,
    fromAddress: patch.fromAddress === undefined ? accountAddress(next()) : patch.fromAddress,
    ...(patch.amount === undefined ? {} : { amount: patch.amount }),
  });
  const row = await db.prisma.payment.findUniqueOrThrow({ where: { id: paymentId } });
  return {
    paymentId,
    tenantId: row.tenantId,
    status: kind,
    customerId: row.customerId,
    destinationId: row.destinationId,
    vaultId: row.vaultId,
    assetId: row.assetId,
    amount: BigInt(row.amount.toFixed(0)),
    from: row.fromAddress,
    txHash: row.txHash,
    ledger: row.ledger,
    eventId: row.eventId,
    occurredAt: row.occurredAt,
  };
}

/** Runs the outbox in its own transaction, as the indexer's page transaction would. */
const enqueue = (payments: PaymentToAnnounce[], options: Parameters<typeof enqueuePaymentEvents>[2] = {}) =>
  db.prisma.$transaction((tx) => enqueuePaymentEvents(tx, payments, options));

const eventsOf = (tenantId: string) => db.prisma.webhookEvent.findMany({ where: { tenantId }, orderBy: { id: "asc" } });
const deliveriesOf = (tenantId: string) => db.prisma.webhookDelivery.findMany({ where: { tenantId }, orderBy: { id: "asc" } });

describe.skipIf(!shouldRunDatabaseTests)("the webhook outbox", { tags: ["integration"] }, () => {
  beforeAll(async () => {
    db = await createTestDatabase();
  }, 60_000);
  afterAll(async () => {
    if (db) await db.drop();
  });

  describe("what a payment writes", () => {
    it("writes its event and one pending delivery for the endpoint subscribed to it", async () => {
      const w = await world();
      const ep = await endpoint(w.a.tenantId, ["payment.confirmed"]);
      const p = await booked(w, w.a, "confirmed");

      const before = Date.now();
      const result = await enqueue([p]);

      expect(result).toEqual({ events: 1, deliveries: 1 });
      const [event] = await eventsOf(w.a.tenantId);
      expect(event).toMatchObject({ tenantId: w.a.tenantId, type: "payment.confirmed", paymentId: p.paymentId, dedupeKey: `payment.confirmed:${p.paymentId}` });
      expect(event?.id).toMatch(/^evt_[0-9a-f]{32}$/);
      const [delivery] = await deliveriesOf(w.a.tenantId);
      expect(delivery).toMatchObject({
        tenantId: w.a.tenantId,
        eventId: event?.id,
        endpointId: ep,
        status: "pending",
        attemptCount: 0,
        lastStatusCode: null,
        lastError: null,
        deliveredAt: null,
      });
      // Due at once: the first attempt is not delayed.
      expect(delivery?.nextAttemptAt?.getTime()).toBeGreaterThanOrEqual(before - 5_000);
      expect(delivery?.nextAttemptAt?.getTime()).toBeLessThanOrEqual(Date.now() + 5_000);
    });

    it("stores the whole envelope, which the published schema accepts and which names the payment", async () => {
      const w = await world();
      await endpoint(w.a.tenantId, ["payment.confirmed"]);
      const p = await booked(w, w.a, "confirmed", { amount: "123456789" });

      await enqueue([p]);

      const [event] = await eventsOf(w.a.tenantId);
      const envelope = WebhookEventSchema.parse(event?.payload);
      expect(envelope).toMatchObject({ id: event?.id, type: "payment.confirmed", api_version: "v1" });
      expect(envelope.created_at).toBe(event?.createdAt.toISOString());
      expect(envelope.data).toMatchObject({
        id: p.paymentId,
        status: "confirmed",
        customerId: w.a.customerId,
        destinationId: w.a.destinationId,
        vaultId: w.a.vaultId,
        assetId: w.assetId,
        amount: "123456789",
        from: p.from,
        txHash: p.txHash,
        ledger: p.ledger,
        eventId: p.eventId,
        occurredAt: p.occurredAt.toISOString(),
      });
    });

    it("announces an unattributed payment as payment.unattributed, with no customer", async () => {
      const w = await world();
      await endpoint(w.a.tenantId, ["payment.unattributed"]);
      const p = await booked(w, w.a, "unattributed");

      expect(await enqueue([p])).toEqual({ events: 1, deliveries: 1 });

      const [event] = await eventsOf(w.a.tenantId);
      expect(event).toMatchObject({ type: "payment.unattributed", dedupeKey: `payment.unattributed:${p.paymentId}` });
      expect(WebhookEventSchema.parse(event?.payload).data).toMatchObject({ status: "unattributed", customerId: null, destinationId: null });
    });

    it("announces a mint, which has no sender, with from = null", async () => {
      const w = await world();
      await endpoint(w.a.tenantId, ["payment.confirmed", "payment.unattributed"]);
      const confirmed = await booked(w, w.a, "confirmed", { fromAddress: null });
      const loose = await booked(w, w.a, "unattributed", { fromAddress: null });

      await enqueue([confirmed, loose]);

      const events = await eventsOf(w.a.tenantId);
      expect(events).toHaveLength(2);
      for (const event of events) expect(WebhookEventSchema.parse(event.payload).data).toMatchObject({ from: null });
    });

    it("keeps the event even when nobody is subscribed: the outbox is the record, and there is nobody to deliver to", async () => {
      const w = await world();
      const p = await booked(w, w.a, "confirmed");

      expect(await enqueue([p])).toEqual({ events: 1, deliveries: 0 });

      expect(await eventsOf(w.a.tenantId)).toHaveLength(1);
      expect(await deliveriesOf(w.a.tenantId)).toEqual([]);
    });

    it("does nothing for an empty list", async () => {
      expect(await enqueue([])).toEqual({ events: 0, deliveries: 0 });
    });

    it("stamps every event of one call with one clock reading, and uses the ids it is given", async () => {
      const w = await world();
      const p1 = await booked(w, w.a, "confirmed");
      const p2 = await booked(w, w.a, "unattributed");
      const at = new Date("2026-12-19T12:00:00.000Z");
      const ids = ["evt_" + "a".repeat(32), "evt_" + "b".repeat(32)];

      await enqueue([p1, p2], { now: () => at, newEventId: () => ids.shift() ?? "evt_missing" });

      const events = await eventsOf(w.a.tenantId);
      expect(events.map((e) => e.id)).toEqual(["evt_" + "a".repeat(32), "evt_" + "b".repeat(32)]);
      expect(events.map((e) => e.createdAt.toISOString())).toEqual([at.toISOString(), at.toISOString()]);
      expect(events.map((e) => (e.payload as { created_at: string }).created_at)).toEqual([at.toISOString(), at.toISOString()]);
    });
  });

  describe("who receives it (the fan-out)", () => {
    it("goes to the active endpoints of the payment's tenant that are subscribed to the type, and to no other", async () => {
      const w = await world();
      const onlyConfirmed = await endpoint(w.a.tenantId, ["payment.confirmed"]);
      const everything = await endpoint(w.a.tenantId, ALL);
      await endpoint(w.a.tenantId, ["payment.unattributed"]); // active, but another type
      await endpoint(w.a.tenantId, ["payment.confirmed"], "disabled"); // subscribed, but disabled
      await endpoint(w.b.tenantId, ["payment.confirmed"]); // subscribed, but another tenant's
      const p = await booked(w, w.a, "confirmed");

      const result = await enqueue([p]);

      expect(result).toEqual({ events: 1, deliveries: 2 });
      expect((await deliveriesOf(w.a.tenantId)).map((d) => d.endpointId).sort()).toEqual([onlyConfirmed, everything].sort());
      expect(await deliveriesOf(w.b.tenantId)).toEqual([]);
      expect(await eventsOf(w.b.tenantId)).toEqual([]);
    });

    it("sends a payment.unattributed only to endpoints subscribed to that type", async () => {
      const w = await world();
      await endpoint(w.a.tenantId, ["payment.confirmed"]);
      const wanted = await endpoint(w.a.tenantId, ["payment.unattributed"]);
      const p = await booked(w, w.a, "unattributed");

      await enqueue([p]);

      expect((await deliveriesOf(w.a.tenantId)).map((d) => d.endpointId)).toEqual([wanted]);
    });

    it("keeps each tenant's events to its own endpoints when one call carries payments of both", async () => {
      const w = await world();
      const epA = await endpoint(w.a.tenantId, ["payment.confirmed"]);
      const epB1 = await endpoint(w.b.tenantId, ["payment.confirmed"]);
      const epB2 = await endpoint(w.b.tenantId, ALL);
      const pa = await booked(w, w.a, "confirmed");
      const pb = await booked(w, w.b, "confirmed");

      expect(await enqueue([pa, pb])).toEqual({ events: 2, deliveries: 3 });

      const [eventA] = await eventsOf(w.a.tenantId);
      const eventsB = await eventsOf(w.b.tenantId);
      expect((await deliveriesOf(w.a.tenantId)).map((d) => [d.eventId, d.endpointId])).toEqual([[eventA?.id, epA]]);
      expect((await deliveriesOf(w.b.tenantId)).map((d) => [d.eventId, d.endpointId]).sort()).toEqual(
        [
          [eventsB[0]?.id, epB1],
          [eventsB[0]?.id, epB2],
        ].sort(),
      );
    });

    it("does not give a past event to an endpoint created after it", async () => {
      const w = await world();
      const early = await endpoint(w.a.tenantId, ["payment.confirmed"]);
      const p = await booked(w, w.a, "confirmed");
      await enqueue([p]);

      const late = await endpoint(w.a.tenantId, ["payment.confirmed"]);
      // The same payment announced again (a replay) is still not delivered to it...
      expect(await enqueue([p])).toEqual({ events: 0, deliveries: 0 });
      // ...and a new payment is.
      const p2 = await booked(w, w.a, "confirmed");
      await enqueue([p2]);

      const deliveries = await deliveriesOf(w.a.tenantId);
      const [first, second] = await eventsOf(w.a.tenantId);
      const sent = (eventId: string | undefined) => deliveries.filter((d) => d.eventId === eventId).map((d) => d.endpointId);
      expect(sent(first?.id)).toEqual([early]);
      expect(sent(second?.id).sort()).toEqual([early, late].sort());
    });

    it("keeps the deliveries of an endpoint disabled afterwards: the worker, not the outbox, decides what to do with them", async () => {
      const w = await world();
      const ep = await endpoint(w.a.tenantId, ["payment.confirmed"]);
      await enqueue([await booked(w, w.a, "confirmed")]);

      await db.prisma.webhookEndpoint.update({ where: { id: ep }, data: { status: "disabled", disabledAt: new Date() } });

      expect(await deliveriesOf(w.a.tenantId)).toHaveLength(1);
    });
  });

  describe("replays", () => {
    it("creates no extra event and no extra delivery when the same payments are announced again", async () => {
      const w = await world();
      await endpoint(w.a.tenantId, ["payment.confirmed", "payment.unattributed"]);
      await endpoint(w.a.tenantId, ["payment.confirmed"]);
      const payments = [await booked(w, w.a, "confirmed"), await booked(w, w.a, "unattributed"), await booked(w, w.a, "confirmed")];

      expect(await enqueue(payments)).toEqual({ events: 3, deliveries: 5 });
      const events = await eventsOf(w.a.tenantId);
      const deliveries = await deliveriesOf(w.a.tenantId);

      for (let replay = 0; replay < 3; replay++) expect(await enqueue(payments)).toEqual({ events: 0, deliveries: 0 });

      // Not only the same number of rows: the same rows, so an event id a tenant has seen is never replaced.
      expect(await eventsOf(w.a.tenantId)).toEqual(events);
      expect(await deliveriesOf(w.a.tenantId)).toEqual(deliveries);
    });

    it("announces only the new ones when a replay is mixed with payments not announced yet", async () => {
      const w = await world();
      await endpoint(w.a.tenantId, ["payment.confirmed"]);
      const old = await booked(w, w.a, "confirmed");
      await enqueue([old]);
      const fresh = await booked(w, w.a, "confirmed");

      expect(await enqueue([old, fresh])).toEqual({ events: 1, deliveries: 1 });

      expect(await eventsOf(w.a.tenantId)).toHaveLength(2);
      expect(await deliveriesOf(w.a.tenantId)).toHaveLength(2);
    });

    it("announces one payment as each kind it is, once: the key carries the type", async () => {
      const w = await world();
      const p = await booked(w, w.a, "confirmed");
      await enqueue([p]);
      // The same payment announced as another kind is another event: nothing makes it the same one.
      await enqueue([{ ...p, status: "unattributed", customerId: null, destinationId: null }]);

      expect((await eventsOf(w.a.tenantId)).map((e) => e.dedupeKey).sort()).toEqual(
        [dedupeKeyOf("payment.confirmed", p.paymentId), dedupeKeyOf("payment.unattributed", p.paymentId)].sort(),
      );
    });
  });

  describe("a failure before the commit", () => {
    it("leaves no event and no delivery when the transaction fails after the outbox wrote", async () => {
      const w = await world();
      await endpoint(w.a.tenantId, ["payment.confirmed"]);
      const p = await booked(w, w.a, "confirmed");

      await expect(
        db.prisma.$transaction(async (tx) => {
          expect(await enqueuePaymentEvents(tx, [p])).toEqual({ events: 1, deliveries: 1 });
          expect(await tx.webhookEvent.count({ where: { tenantId: w.a.tenantId } })).toBe(1); // written, inside the transaction
          throw new Error("crash before commit");
        }),
      ).rejects.toThrow("crash before commit");

      expect(await eventsOf(w.a.tenantId)).toEqual([]);
      expect(await deliveriesOf(w.a.tenantId)).toEqual([]);
    });

    it("leaves nothing when one event of the call cannot be announced, not even the ones before it", async () => {
      const w = await world();
      await endpoint(w.a.tenantId, ["payment.confirmed"]);
      const good = await booked(w, w.a, "confirmed");
      const bad: PaymentToAnnounce = { ...(await booked(w, w.a, "confirmed")), destinationId: null }; // a confirmed payment must name its destination

      await expect(enqueue([good, bad])).rejects.toThrow(/cannot be announced/);

      expect(await eventsOf(w.a.tenantId)).toEqual([]);
      expect(await deliveriesOf(w.a.tenantId)).toEqual([]);
    });

    it("announces the payment once the failed attempt is retried", async () => {
      const w = await world();
      await endpoint(w.a.tenantId, ["payment.confirmed"]);
      const p = await booked(w, w.a, "confirmed");
      await db.prisma
        .$transaction(async (tx) => {
          await enqueuePaymentEvents(tx, [p]);
          throw new Error("crash");
        })
        .catch(() => undefined);

      expect(await enqueue([p])).toEqual({ events: 1, deliveries: 1 });
    });
  });

  describe("a page with more rows than one insert", () => {
    it("writes every event and every delivery across the batch boundary, and none twice", async () => {
      const w = await world();
      const endpoints = [
        await endpoint(w.a.tenantId, ["payment.confirmed"]),
        await endpoint(w.a.tenantId, ["payment.confirmed"]),
        await endpoint(w.a.tenantId, ALL),
      ];
      const payments: PaymentToAnnounce[] = [];
      for (let i = 0; i < 7; i++) payments.push(await booked(w, w.a, "confirmed"));

      // Batches of 2 events and 2 deliveries: 7 events in 4 inserts, 21 deliveries in 11.
      expect(await enqueue(payments, { rowsPerInsert: 2 })).toEqual({ events: 7, deliveries: 21 });
      expect(await eventsOf(w.a.tenantId)).toHaveLength(7);
      const deliveries = await deliveriesOf(w.a.tenantId);
      expect(deliveries).toHaveLength(21);
      for (const event of await eventsOf(w.a.tenantId))
        expect(
          deliveries
            .filter((d) => d.eventId === event.id)
            .map((d) => d.endpointId)
            .sort(),
        ).toEqual([...endpoints].sort());

      expect(await enqueue(payments, { rowsPerInsert: 2 })).toEqual({ events: 0, deliveries: 0 });
    });

    it("counts a batch exactly at its size as one batch, and one over as two", async () => {
      const w = await world();
      await endpoint(w.a.tenantId, ["payment.confirmed"]);
      const four = [await booked(w, w.a, "confirmed"), await booked(w, w.a, "confirmed"), await booked(w, w.a, "confirmed"), await booked(w, w.a, "confirmed")];

      expect(await enqueue(four.slice(0, 2), { rowsPerInsert: 2 })).toEqual({ events: 2, deliveries: 2 });
      expect(await enqueue(four, { rowsPerInsert: 3 })).toEqual({ events: 2, deliveries: 2 });
      expect(await eventsOf(w.a.tenantId)).toHaveLength(4);
    });
  });

  describe("what the tables refuse", () => {
    /** An event row written by hand, with the values a test wants to be wrong. */
    async function insertEvent(
      w: World,
      patch: Partial<{ id: string; type: string; paymentId: string | null; dedupeKey: string; payload: unknown; tenantId: string }> = {},
      paymentId?: string,
    ) {
      const id = patch.id ?? `evt_${"c".repeat(31)}${next() % 10}`;
      const type = patch.type ?? "payment.confirmed";
      const payment = patch.paymentId === undefined ? (paymentId ?? null) : patch.paymentId;
      const payload = patch.payload ?? { id, type, api_version: "v1", created_at: new Date().toISOString(), data: { id: payment } };
      return db.pool.query(`INSERT INTO webhook_events (id, tenant_id, type, payment_id, dedupe_key, payload) VALUES ($1, $2, $3, $4, $5, $6)`, [
        id,
        patch.tenantId ?? w.a.tenantId,
        type,
        payment,
        patch.dedupeKey ?? (payment === null ? `${type}:none-${next()}` : `${type}:${payment}`),
        JSON.stringify(payload),
      ]);
    }
    const paymentOf = async (w: World, t: Tenant = w.a): Promise<string> => (await booked(w, t, "confirmed")).paymentId;

    it("accepts a well-formed event, as the control for the refusals below", async () => {
      const w = await world();
      expect(await failure(insertEvent(w, {}, await paymentOf(w)))).toBeUndefined();
    });

    it.each([
      ["an id that does not start with evt_", "ev_" + "a".repeat(32), "reconciliation.mismatch", "webhook_events_id_format"],
      ["an id with a character outside the contract", "evt_" + "a".repeat(31) + "!", "reconciliation.mismatch", "webhook_events_id_format"],
      ["an id of 65 characters", "evt_" + "a".repeat(61), "reconciliation.mismatch", "webhook_events_id_format"],
      ["a type with capitals", "evt_" + "a".repeat(32), "Reconciliation.Mismatch", "webhook_events_type_format"],
      ["a type with no dot", "evt_" + "b".repeat(32), "reconciliation", "webhook_events_type_format"],
    ])("refuses %s", async (_name, id, type, constraint) => {
      const w = await world();
      // The payload agrees with the row and the row names no payment, so the one thing wrong is the one under test.
      const result = await failure(insertEvent(w, { id, type, paymentId: null, dedupeKey: `k:${next()}`, payload: { id, type } }));
      expect(result?.constraint).toBe(constraint);
    });

    it("refuses a payload that is not an object", async () => {
      const w = await world();
      expect((await failure(insertEvent(w, { payload: [1, 2], paymentId: null, type: "reconciliation.mismatch" })))?.constraint).toBe(
        "webhook_events_payload_envelope",
      );
    });

    it("refuses a payload that names another id or another type than its row", async () => {
      const w = await world();
      const base = { id: "evt_" + "d".repeat(32), type: "reconciliation.mismatch", paymentId: null as string | null };
      expect((await failure(insertEvent(w, { ...base, payload: { id: "evt_" + "e".repeat(32), type: base.type } })))?.constraint).toBe(
        "webhook_events_payload_envelope",
      );
      expect(
        (await failure(insertEvent(w, { ...base, id: "evt_" + "f".repeat(32), payload: { id: "evt_" + "f".repeat(32), type: "payment.confirmed" } })))
          ?.constraint,
      ).toBe("webhook_events_payload_envelope");
    });

    it("refuses a payment event with no payment, and a payment-less event that names one", async () => {
      const w = await world();
      expect((await failure(insertEvent(w, { type: "payment.confirmed", paymentId: null, dedupeKey: "payment.confirmed:none" })))?.constraint).toBe(
        "webhook_events_payment_link",
      );
      expect((await failure(insertEvent(w, { type: "reconciliation.mismatch", paymentId: await paymentOf(w) })))?.constraint).toBe(
        "webhook_events_payment_link",
      );
    });

    it("refuses a dedupe key that is not <type>:<payment id>", async () => {
      const w = await world();
      const id = await paymentOf(w);
      expect(
        (await failure(insertEvent(w, { paymentId: id, dedupeKey: `payment.confirmed:${id.slice(0, -1)}${id.endsWith("0") ? "1" : "0"}` })))?.constraint,
      ).toBe("webhook_events_payment_dedupe");
      expect((await failure(insertEvent(w, { paymentId: id, dedupeKey: `payment.unattributed:${id}` })))?.constraint).toBe("webhook_events_payment_dedupe");
    });

    it("refuses a payload that announces another payment than the row's", async () => {
      const w = await world();
      const id = await paymentOf(w);
      const other = await paymentOf(w);
      const eventId = "evt_" + "9".repeat(32);
      const payload = { id: eventId, type: "payment.confirmed", data: { id: other } };
      expect((await failure(insertEvent(w, { id: eventId, paymentId: id, payload })))?.constraint).toBe("webhook_events_payment_dedupe");
    });

    it("keeps a dedupe key between 3 and 200 characters", async () => {
      const w = await world();
      const key = (length: number) => "k".repeat(length);
      const attempt = (length: number) =>
        failure(insertEvent(w, { type: "reconciliation.mismatch", paymentId: null, dedupeKey: key(length), id: `evt_${String(next()).padStart(32, "0")}` }));
      expect((await attempt(2))?.constraint).toBe("webhook_events_dedupe_key_length");
      expect(await attempt(3)).toBeUndefined();
      expect((await attempt(201))?.constraint).toBe("webhook_events_dedupe_key_length");
      expect(await attempt(200)).toBeUndefined();
    });

    it("refuses a second event under the same dedupe key, which is what makes a replay harmless", async () => {
      const w = await world();
      const id = await paymentOf(w);
      await insertEvent(w, { id: "evt_" + "1".repeat(32), paymentId: id });
      expect((await failure(insertEvent(w, { id: "evt_" + "2".repeat(32), paymentId: id })))?.constraint).toBe("webhook_events_dedupe_key_key");
    });

    it("refuses an event for a payment of another tenant", async () => {
      const w = await world();
      const theirs = await paymentOf(w, w.b);
      expect((await failure(insertEvent(w, { id: "evt_" + "3".repeat(32), paymentId: theirs })))?.constraint).toBe("webhook_events_tenant_id_payment_id_fkey");
    });

    it("never updates an event, so every retry carries the same body under the same id", async () => {
      const w = await world();
      const id = "evt_" + "4".repeat(32);
      await insertEvent(w, { id, paymentId: await paymentOf(w) });
      const result = await failure(db.pool.query(`UPDATE webhook_events SET payload = payload || '{"x":1}'::jsonb WHERE id = $1`, [id]));
      expect(result?.code).toBe("23000");
      expect(result?.message).toContain("never updated");
      expect(await failure(db.pool.query(`UPDATE webhook_events SET created_at = now() WHERE id = $1`, [id]))).toMatchObject({ code: "23000" });
    });

    describe("deliveries", () => {
      async function eventAndEndpoint(w: World) {
        const id = "evt_" + String(next()).padStart(32, "0");
        await insertEvent(w, { id, paymentId: await paymentOf(w) });
        return { eventId: id, endpointId: await endpoint(w.a.tenantId, ["payment.confirmed"]) };
      }
      const insertDelivery = (tenantId: string, eventId: string, endpointId: string) =>
        db.pool.query(`INSERT INTO webhook_deliveries (id, tenant_id, event_id, endpoint_id) VALUES (gen_random_uuid(), $1, $2, $3)`, [
          tenantId,
          eventId,
          endpointId,
        ]);

      it("accepts a delivery of an event to an endpoint of the same tenant, as the control", async () => {
        const w = await world();
        const { eventId, endpointId } = await eventAndEndpoint(w);
        expect(await failure(insertDelivery(w.a.tenantId, eventId, endpointId))).toBeUndefined();
      });

      it("refuses a second delivery of an event to the same endpoint", async () => {
        const w = await world();
        const { eventId, endpointId } = await eventAndEndpoint(w);
        await insertDelivery(w.a.tenantId, eventId, endpointId);
        expect((await failure(insertDelivery(w.a.tenantId, eventId, endpointId)))?.constraint).toBe("webhook_deliveries_event_id_endpoint_id_key");
      });

      it("refuses an endpoint of another tenant than the event's, and an event of another tenant than the delivery's", async () => {
        const w = await world();
        const { eventId } = await eventAndEndpoint(w);
        const foreign = await endpoint(w.b.tenantId, ["payment.confirmed"]);
        expect((await failure(insertDelivery(w.a.tenantId, eventId, foreign)))?.constraint).toBe("webhook_deliveries_tenant_id_endpoint_id_fkey");
        expect((await failure(insertDelivery(w.b.tenantId, eventId, foreign)))?.constraint).toBe("webhook_deliveries_tenant_id_event_id_fkey");
      });

      it("refuses to delete an event or an endpoint that has a delivery", async () => {
        const w = await world();
        const { eventId, endpointId } = await eventAndEndpoint(w);
        await insertDelivery(w.a.tenantId, eventId, endpointId);
        expect((await failure(db.pool.query(`DELETE FROM webhook_events WHERE id = $1`, [eventId])))?.constraint).toBe(
          "webhook_deliveries_tenant_id_event_id_fkey",
        );
        expect((await failure(db.pool.query(`DELETE FROM webhook_endpoints WHERE id = $1`, [endpointId])))?.constraint).toBe(
          "webhook_deliveries_tenant_id_endpoint_id_fkey",
        );
      });

      it.each([
        ["pending with no due time", "", `UPDATE webhook_deliveries SET next_attempt_at = NULL`, "webhook_deliveries_pending_is_due"],
        [
          "delivered but still due",
          "status",
          `UPDATE webhook_deliveries SET status = 'delivered', attempt_count = 1, delivered_at = now()`,
          "webhook_deliveries_pending_is_due",
        ],
        [
          "delivered with no delivery time",
          "status",
          `UPDATE webhook_deliveries SET status = 'delivered', attempt_count = 1, next_attempt_at = NULL`,
          "webhook_deliveries_delivered_at",
        ],
        ["pending with a delivery time", "", `UPDATE webhook_deliveries SET delivered_at = now()`, "webhook_deliveries_delivered_at"],
        [
          "delivered with no attempt",
          "status",
          `UPDATE webhook_deliveries SET status = 'delivered', attempt_count = 0, next_attempt_at = NULL, delivered_at = now()`,
          "webhook_deliveries_delivered_was_attempted",
        ],
        ["a negative attempt count", "", `UPDATE webhook_deliveries SET attempt_count = -1`, "webhook_deliveries_attempt_count"],
        ["a status code of 99", "", `UPDATE webhook_deliveries SET last_status_code = 99`, "webhook_deliveries_status_code_range"],
        ["a status code of 600", "", `UPDATE webhook_deliveries SET last_status_code = 600`, "webhook_deliveries_status_code_range"],
        ["an error text of 2001 characters", "", `UPDATE webhook_deliveries SET last_error = repeat('x', 2001)`, "webhook_deliveries_last_error_length"],
      ])("refuses %s", async (_name, _unused, update, constraint) => {
        const w = await world();
        const { eventId, endpointId } = await eventAndEndpoint(w);
        await insertDelivery(w.a.tenantId, eventId, endpointId);
        expect((await failure(db.pool.query(`${update} WHERE event_id = $1`, [eventId])))?.constraint).toBe(constraint);
      });

      it("accepts what the worker will write: a retry (pending, later), a success, a failure", async () => {
        const w = await world();
        const { eventId, endpointId } = await eventAndEndpoint(w);
        await insertDelivery(w.a.tenantId, eventId, endpointId);
        const run = (sql: string) => failure(db.pool.query(`${sql} WHERE event_id = $1`, [eventId]));
        expect(
          await run(
            `UPDATE webhook_deliveries SET attempt_count = 1, last_status_code = 503, last_error = 'unavailable', next_attempt_at = now() + interval '10 seconds'`,
          ),
        ).toBeUndefined();
        expect(
          await run(
            `UPDATE webhook_deliveries SET status = 'delivered', attempt_count = 2, last_status_code = 200, next_attempt_at = NULL, delivered_at = now()`,
          ),
        ).toBeUndefined();
        expect(await run(`UPDATE webhook_deliveries SET status = 'failed', delivered_at = NULL, next_attempt_at = NULL`)).toBeUndefined();
      });
    });
  });

  it("has exactly the delivery statuses the worker will use", async () => {
    const rows = await db.pool.query<{ value: string }>(`SELECT unnest(enum_range(NULL::webhook_delivery_status))::text AS value`);
    expect(rows.rows.map((r) => r.value)).toEqual(["pending", "delivered", "failed"]);
  });
});
