import { createHmac } from "node:crypto";
import { signWebhook, verifyWebhook as verifyWithShared, WEBHOOK_EVENT_TYPES as SHARED_EVENT_TYPES } from "@muxpay/shared";
import { describe, expect, it } from "vitest";
import { MuxPaySignatureError } from "../errors.js";
import { MuxPayWebhookEventError, verifyWebhook, verifyWebhookSignature, WEBHOOK_EVENT_TYPES, WEBHOOK_SIGNATURE_TOLERANCE_SECONDS } from "./verify.js";

const SECRET = "whsec_test_secret_for_vectors_only";
const NEXT_SECRET = "whsec_the_next_secret_after_rotation";
const T = 1_766_664_000;
const NOW = new Date(T * 1000);
const EVENT = {
  id: "evt_01HZX3",
  type: "payment.confirmed",
  api_version: "v1",
  created_at: "2026-12-25T12:00:00.000Z",
  data: {
    id: "0198f2c4-7b1a-7c3e-8d2f-5a6b7c8d9e0f",
    status: "confirmed",
    customerId: "0198f2c4-7b1a-7c3e-8d2f-5a6b7c8d9e01",
    destinationId: "0198f2c4-7b1a-7c3e-8d2f-5a6b7c8d9e02",
    vaultId: "0198f2c4-7b1a-7c3e-8d2f-5a6b7c8d9e03",
    assetId: "0198f2c4-7b1a-7c3e-8d2f-5a6b7c8d9e04",
    amount: "250000000",
    from: "GB5FCYPSK4ET44OVBXLJHWFW5LNG3ZLPUFSJTJBCGIM43JIU4RGYRLCH",
    txHash: "ab".repeat(32),
    ledger: 6438288,
    eventId: "0000000000000000001-0000000000",
    occurredAt: "2026-12-25T11:59:58.000Z",
  },
};
const BODY = JSON.stringify(EVENT);
const hmac = (secret: string, t: number, body: string): string => createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");
const header = (t = T, ...secrets: string[]): string => `t=${t},${(secrets.length === 0 ? [SECRET] : secrets).map((s) => `v1=${hmac(s, t, BODY)}`).join(",")}`;

function failure(work: () => unknown): MuxPaySignatureError | MuxPayWebhookEventError | Error {
  try {
    work();
  } catch (error) {
    return error as Error;
  }
  throw new Error("It did not throw.");
}

