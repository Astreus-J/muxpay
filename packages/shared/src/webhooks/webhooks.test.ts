import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseWebhookEvent, WebhookEventParseError } from "./parse.js";
import { I128_MAX, WEBHOOK_API_VERSION, WEBHOOK_EVENT_TYPES, WebhookEventSchema } from "./schemas.js";

type Json = Record<string, unknown>;

function readFixture(name: string): unknown {
  const path = fileURLToPath(new URL(`../../fixtures/webhooks/${name}`, import.meta.url));
  return JSON.parse(readFileSync(path, "utf8")) as unknown;
}

/** A fixture with some `data` fields replaced. */
function withData(file: string, patch: Json): Json {
  const fixture = readFixture(file) as Json;
  return { ...fixture, data: { ...(fixture.data as Json), ...patch } };
}

/** The error parseWebhookEvent throws for this input; fails the test if it accepts it. */
function parseError(input: unknown): WebhookEventParseError {
  try {
    parseWebhookEvent(input);
  } catch (error) {
    if (error instanceof WebhookEventParseError) return error;
    throw error;
  }
  throw new Error("parseWebhookEvent accepted an input that should be rejected");
}

/** The message of the error parseWebhookEvent throws for this input. */
function rejection(input: unknown): string {
  return parseError(input).message;
}

const validFixtures = [
  ["payment-confirmed.json", "payment.confirmed"],
  ["payment-unattributed.json", "payment.unattributed"],
  ["payment-reversed.json", "payment.reversed"],
  ["reconciliation-mismatch.json", "reconciliation.mismatch"],
] as const;

