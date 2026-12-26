import { WebhookEventSchema } from "@muxpay/shared";
import { MAX_I128 } from "../ledger/amounts.js";
import { describe, expect, it } from "vitest";
import { buildPaymentEvent, dedupeKeyOf, eventTypeOf, newWebhookEventId, type PaymentToAnnounce } from "./outbox.js";

const NOW = new Date("2026-12-19T10:20:30.123Z");
const SENDER = "G" + "A".repeat(55);
const ID = "0192f1c0-6666-7666-8666-666666666666";

function payment(patch: Partial<PaymentToAnnounce> = {}): PaymentToAnnounce {
  return {
    paymentId: ID,
    tenantId: "0192f1b0-1111-7111-8111-111111111111",
    status: "confirmed",
    customerId: "0192f1b8-2222-7222-8222-222222222222",
    destinationId: "0192f1bd-3333-7333-8333-333333333333",
    vaultId: "0192f1a1-4444-7444-8444-444444444444",
    assetId: "0192f19e-5555-7555-8555-555555555555",
    amount: 250_000_000n,
    from: SENDER,
    txHash: "ab".repeat(32),
    ledger: 6_314_334,
    eventId: "0027119858026061824-0000000000",
    occurredAt: new Date("2026-12-17T14:03:11.000Z"),
    ...patch,
  };
}
const unattributed = (patch: Partial<PaymentToAnnounce> = {}) => payment({ status: "unattributed", customerId: null, destinationId: null, ...patch });

describe("the event type and the dedupe key", () => {
  it("announces a confirmed payment as payment.confirmed and an unattributed one as payment.unattributed", () => {
    expect(eventTypeOf("confirmed")).toBe("payment.confirmed");
    expect(eventTypeOf("unattributed")).toBe("payment.unattributed");
  });

  it("is `<type>:<payment id>`, so one payment has one key per kind and no two payments share one", () => {
    expect(dedupeKeyOf("payment.confirmed", ID)).toBe(`payment.confirmed:${ID}`);
    expect(dedupeKeyOf("payment.unattributed", ID)).toBe(`payment.unattributed:${ID}`);
    expect(dedupeKeyOf("payment.confirmed", ID)).not.toBe(dedupeKeyOf("payment.confirmed", ID.replace("6666", "7777")));
  });
});

describe("the event id", () => {
  it("is evt_ and 32 hex characters, which the published contract accepts", () => {
    const id = newWebhookEventId(NOW);
    expect(id).toMatch(/^evt_[0-9a-f]{32}$/);
    expect(buildPaymentEvent(payment(), id, NOW).id).toBe(id);
  });

  it("starts with the close time in milliseconds, so ids sort by age", () => {
    expect(newWebhookEventId(NOW).slice(4, 16)).toBe(NOW.getTime().toString(16).padStart(12, "0"));
    expect(newWebhookEventId(new Date(0)).slice(4, 16)).toBe("000000000000");
    const older = newWebhookEventId(new Date("2026-12-19T10:00:00Z"));
    const newer = newWebhookEventId(new Date("2026-12-19T10:00:01Z"));
    expect(older < newer).toBe(true);
  });

  it("does not repeat for the same millisecond", () => {
    const ids = new Set(Array.from({ length: 500 }, () => newWebhookEventId(NOW)));
    expect(ids.size).toBe(500);
  });
});

describe("the envelope of a payment", () => {
  const id = "evt_" + "0".repeat(32);

  it("is the documented payment.confirmed, field by field, and parses with the published schema", () => {
    const event = buildPaymentEvent(payment(), id, NOW);
    expect(event).toEqual({
      id,
      type: "payment.confirmed",
      api_version: "v1",
      created_at: "2026-12-19T10:20:30.123Z",
      data: {
        id: ID,
        status: "confirmed",
        customerId: "0192f1b8-2222-7222-8222-222222222222",
        destinationId: "0192f1bd-3333-7333-8333-333333333333",
        vaultId: "0192f1a1-4444-7444-8444-444444444444",
        assetId: "0192f19e-5555-7555-8555-555555555555",
        amount: "250000000",
        from: SENDER,
        txHash: "ab".repeat(32),
        ledger: 6_314_334,
        eventId: "0027119858026061824-0000000000",
        occurredAt: "2026-12-17T14:03:11.000Z",
      },
    });
    expect(WebhookEventSchema.parse(JSON.parse(JSON.stringify(event)))).toEqual(event);
  });

  it("is a payment.unattributed with no customer and no destination", () => {
    const event = buildPaymentEvent(unattributed(), id, NOW);
    expect(event.type).toBe("payment.unattributed");
    expect(event.data).toMatchObject({ status: "unattributed", customerId: null, destinationId: null });
  });

  it("carries a mint, which has no sender, as from = null", () => {
    expect(buildPaymentEvent(payment({ from: null }), id, NOW).data.from).toBeNull();
    expect(buildPaymentEvent(unattributed({ from: null }), id, NOW).data.from).toBeNull();
  });

  it("writes an amount as a decimal string, up to the largest i128, never as a number", () => {
    expect(buildPaymentEvent(payment({ amount: MAX_I128 }), id, NOW).data.amount).toBe(MAX_I128.toString());
    expect(buildPaymentEvent(payment({ amount: 1n }), id, NOW).data.amount).toBe("1");
    expect(typeof buildPaymentEvent(payment({ amount: 12_345n }), id, NOW).data.amount).toBe("string");
  });

  it("takes the close time of the event from the clock it was given, not from when the payment occurred", () => {
    const event = buildPaymentEvent(payment(), id, new Date("2030-01-02T03:04:05.000Z"));
    expect(event.created_at).toBe("2030-01-02T03:04:05.000Z");
    expect(event.data.occurredAt).toBe("2026-12-17T14:03:11.000Z");
  });

  it("announces a confirmed payment with no destination: one assigned to a customer by hand (P-07)", () => {
    const event = buildPaymentEvent(payment({ destinationId: null }), id, NOW);
    expect(event).toMatchObject({ type: "payment.confirmed", data: { status: "confirmed", destinationId: null } });
  });

  it.each([
    ["a confirmed payment with no customer", payment({ customerId: null }), "customerId"],
    ["an unattributed payment that has a customer", unattributed({ customerId: "0192f1b8-2222-7222-8222-222222222222" }), "customerId"],
    ["a zero amount", payment({ amount: 0n }), "amount"],
    ["an amount beyond i128", payment({ amount: MAX_I128 + 1n }), "amount"],
    ["a sender that is not an address", payment({ from: "not-an-address" }), "from"],
    ["a transaction hash in capitals", payment({ txHash: "AB".repeat(32) }), "txHash"],
  ])("refuses %s, naming the payment and the field, instead of queueing what no consumer could read", (_name, bad, field) => {
    expect(() => buildPaymentEvent(bad, id, NOW)).toThrow(new RegExp(`payment ${ID} cannot be announced.*data\\.${field}`));
  });

  it("refuses an event id outside the contract", () => {
    expect(() => buildPaymentEvent(payment(), "not-an-event-id", NOW)).toThrow(/cannot be announced.*id/);
  });
});
