import { signWebhook, WEBHOOK_SIGNATURE_HEADER } from "@muxpay/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_DEMO_RECEIVER_PORT,
  DEMO_RECEIVER_HOST,
  DemoWebhookReceiver,
  formatReceiverVerdict,
  formatTamperState,
  MAX_DEMO_RECEIVER_BODY_BYTES,
  TAMPER_OFF_PATH,
  TAMPER_ON_PATH,
  type DemoReceiverOptions,
} from "./demo-receiver.js";

const SECRET = "whsec_demo_receiver_test_secret_0123456789";
const OTHER_SECRET = "whsec_demo_receiver_other_secret_0123456789";
const T = 1_766_000_000;
const NOW = new Date(T * 1000);

const IDS = {
  payment: "00000000-0000-4000-8000-000000000001",
  customer: "00000000-0000-4000-8000-000000000002",
  destination: "00000000-0000-4000-8000-000000000003",
  vault: "00000000-0000-4000-8000-000000000004",
  asset: "00000000-0000-4000-8000-000000000005",
};
const TX_HASH = "a".repeat(64);
const FROM = `G${"A".repeat(55)}`;

const CONFIRMED = {
  id: "evt_demo_1",
  type: "payment.confirmed",
  api_version: "v1",
  created_at: "2026-12-19T12:00:00.000Z",
  data: {
    id: IDS.payment,
    status: "confirmed",
    customerId: IDS.customer,
    destinationId: IDS.destination,
    vaultId: IDS.vault,
    assetId: IDS.asset,
    amount: "25000000",
    from: FROM,
    txHash: TX_HASH,
    ledger: 123_456,
    eventId: "123456-0",
    occurredAt: "2026-12-19T11:59:59.000Z",
  },
};
const CONFIRMED_BODY = JSON.stringify(CONFIRMED);

const UNATTRIBUTED_BODY = JSON.stringify({
  ...CONFIRMED,
  id: "evt_demo_2",
  type: "payment.unattributed",
  data: { ...CONFIRMED.data, id: IDS.payment, status: "unattributed", customerId: null, destinationId: null, amount: "7000000", from: null },
});

const REVERSED_BODY = JSON.stringify({
  ...CONFIRMED,
  id: "evt_demo_4",
  type: "payment.reversed",
  data: { ...CONFIRMED.data, status: "reversed" },
});

const MISMATCH_BODY = JSON.stringify({
  id: "evt_demo_3",
  type: "reconciliation.mismatch",
  api_version: "v1",
  created_at: "2026-12-19T12:00:00.000Z",
  data: {
    vaultId: IDS.vault,
    assetId: IDS.asset,
    onChainBalance: "10000000",
    subledgerBalance: "9000000",
    difference: "1000000",
    indexedLedger: 100,
    chainLedger: 100,
    causes: ["unattributed"],
  },
});

let lines: string[];
const receivers: DemoWebhookReceiver[] = [];

beforeEach(() => {
  lines = [];
});

afterEach(async () => {
  await Promise.all(receivers.splice(0).map((receiver) => receiver.stop()));
});

async function startReceiver(options: Partial<DemoReceiverOptions> = {}): Promise<{ receiver: DemoWebhookReceiver; url: string }> {
  const receiver = new DemoWebhookReceiver({
    secret: SECRET,
    port: 0,
    now: () => NOW,
    onOutput: (line) => lines.push(line),
    ...options,
  });
  receivers.push(receiver);
  const address = await receiver.start();
  return { receiver, url: address.url };
}

const signedHeaders = (body: string, secret = SECRET, timestamp = T): Record<string, string> => ({
  "Content-Type": "application/json",
  [WEBHOOK_SIGNATURE_HEADER]: signWebhook(body, secret, timestamp),
});

async function post(url: string, body: string, headers: Record<string, string> = signedHeaders(body)): Promise<{ status: number; json: unknown }> {
  const response = await fetch(`${url}/webhooks`, { method: "POST", headers, body });
  return { status: response.status, json: await response.json() };
}