describe("webhook event schemas", () => {
  it("advertises the supported event catalog", () => {
    expect(WEBHOOK_EVENT_TYPES).toEqual(["payment.confirmed", "payment.unattributed", "payment.reversed", "reconciliation.mismatch"]);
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

  it("accepts additive fields within the same api_version", () => {
    const fixture = readFixture("payment-confirmed.json") as Json;
    const extended = { ...withData("payment-confirmed.json", { future_payment_field: "ignored" }), future_envelope_field: "ignored" };

    expect(WebhookEventSchema.parse(extended)).toEqual(fixture);
  });

  it("rejects another api_version and a JSON number amount, naming the field", () => {
    expect(rejection({ ...(readFixture("payment-confirmed.json") as Json), api_version: "v2" })).toContain("api_version:");
    expect(rejection(withData("payment-confirmed.json", { amount: 250000000 }))).toContain("data.amount:");
  });
});

describe("each field is validated, and the error names it", () => {
  const confirmed = "payment-confirmed.json";
  const unattributed = "payment-unattributed.json";
  const hash = "a".repeat(64);

  it.each([
    ["amount", "0"],
    ["amount", "01"],
    ["amount", "-5"],
    ["amount", "+5"],
    ["amount", "1.5"],
    ["amount", "1e3"],
    ["amount", " 5"],
    ["amount", "1" + "0".repeat(39)],
    ["amount", (I128_MAX + 1n).toString()],
    ["amount", "9".repeat(39)],
    ["from", "S" + "A".repeat(55)],
    ["from", "GABC"],
    ["txHash", hash.toUpperCase()],
    ["txHash", hash.slice(1)],
    ["txHash", hash + "a"],
    ["ledger", -1],
    ["ledger", 1.5],
    ["ledger", 2 ** 32],
    ["eventId", "6314334"],
    ["eventId", "6314334-"],
    ["vaultId", "not-a-uuid"],
    ["assetId", "not-a-uuid"],
    ["customerId", "not-a-uuid"],
    ["customerId", null],
    ["occurredAt", "2026-12-17"],
    ["status", "unattributed"],
  ])("rejects %s = %j in payment.confirmed", (field, value) => {
    expect(rejection(withData(confirmed, { [field]: value }))).toContain(`data.${field}:`);
  });

  it.each([
    ["payment-confirmed.json", "payment.confirmed"],
    ["payment-unattributed.json", "payment.unattributed"],
    ["payment-reversed.json", "payment.reversed"],
  ])("accepts a mint (no sender, from = null) in %s", (name, type) => {
    const event = WebhookEventSchema.parse(withData(name, { from: null }));
    expect(event.type).toBe(type);
    expect((event.data as { from: string | null }).from).toBeNull();
  });

  it("still needs the sender to be present: leaving `from` out is not a mint", () => {
    const fixture = JSON.parse(JSON.stringify(readFixture("payment-confirmed.json"))) as { data: Record<string, unknown> };
    delete fixture.data["from"];
    expect(rejection(fixture)).toContain("data.from:");
  });

  it("accepts a confirmed payment with no destination: one assigned by hand (P-07), but still needs a customer", () => {
    expect(WebhookEventSchema.parse(withData("payment-confirmed.json", { destinationId: null })).type).toBe("payment.confirmed");
    expect(rejection(withData("payment-confirmed.json", { customerId: null }))).toContain("data.customerId:");
    const fixture = JSON.parse(JSON.stringify(readFixture("payment-confirmed.json"))) as { data: Record<string, unknown> };
    delete fixture.data["destinationId"];
    expect(rejection(fixture)).toContain("data.destinationId:");
  });

  it("rejects an attributed payment.unattributed", () => {
    const customerId = (readFixture(confirmed) as { data: Json }).data.customerId;
    expect(rejection(withData(unattributed, { customerId }))).toContain("data.customerId:");
    expect(rejection(withData(unattributed, { destinationId: customerId }))).toContain("data.destinationId:");
    expect(rejection(withData(unattributed, { status: "confirmed" }))).toContain("data.status:");
  });

  it("accepts a reversed payment that was never attributed, and one that was", () => {
    expect(WebhookEventSchema.parse(withData("payment-reversed.json", { customerId: null, destinationId: null })).type).toBe("payment.reversed");
    expect(WebhookEventSchema.parse(readFixture("payment-reversed.json")).type).toBe("payment.reversed");
  });

  it("rejects a payment.reversed that says it is not reversed", () => {
    expect(rejection(withData("payment-reversed.json", { status: "confirmed" }))).toContain("data.status:");
    expect(rejection(withData("payment-reversed.json", { customerId: "7" }))).toContain("data.customerId:");
  });

  it("rejects an event whose data belongs to another event type", () => {
    const fixture = readFixture(confirmed) as Json;
    const other = readFixture(unattributed) as Json;
    expect(() => parseWebhookEvent({ ...fixture, data: other.data })).toThrowError(WebhookEventParseError);
  });

  it.each(["abc", "evt_", "evt_ with space", "EVT_01J9"])("rejects the event id %j", (id) => {
    expect(rejection({ ...(readFixture(confirmed) as Json), id })).toContain("id:");
  });

  it("rejects a missing type and a created_at without a time", () => {
    expect(rejection({ ...(readFixture(confirmed) as Json), type: undefined })).toContain("type:");
    expect(rejection({ ...(readFixture(confirmed) as Json), created_at: "2026-12-17" })).toContain("created_at:");
  });

  it("accepts the largest i128 amount and a created_at with an offset", () => {
    const max = I128_MAX.toString();
    expect(max).toBe("170141183460469231731687303715884105727");
    expect(parseWebhookEvent(withData(confirmed, { amount: max }))).toMatchObject({ data: { amount: max } });
    const event = { ...(readFixture(confirmed) as Json), created_at: "2026-12-17T14:03:12+01:00" };
    expect(parseWebhookEvent(event)).toMatchObject({ created_at: "2026-12-17T14:03:12+01:00" });
  });
});

describe("reconciliation.mismatch fields", () => {
  const file = "reconciliation-mismatch.json";

  it.each([
    ["onChainBalance", "-1"],
    ["subledgerBalance", "-1"],
    ["onChainBalance", "1.5"],
    ["onChainBalance", (I128_MAX + 1n).toString()],
    ["difference", "+5"],
    ["difference", "-0"],
    ["difference", "5.5"],
    ["difference", "100000001"],
    ["difference", "-100000000"],
    ["indexedLedger", -1],
    ["chainLedger", 1.5],
    ["causes", ["aliens"]],
    ["causes", "clawback"],
  ])("rejects %s = %j", (field, value) => {
    expect(rejection(withData(file, { [field]: value }))).toContain(`data.${field}`);
  });

  it("rejects a zero difference: matching balances emit no event", () => {
    expect(rejection(withData(file, { subledgerBalance: "1000000000", difference: "0" }))).toContain("data.difference:");
  });

  it("accepts a negative difference, every known cause and no cause", () => {
    const causes = ["unindexed_ledger", "unattributed", "clawback"];
    const negative = { onChainBalance: "900", subledgerBalance: "1000", difference: "-100", causes };
    expect(parseWebhookEvent(withData(file, negative))).toMatchObject({ data: negative });
    expect(parseWebhookEvent(withData(file, { causes: [] }))).toMatchObject({ data: { causes: [] } });
  });
});

describe("parseWebhookEvent errors", () => {
  it("rejects an unknown event type with the type and supported catalog in the message", () => {
    expect(rejection(readFixture("unknown-event-type.json"))).toBe(
      'Unknown webhook event type "payment.refunded". Supported types: payment.confirmed, payment.unattributed, payment.reversed, reconciliation.mismatch.',
    );
  });

  it("truncates and escapes a hostile event type", () => {
    const type = `x\n${"y".repeat(10_000)}`;
    const message = rejection({ ...(readFixture("payment-confirmed.json") as Json), type });
    expect(message).not.toContain("\n");
    expect(message).toContain('"x\\ny');
    expect(message.length).toBeLessThan(200);
  });

  it("rejects non-object inputs with a typed error", () => {
    for (const input of [null, [], 42, undefined, "", "null"]) {
      expect(() => parseWebhookEvent(input)).toThrowError(WebhookEventParseError);
    }
  });

  it("keeps values out of schema errors, including unknown fields", () => {
    const message = rejection({ ...withData("payment-confirmed.json", { amount: "TOPSECRET-123" }), leaked: "TOPSECRET-456" });
    expect(message).not.toContain("TOPSECRET");
  });

  it("keeps the body out of the invalid JSON error and its cause", () => {
    const error = parseError('{"secret":"TOPSECRET-789", broken');
    expect(error.message).toBe("Webhook event payload is not valid JSON.");
    expect(error.cause).toBeUndefined();
  });
});