describe("verifyWebhook", () => {
  it("returns the event when the signature is good", () => {
    expect(verifyWebhook(BODY, header(), SECRET, { now: NOW })).toEqual(EVENT);
  });

  it("takes the body as bytes", () => {
    expect(verifyWebhook(new TextEncoder().encode(BODY), header(), SECRET, { now: NOW })).toEqual(EVENT);
  });

  it("agrees with the API's signer: a header built by @muxpay/shared verifies here, and one built here verifies there", () => {
    expect(verifyWebhook(BODY, signWebhook(BODY, SECRET, T), SECRET, { now: NOW })).toEqual(EVENT);
    expect(verifyWithShared(BODY, header(), SECRET, { now: NOW })).toEqual(EVENT);
    expect(signWebhook(BODY, [SECRET, NEXT_SECRET], T)).toBe(header(T, SECRET, NEXT_SECRET));
  });

  it("accepts either secret during a rotation, when the header carries one signature for each", () => {
    const rotating = header(T, SECRET, NEXT_SECRET);
    expect(verifyWebhook(BODY, rotating, SECRET, { now: NOW })).toEqual(EVENT);
    expect(verifyWebhook(BODY, rotating, NEXT_SECRET, { now: NOW })).toEqual(EVENT);
  });

  it("refuses a body that changed by one byte, another secret, and a signature of another timestamp", () => {
    expect(failure(() => verifyWebhook(`${BODY} `, header(), SECRET, { now: NOW }))).toMatchObject({ code: "no_matching_signature" });
    expect(failure(() => verifyWebhook(BODY, header(), NEXT_SECRET, { now: NOW }))).toMatchObject({ code: "no_matching_signature" });
    expect(failure(() => verifyWebhook(BODY, `t=${T + 1},v1=${hmac(SECRET, T, BODY)}`, SECRET, { now: NOW }))).toMatchObject({ code: "no_matching_signature" });
  });

  it("refuses a parsed body: only the raw bytes can be verified", () => {
    const error = failure(() => verifyWebhook(EVENT as unknown as string, header(), SECRET, { now: NOW }));
    expect(error).toBeInstanceOf(MuxPaySignatureError);
    expect(error).toMatchObject({ code: "raw_body_required" });
  });

  it("refuses an empty or missing secret", () => {
    expect(failure(() => verifyWebhook(BODY, header(), "", { now: NOW }))).toMatchObject({ code: "invalid_secret" });
    expect(failure(() => verifyWebhook(BODY, header(), undefined as unknown as string, { now: NOW }))).toMatchObject({ code: "invalid_secret" });
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["without the time", `v1=${hmac(SECRET, T, BODY)}`],
    ["without a signature", `t=${T}`],
    ["with the time twice", `t=${T},t=${T},v1=${hmac(SECRET, T, BODY)}`],
    ["with a signature that is not hex", `t=${T},v1=zz`],
    ["with an upper-case signature", `t=${T},v1=${hmac(SECRET, T, BODY).toUpperCase()}`],
    ["with a time that is not a number", `t=abc,v1=${hmac(SECRET, T, BODY)}`],
    ["not key=value", "garbage"],
    ["too long", `t=${T},${"v1=aa,".repeat(300)}`],
  ])("refuses a header that is %s", (_name, value) => {
    expect(failure(() => verifyWebhook(BODY, value, SECRET, { now: NOW }))).toMatchObject({ code: "malformed_header" });
  });

  it("ignores a scheme it does not know, so a new one can be added later", () => {
    expect(verifyWebhook(BODY, `${header()},v2=whatever`, SECRET, { now: NOW })).toEqual(EVENT);
  });

  it("refuses a signature older or newer than the tolerance, and accepts one at the edge", () => {
    const edge = WEBHOOK_SIGNATURE_TOLERANCE_SECONDS;
    expect(verifyWebhook(BODY, header(T - edge), SECRET, { now: NOW })).toEqual(EVENT);
    expect(verifyWebhook(BODY, header(T + edge), SECRET, { now: NOW })).toEqual(EVENT);
    expect(failure(() => verifyWebhook(BODY, header(T - edge - 1), SECRET, { now: NOW }))).toMatchObject({ code: "timestamp_out_of_tolerance" });
    expect(failure(() => verifyWebhook(BODY, header(T + edge + 1), SECRET, { now: NOW }))).toMatchObject({ code: "timestamp_out_of_tolerance" });
  });

  it("takes a tolerance of its own, and refuses one that makes no sense", () => {
    expect(failure(() => verifyWebhook(BODY, header(T - 60), SECRET, { now: NOW, toleranceSeconds: 30 }))).toMatchObject({
      code: "timestamp_out_of_tolerance",
    });
    expect(() => verifyWebhook(BODY, header(), SECRET, { now: NOW, toleranceSeconds: 0 })).toThrow(RangeError);
    expect(() => verifyWebhook(BODY, header(), SECRET, { now: new Date("nope") })).toThrow(RangeError);
  });

  it("never puts the body, the secret or a signature in what it throws", () => {
    const signature = hmac(SECRET, T, BODY);
    for (const error of [
      failure(() => verifyWebhook(`${BODY} `, header(), SECRET, { now: NOW })),
      failure(() => verifyWebhook(BODY, header(T - 9999), SECRET, { now: NOW })),
      failure(() => verifyWebhook(BODY, "t=1,v1=nothex", SECRET, { now: NOW })),
    ]) {
      expect(error.message).not.toContain(SECRET);
      expect(error.message).not.toContain(signature);
      expect(error.message).not.toContain("evt_01HZX3");
    }
  });
});

describe("the event it returns", () => {
  const signed = (body: string): { body: string; header: string } => ({ body, header: `t=${T},v1=${hmac(SECRET, T, body)}` });
  const verify = (body: string): unknown => verifyWebhook(...([signed(body).body, signed(body).header, SECRET, { now: NOW }] as const));

  it("is refused, after the signature, when the body is not JSON, not an event, or of a type the API does not send", () => {
    expect(failure(() => verify("{not json"))).toBeInstanceOf(MuxPayWebhookEventError);
    expect(failure(() => verify("[1,2]"))).toBeInstanceOf(MuxPayWebhookEventError);
    expect(failure(() => verify(JSON.stringify({ id: "evt_1", type: "payment.confirmed" })))).toBeInstanceOf(MuxPayWebhookEventError);
    const unknown = failure(() => verify(JSON.stringify({ ...EVENT, type: "payment.exploded" })));
    expect(unknown).toBeInstanceOf(MuxPayWebhookEventError);
    expect(unknown.message).toContain("payment.exploded");
    expect(unknown.message).toContain(WEBHOOK_EVENT_TYPES.join(", "));
  });

  it("does not quote the body when it is not JSON, and cuts a long type", () => {
    const secretLooking = failure(() => verify('{"card":"4111 1111 1111 1111"'));
    expect(secretLooking.message).not.toContain("4111");
    const long = failure(() => verify(JSON.stringify({ ...EVENT, type: "x".repeat(500) })));
    expect(long.message.length).toBeLessThan(300);
  });

  it("reaches the type check only for a body that was signed", () => {
    const body = JSON.stringify({ ...EVENT, type: "payment.exploded" });
    expect(failure(() => verifyWebhook(body, header(), SECRET, { now: NOW }))).toBeInstanceOf(MuxPaySignatureError);
  });

  it("knows the same types as the API", () => {
    expect([...WEBHOOK_EVENT_TYPES]).toEqual([...SHARED_EVENT_TYPES]);
  });

  it("can be told apart from a signature failure by its class", () => {
    expect(failure(() => verify("[]"))).not.toBeInstanceOf(MuxPaySignatureError);
    expect(verifyWebhookSignature(BODY, header(), SECRET, { now: NOW })).toBeUndefined();
  });
});
