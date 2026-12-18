import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseWebhookEvent, WebhookEventParseError } from "./parse.js";
import { WEBHOOK_API_VERSION, WEBHOOK_EVENT_TYPES, WebhookEventSchema } from "./schemas.js";

function readFixture(name: string): unknown {
  const path = fileURLToPath(new URL(`../../fixtures/webhooks/${name}`, import.meta.url));
  return JSON.parse(readFileSync(path, "utf8")) as unknown;
}

const validFixtures = [
  ["payment-confirmed.json", "payment.confirmed"],
  ["payment-unattributed.json", "payment.unattributed"],
  ["reconciliation-mismatch.json", "reconciliation.mismatch"],
] as const;

describe("webhook event schemas", () => {
  it("advertises the supported event catalog", () => {
    expect(WEBHOOK_EVENT_TYPES).toEqual(["payment.confirmed", "payment.unattributed", "reconciliation.mismatch"]);
  });

  for (const [file, type] of validFixtures) {
    it(`round-trips ${file}`, () => {
      const fixture = readFixture(file);
      const parsed = WebhookEventSchema.parse(fixture);

      expect(parsed.type).toBe(type);
      expect(parsed.api_version).toBe(WEBHOOK_API_VERSION);
      expect(parsed).toEqual(fixture);

      const serialized = JSON.stringify(parsed);
      expect(WebhookEventSchema.parse(JSON.parse(serialized) as unknown)).toEqual(parsed);
      expect(parseWebhookEvent(serialized)).toEqual(parsed);
      expect(parseWebhookEvent(fixture)).toEqual(parsed);
    });
  }

  it("keeps the payment status and attribution consistent in each event", () => {
    const confirmed = WebhookEventSchema.parse(readFixture("payment-confirmed.json"));
    const unattributed = WebhookEventSchema.parse(readFixture("payment-unattributed.json"));

    expect(confirmed.type).toBe("payment.confirmed");
    if (confirmed.type === "payment.confirmed") expect(confirmed.data.status).toBe("confirmed");
    expect(unattributed.type).toBe("payment.unattributed");
    if (unattributed.type === "payment.unattributed") {
      expect(unattributed.data.status).toBe("unattributed");
      expect(unattributed.data.customerId).toBeNull();
      expect(unattributed.data.destinationId).toBeNull();
    }
  });

  it("accepts additive fields within the same api_version", () => {
    const fixture = readFixture("payment-confirmed.json") as Record<string, unknown>;
    const data = fixture.data as Record<string, unknown>;
    const extended = { ...fixture, future_envelope_field: "ignored", data: { ...data, future_payment_field: "ignored" } };

    const parsed = WebhookEventSchema.parse(extended);
    expect(parsed.type).toBe("payment.confirmed");
    expect(parsed).not.toHaveProperty("future_envelope_field");
    if (parsed.type === "payment.confirmed") expect(parsed.data).not.toHaveProperty("future_payment_field");
  });

  it("rejects payloads that do not match the schema", () => {
    const fixture = readFixture("payment-confirmed.json") as Record<string, unknown>;
    const data = fixture.data as Record<string, unknown>;

    expect(WebhookEventSchema.safeParse({ ...fixture, api_version: "v2" }).success).toBe(false);
    expect(WebhookEventSchema.safeParse({ ...fixture, api_version: "v1", data: { ...data, amount: 250000000 } }).success).toBe(false);
    expect(WebhookEventSchema.safeParse({ ...fixture, data: { ...data, customerId: null } }).success).toBe(false);
    expect(WebhookEventSchema.safeParse({ ...fixture, data: { ...data, amount: "0" } }).success).toBe(false);
  });
});

describe("parseWebhookEvent", () => {
  it("rejects an unknown event type with the type and supported catalog in the message", () => {
    const fixture = readFixture("unknown-event-type.json");

    expect(() => parseWebhookEvent(fixture)).toThrowError(WebhookEventParseError);
    expect(() => parseWebhookEvent(fixture)).toThrowError(
      'Unknown webhook event type "payment.refunded". Supported types: payment.confirmed, payment.unattributed, reconciliation.mismatch.',
    );
  });

  it("rejects invalid JSON and invalid payloads with clear errors", () => {
    expect(() => parseWebhookEvent("{not json")).toThrowError("Webhook event payload is not valid JSON.");

    const fixture = readFixture("payment-confirmed.json") as Record<string, unknown>;
    const data = fixture.data as Record<string, unknown>;
    expect(() => parseWebhookEvent({ ...fixture, data: { ...data, txHash: "not-a-hash" } })).toThrowError("Invalid webhook event payload: data.txHash:");
    expect(() => parseWebhookEvent({ ...fixture, type: undefined })).toThrowError("Invalid webhook event payload: type:");
  });
});