describe("the demo webhook receiver", () => {
  it("binds to loopback and accepts a valid signed payment.confirmed, printing the event summary", async () => {
    const { url } = await startReceiver();
    expect(new URL(url).hostname).toBe(DEMO_RECEIVER_HOST);
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    const result = await post(url, CONFIRMED_BODY);

    expect(result.status).toBe(200);
    expect(result.json).toEqual({ accepted: true, eventId: "evt_demo_1", type: "payment.confirmed" });
    expect(lines).toEqual([`ACCEPTED payment.confirmed evt_demo_1 customer=${IDS.customer} amount=25000000 tx=${TX_HASH}`]);
    expect(lines[0]).not.toContain(SECRET);
  });

  it("verifies the exact raw bytes, not a re-serialised JSON object", async () => {
    const { url } = await startReceiver();
    const pretty = JSON.stringify(CONFIRMED, null, 2);

    const result = await post(url, pretty, signedHeaders(pretty));

    expect(result.status).toBe(200);
    expect(lines[0]).toContain("ACCEPTED payment.confirmed evt_demo_1");
  });

  it("accepts either signature while the endpoint secret rotates", async () => {
    const { url } = await startReceiver();
    const rotating = signWebhook(CONFIRMED_BODY, [OTHER_SECRET, SECRET], T);

    const result = await post(url, CONFIRMED_BODY, {
      "Content-Type": "application/json",
      [WEBHOOK_SIGNATURE_HEADER]: rotating,
    });

    expect(result.status).toBe(200);
  });

  it("rejects a body tampered with after signing and prints only the reason", async () => {
    const { url } = await startReceiver();
    const tamperedBody = CONFIRMED_BODY.replace("25000000", "99999999");
    const headers = signedHeaders(CONFIRMED_BODY);

    const result = await post(url, tamperedBody, headers);

    expect(result.status).toBe(401);
    expect(result.json).toEqual({ accepted: false, reason: "signature:no_matching_signature" });
    expect(lines).toEqual(["REJECTED signature:no_matching_signature"]);
    const printed = lines[0] ?? "";
    expect(printed).not.toContain(SECRET);
    expect(printed).not.toContain(tamperedBody);
    expect(printed).not.toContain(headers[WEBHOOK_SIGNATURE_HEADER] ?? "");
  });

  it("rejects a wrong secret, a missing header and a timestamp outside the tolerance", async () => {
    const { url } = await startReceiver();

    const wrongSecret = await post(url, CONFIRMED_BODY, signedHeaders(CONFIRMED_BODY, OTHER_SECRET));
    expect(wrongSecret).toMatchObject({ status: 401, json: { accepted: false, reason: "signature:no_matching_signature" } });

    const missingHeader = await post(url, CONFIRMED_BODY, { "Content-Type": "application/json" });
    expect(missingHeader).toMatchObject({ status: 401, json: { accepted: false, reason: "signature:malformed_header" } });

    const stale = await post(url, CONFIRMED_BODY, signedHeaders(CONFIRMED_BODY, SECRET, T - 301));
    expect(stale).toMatchObject({ status: 401, json: { accepted: false, reason: "signature:timestamp_out_of_tolerance" } });

    expect(lines).toEqual(["REJECTED signature:no_matching_signature", "REJECTED signature:malformed_header", "REJECTED signature:timestamp_out_of_tolerance"]);
  });

  it("rejects a correctly signed payload that is not a catalog event", async () => {
    const { url } = await startReceiver();
    const body = JSON.stringify({ ...CONFIRMED, id: "evt_demo_bad", type: "payment.unknown" });

    const result = await post(url, body, signedHeaders(body));

    expect(result).toMatchObject({ status: 400, json: { accepted: false, reason: "payload:invalid_event" } });
    expect(lines).toEqual(["REJECTED payload:invalid_event"]);
  });

  it("demonstrates tampering with the switch: on rejects a valid delivery, off accepts it again", async () => {
    const { receiver, url } = await startReceiver();

    const on = await fetch(`${url}${TAMPER_ON_PATH}`, { method: "POST" });
    expect(on.status).toBe(200);
    expect(await on.json()).toEqual({ tamper: true });
    expect(receiver.tamper).toBe(true);
    expect(lines).toEqual([formatTamperState(true)]);

    const rejected = await post(url, CONFIRMED_BODY);
    expect(rejected).toMatchObject({ status: 401, json: { accepted: false, reason: "signature:no_matching_signature" } });

    const off = await fetch(`${url}${TAMPER_OFF_PATH}`, { method: "POST" });
    expect(off.status).toBe(200);
    expect(await off.json()).toEqual({ tamper: false });
    expect(receiver.tamper).toBe(false);

    const accepted = await post(url, CONFIRMED_BODY);
    expect(accepted.status).toBe(200);

    expect(lines).toEqual([
      formatTamperState(true),
      "REJECTED signature:no_matching_signature",
      formatTamperState(false),
      `ACCEPTED payment.confirmed evt_demo_1 customer=${IDS.customer} amount=25000000 tx=${TX_HASH}`,
    ]);
  });

  it("can start with the tamper switch on from the CLI flag", async () => {
    const { receiver, url } = await startReceiver({ tamper: true });
    expect(receiver.tamper).toBe(true);

    const result = await post(url, CONFIRMED_BODY);

    expect(result).toMatchObject({ status: 401, json: { accepted: false, reason: "signature:no_matching_signature" } });
  });

  it("accepts and prints payment.unattributed, payment.reversed and reconciliation.mismatch events", async () => {
    const { url } = await startReceiver();

    expect((await post(url, UNATTRIBUTED_BODY)).status).toBe(200);
    expect((await post(url, REVERSED_BODY)).status).toBe(200);
    expect((await post(url, MISMATCH_BODY)).status).toBe(200);

    expect(lines).toEqual([
      "ACCEPTED payment.unattributed evt_demo_2 amount=7000000 tx=" + TX_HASH,
      "ACCEPTED payment.reversed evt_demo_4 amount=" + CONFIRMED.data.amount + " tx=" + TX_HASH,
      "ACCEPTED reconciliation.mismatch evt_demo_3 difference=1000000",
    ]);
  });

  it("refuses an oversized body and non-POST requests without running verification", async () => {
    const { url } = await startReceiver({ maxBodyBytes: 16 });

    const oversized = await post(url, CONFIRMED_BODY);
    expect(oversized).toMatchObject({ status: 413, json: { accepted: false, reason: "request:body_too_large" } });

    const get = await fetch(`${url}/webhooks`, { method: "GET" });
    expect(get.status).toBe(405);
    expect(lines).toEqual(["REJECTED request:body_too_large"]);
    expect(MAX_DEMO_RECEIVER_BODY_BYTES).toBeGreaterThan(Buffer.byteLength(CONFIRMED_BODY));
  });

  it("accepts a body of exactly the limit and refuses one byte more", async () => {
    const size = Buffer.byteLength(CONFIRMED_BODY);
    const atLimit = await startReceiver({ maxBodyBytes: size });
    expect((await post(atLimit.url, CONFIRMED_BODY)).status).toBe(200);
    const overLimit = await startReceiver({ maxBodyBytes: size - 1 });
    expect((await post(overLimit.url, CONFIRMED_BODY)).status).toBe(413);
  });

  it("changes the tamper switch with POST only, also when the URL carries a query string", async () => {
    const { receiver, url } = await startReceiver();

    const get = await fetch(`${url}${TAMPER_ON_PATH}`, { method: "GET" });
    expect(get.status).toBe(405);
    expect(get.headers.get("allow")).toBe("POST");
    expect(receiver.tamper).toBe(false);
    expect(lines).toEqual([]);

    expect((await fetch(`${url}${TAMPER_ON_PATH}?now=1`, { method: "POST" })).status).toBe(200);
    expect(receiver.tamper).toBe(true);
    expect((await fetch(`${url}${TAMPER_OFF_PATH}?now=1`, { method: "POST" })).status).toBe(200);
    expect(receiver.tamper).toBe(false);
  });

  it("refuses an empty secret, a port outside 0 to 65535 and a body limit that is not a positive whole number", () => {
    const build = (options: Partial<DemoReceiverOptions>): DemoWebhookReceiver => new DemoWebhookReceiver({ secret: SECRET, ...options });
    expect(() => build({ secret: "" })).toThrow(/non-empty webhook secret/);
    for (const port of [-1, 65_536, 1.5, Number.NaN]) expect(() => build({ port }), String(port)).toThrow(/port must be a whole number/);
    for (const port of [0, 1, 65_535]) expect(() => build({ port }), String(port)).not.toThrow();
    for (const maxBodyBytes of [0, -1, 1.5])
      expect(() => build({ maxBodyBytes }), String(maxBodyBytes)).toThrow(/maxBodyBytes must be a positive whole number/);
    expect(() => build({ maxBodyBytes: 1 })).not.toThrow();
  });

  it("keeps the documented defaults: loopback, port 4000 and a 256 KiB body", () => {
    expect(DEMO_RECEIVER_HOST).toBe("127.0.0.1");
    expect(DEFAULT_DEMO_RECEIVER_PORT).toBe(4000);
    expect(MAX_DEMO_RECEIVER_BODY_BYTES).toBe(256 * 1024);
  });

  it("answers the same address when started twice, and has none once stopped", async () => {
    const { receiver, url } = await startReceiver();
    expect((await receiver.start()).url).toBe(url);
    expect(receiver.address?.url).toBe(url);
    await receiver.stop();
    expect(receiver.address).toBeUndefined();
  });

  it("says in the printed state which way the switch is", () => {
    expect(formatTamperState(true)).toMatch(/^TAMPER ON:/);
    expect(formatTamperState(false)).toMatch(/^TAMPER OFF:/);
  });

  it("formats a rejection without any payload or secret", () => {
    expect(formatReceiverVerdict({ accepted: false, reason: "signature:no_matching_signature" })).toBe("REJECTED signature:no_matching_signature");
  });
});
