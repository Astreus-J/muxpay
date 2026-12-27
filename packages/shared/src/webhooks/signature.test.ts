import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as entry from "../index.js";
import { WebhookEventParseError } from "./parse.js";
import {
  computeWebhookSignature,
  signWebhook,
  verifyWebhook,
  verifyWebhookSignature,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_SIGNATURE_TOLERANCE_SECONDS,
  WebhookSignatureError,
  type WebhookSignatureErrorCode,
} from "./signature.js";

interface SigningVector {
  readonly name: string;
  readonly secrets: readonly string[];
  readonly timestamp: number;
  readonly body: string;
  readonly v1: readonly string[];
  readonly header: string;
}

interface VerificationVector {
  readonly name: string;
  readonly secret: string;
  readonly body: string;
  readonly header: string;
  readonly now: number;
  readonly valid: boolean;
  readonly error?: WebhookSignatureErrorCode;
}

interface Vectors {
  readonly header: string;
  readonly toleranceSeconds: number;
  readonly signing: readonly SigningVector[];
  readonly verification: readonly VerificationVector[];
}

function readFixture(name: string): string {
  return readFileSync(fileURLToPath(new URL(`../../fixtures/webhooks/${name}`, import.meta.url)), "utf8");
}

const vectors = JSON.parse(readFixture("signature-vectors.json")) as Vectors;
const [baseVector] = vectors.signing;
if (baseVector === undefined) throw new Error("signature-vectors.json has no signing vector");

const SECRET = baseVector.secrets[0] ?? "";
const T = baseVector.timestamp;
const BODY = baseVector.body;
const at = (seconds: number): Date => new Date(seconds * 1000);

/** The error code verifyWebhookSignature throws; fails the test if it accepts. */
function failure(...args: Parameters<typeof verifyWebhookSignature>): WebhookSignatureErrorCode {
  try {
    verifyWebhookSignature(...args);
  } catch (error) {
    if (error instanceof WebhookSignatureError) return error.code;
    throw error;
  }
  throw new Error("verifyWebhookSignature accepted a signature that should be rejected");
}

describe("@muxpay/shared entry point", () => {
  it("exports the signer and verifier", () => {
    expect(entry).toMatchObject({ signWebhook, verifyWebhook, verifyWebhookSignature, computeWebhookSignature, WebhookSignatureError });
    expect(entry.WEBHOOK_SIGNATURE_HEADER).toBe("MuxPay-Signature");
  });
});

describe("published vectors", () => {
  it("match the constants", () => {
    expect(vectors.header).toBe(WEBHOOK_SIGNATURE_HEADER);
    expect(vectors.toleranceSeconds).toBe(WEBHOOK_SIGNATURE_TOLERANCE_SECONDS);
    expect(vectors.signing.length).toBeGreaterThan(0);
    expect(vectors.verification.length).toBeGreaterThan(0);
  });

  it.each(vectors.signing.map((vector) => [vector.name, vector] as const))("signer: %s", (_name, vector) => {
    vector.secrets.forEach((secret, index) => {
      expect(computeWebhookSignature(secret, vector.timestamp, vector.body)).toBe(vector.v1[index]);
      expect(computeWebhookSignature(secret, vector.timestamp, Buffer.from(vector.body, "utf8"))).toBe(vector.v1[index]);
    });
    expect(signWebhook(vector.body, vector.secrets, vector.timestamp)).toBe(vector.header);
  });

  it.each(vectors.signing.map((vector) => [vector.name, vector] as const))("verifier accepts signed vector: %s", (_name, vector) => {
    for (const secret of vector.secrets) {
      expect(() => verifyWebhookSignature(vector.body, vector.header, secret, { now: at(vector.timestamp) })).not.toThrow();
    }
  });

  it.each(vectors.verification.map((vector) => [vector.name, vector] as const))("verifier: %s", (_name, vector) => {
    const verify = (): void => verifyWebhookSignature(vector.body, vector.header, vector.secret, { now: at(vector.now) });
    if (vector.valid) {
      expect(verify).not.toThrow();
    } else {
      expect(failure(vector.body, vector.header, vector.secret, { now: at(vector.now) })).toBe(vector.error);
    }
  });
});

describe("signWebhook", () => {
  it("signs the raw bytes: a string and its UTF-8 bytes give the same header", () => {
    const body = '{"note":"café ✓"}';
    expect(signWebhook(Buffer.from(body, "utf8"), SECRET, T)).toBe(signWebhook(body, SECRET, T));
    expect(signWebhook(new Uint8Array(Buffer.from(body, "utf8")), [SECRET], T)).toBe(signWebhook(body, SECRET, T));
  });

  it("signs only the bytes of a view, not the whole buffer behind it", () => {
    const backing = Buffer.from(`xx${BODY}yy`, "utf8");
    const view = backing.subarray(2, backing.length - 2);
    expect(signWebhook(view, SECRET, T)).toBe(signWebhook(BODY, SECRET, T));
  });

  it.each([0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])("refuses the timestamp %s", (timestamp) => {
    expect(() => signWebhook(BODY, SECRET, timestamp)).toThrow(RangeError);
  });

  it("refuses an empty secret or no secret", () => {
    expect(() => signWebhook(BODY, "", T)).toThrow(WebhookSignatureError);
    expect(() => signWebhook(BODY, [], T)).toThrow(WebhookSignatureError);
  });
});

describe("verifyWebhookSignature", () => {
  const header = signWebhook(BODY, SECRET, T);

  it("uses the system clock by default", () => {
    const now = Math.floor(Date.now() / 1000);
    expect(() => verifyWebhookSignature(BODY, signWebhook(BODY, SECRET, now), SECRET)).not.toThrow();
    expect(failure(BODY, header, SECRET)).toBe("timestamp_out_of_tolerance");
  });

  it("accepts a custom tolerance and refuses an invalid one", () => {
    expect(() => verifyWebhookSignature(BODY, header, SECRET, { now: at(T + 600), toleranceSeconds: 600 })).not.toThrow();
    expect(failure(BODY, header, SECRET, { now: at(T + 601), toleranceSeconds: 600 })).toBe("timestamp_out_of_tolerance");
    for (const toleranceSeconds of [0, -1, 1.5]) {
      expect(() => verifyWebhookSignature(BODY, header, SECRET, { now: at(T), toleranceSeconds })).toThrow(RangeError);
    }
  });

  it("refuses an invalid `now` instead of skipping the timestamp check", () => {
    expect(() => verifyWebhookSignature(BODY, header, SECRET, { now: new Date(Number.NaN) })).toThrow(RangeError);
  });

  it("compares whole seconds: up to 999 ms past the tolerance still verifies", () => {
    expect(() => verifyWebhookSignature(BODY, header, SECRET, { now: new Date((T + 300) * 1000 + 999) })).not.toThrow();
    expect(failure(BODY, header, SECRET, { now: new Date((T + 301) * 1000) })).toBe("timestamp_out_of_tolerance");
  });

  it("accepts a header of exactly 1024 characters and checks that v1 is whole hex", () => {
    const padded = `${header},${"v0=".padEnd(1024 - header.length - 1, "x")}`;
    expect(padded.length).toBe(1024);
    expect(() => verifyWebhookSignature(BODY, padded, SECRET, { now: at(T) })).not.toThrow();
    const signature = header.split("v1=")[1] ?? "";
    expect(failure(BODY, `t=${T},v1=zz${signature}`, SECRET, { now: at(T) })).toBe("malformed_header");
    expect(failure(BODY, `${header},=1`, SECRET, { now: at(T) })).toBe("malformed_header");
    expect(() => verifyWebhookSignature(BODY, `t=${T}, v1=${signature} `, SECRET, { now: at(T) })).not.toThrow();
  });

  it("verifies bytes and a string body alike", () => {
    expect(() => verifyWebhookSignature(Buffer.from(BODY, "utf8"), header, SECRET, { now: at(T) })).not.toThrow();
  });

  it("refuses a parsed body and says the raw body is needed", () => {
    const parsed = JSON.parse(BODY) as unknown;
    expect(failure(parsed as string, header, SECRET, { now: at(T) })).toBe("raw_body_required");
    expect(() => verifyWebhookSignature(parsed as string, header, SECRET, { now: at(T) })).toThrow(/raw request body/);
  });

  it("refuses a missing header or secret", () => {
    expect(failure(BODY, undefined, SECRET, { now: at(T) })).toBe("malformed_header");
    expect(failure(BODY, null, SECRET, { now: at(T) })).toBe("malformed_header");
    expect(failure(BODY, header, "", { now: at(T) })).toBe("invalid_secret");
  });

  it("refuses a header longer than 1024 characters", () => {
    const long = `${header},${"v0=x,".repeat(200)}`.slice(0, 1025);
    expect(long.length).toBe(1025);
    expect(failure(BODY, long, SECRET, { now: at(T) })).toBe("malformed_header");
  });

  it.each(["t", "=1", "t=1,v1", `t=${T},,v1=${"a".repeat(64)}`])("refuses the malformed element in %j", (bad) => {
    expect(failure(BODY, bad, SECRET, { now: at(T) })).toBe("malformed_header");
  });

  it("refuses a timestamp with a leading zero or a sign", () => {
    const v1 = computeWebhookSignature(SECRET, T, BODY);
    for (const t of [`0${T}`, `+${T}`, `-${T}`, `${T}.0`]) expect(failure(BODY, `t=${t},v1=${v1}`, SECRET, { now: at(T) })).toBe("malformed_header");
  });

  it("checks every v1 when several are sent", () => {
    const wrong = computeWebhookSignature("whsec_other", T, BODY);
    const right = computeWebhookSignature(SECRET, T, BODY);
    expect(() => verifyWebhookSignature(BODY, `t=${T},v1=${right},v1=${wrong}`, SECRET, { now: at(T) })).not.toThrow();
    expect(() => verifyWebhookSignature(BODY, `t=${T},v1=${wrong},v1=${right}`, SECRET, { now: at(T) })).not.toThrow();
    expect(failure(BODY, `t=${T},v1=${wrong},v1=${wrong}`, SECRET, { now: at(T) })).toBe("no_matching_signature");
  });

  it("never puts the body, secret or signature in an error message", () => {
    const secret = "whsec_TOPSECRET";
    const body = '{"value":"TOPSECRET-BODY"}';
    const signed = signWebhook(body, secret, T);
    const messages: string[] = [];
    for (const attempt of [
      () => verifyWebhookSignature(`${body} `, signed, secret, { now: at(T) }),
      () => verifyWebhookSignature(body, signed, `${secret}x`, { now: at(T) }),
      () => verifyWebhookSignature(body, `${signed}X`, secret, { now: at(T) }),
      () => verifyWebhookSignature(body, signed, secret, { now: at(T + 1000) }),
    ]) {
      try {
        attempt();
      } catch (error) {
        messages.push((error as Error).message);
      }
    }
    expect(messages).toHaveLength(4);
    const v1 = signed.split("v1=")[1] ?? "";
    for (const message of messages) {
      expect(message).not.toContain("TOPSECRET");
      expect(message).not.toContain(v1);
    }
  });
});

describe("verifyWebhook", () => {
  it("returns the typed event once the signature verifies", () => {
    const header = signWebhook(BODY, SECRET, T);
    const event = verifyWebhook(Buffer.from(BODY, "utf8"), header, SECRET, { now: at(T) });
    expect(event.type).toBe("payment.confirmed");
    expect(event).toEqual(JSON.parse(BODY));
  });

  it("does not parse a body whose signature fails", () => {
    expect(() => verifyWebhook("not json", signWebhook(BODY, SECRET, T), SECRET, { now: at(T) })).toThrow(WebhookSignatureError);
  });

  it("rejects a signed body that is not a valid event or not UTF-8", () => {
    const notEvent = '{"id":"evt_1"}';
    expect(() => verifyWebhook(notEvent, signWebhook(notEvent, SECRET, T), SECRET, { now: at(T) })).toThrow(WebhookEventParseError);
    const notUtf8 = new Uint8Array([0x7b, 0xff, 0x7d]);
    expect(() => verifyWebhook(notUtf8, signWebhook(notUtf8, SECRET, T), SECRET, { now: at(T) })).toThrow(/not valid UTF-8/);
  });
});
