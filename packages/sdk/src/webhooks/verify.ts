import { createHmac, timingSafeEqual } from "node:crypto";
import type { WebhookEvent, WebhookEventType } from "@muxpay/shared";
import { MuxPayError, MuxPaySignatureError } from "../errors.js";

/**
 * Webhook verification for a receiver (ADR-0012, docs/security/webhook-security.md):
 * `MuxPay-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`.
 *
 * It lives on its own subpath, `@muxpay/sdk/webhooks`, because it needs `node:crypto` and the root of the SDK has to stay
 * loadable in a browser. It has no dependency: the same checks as `verifyWebhook` of `@muxpay/shared` (the API signs with
 * that one), written against the platform, and the tests sign with the shared signer to prove both sides agree.
 */
export const WEBHOOK_SIGNATURE_HEADER = "MuxPay-Signature";

/** Largest accepted distance between the signature time and now, in either direction. */
export const WEBHOOK_SIGNATURE_TOLERANCE_SECONDS = 300;

const MAX_HEADER_LENGTH = 1024;
const TIMESTAMP = /^[1-9][0-9]{0,14}$/;
const HEX_SHA256 = /^[0-9a-f]{64}$/;

/** The event types the API sends. A type this list does not have is refused, so a receiver never acts on a type it did not plan for. */
export const WEBHOOK_EVENT_TYPES = [
  "payment.confirmed",
  "payment.unattributed",
  "payment.reversed",
  "reconciliation.mismatch",
] as const satisfies readonly WebhookEventType[];

/** The exact bytes received; a parsed object cannot be verified. */
export type RawWebhookBody = string | Uint8Array;

export interface VerifyWebhookOptions {
  /** Current time, for tests; defaults to the system clock. */
  readonly now?: Date;
  /** Defaults to 300. */
  readonly toleranceSeconds?: number;
}

/** The signature was good but the body is not an event this SDK knows. Never carries the body. */
export class MuxPayWebhookEventError extends MuxPayError {}

function rawBytes(body: unknown): Buffer {
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  throw new MuxPaySignatureError("raw_body_required", "Webhook verification needs the raw request body as a string or bytes, before any JSON parsing.");
}

function malformed(reason: string): MuxPaySignatureError {
  return new MuxPaySignatureError("malformed_header", `The ${WEBHOOK_SIGNATURE_HEADER} header is malformed: ${reason}.`);
}

/** Reads `t` and every `v1`; other schemes are ignored so new ones can be added later. */
function parseHeader(header: unknown): { timestamp: number; signatures: string[] } {
  if (typeof header !== "string" || header.length === 0) throw malformed("it is missing");
  if (header.length > MAX_HEADER_LENGTH) throw malformed(`it is longer than ${MAX_HEADER_LENGTH} characters`);
  let timestamp: number | undefined;
  const signatures: string[] = [];
  for (const part of header.split(",")) {
    const separator = part.indexOf("=");
    if (separator <= 0) throw malformed("every element must be key=value");
    const key = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (key === "t") {
      if (timestamp !== undefined) throw malformed("t appears more than once");
      if (!TIMESTAMP.test(value)) throw malformed("t must be a whole number of seconds");
      timestamp = Number(value);
    } else if (key === "v1") {
      if (!HEX_SHA256.test(value)) throw malformed("v1 must be 64 lowercase hex characters");
      signatures.push(value);
    }
  }
  if (timestamp === undefined) throw malformed("t is missing");
  if (signatures.length === 0) throw malformed("no v1 signature");
  return { timestamp, signatures };
}

/**
 * Checks the `MuxPay-Signature` header against the raw body and the endpoint's secret (`whsec_...`): the timestamp must be
 * within the tolerance of now (replay), and any one `v1` may match (during a secret rotation the header carries two).
 * Throws `MuxPaySignatureError` with a `code`; nothing it throws holds the body, the secret or a signature.
 */
export function verifyWebhookSignature(body: RawWebhookBody, header: string | null | undefined, secret: string, options: VerifyWebhookOptions = {}): void {
  const bytes = rawBytes(body);
  if (typeof secret !== "string" || secret.length === 0) throw new MuxPaySignatureError("invalid_secret", "The webhook secret must be a non-empty string.");
  const tolerance = options.toleranceSeconds ?? WEBHOOK_SIGNATURE_TOLERANCE_SECONDS;
  if (!Number.isSafeInteger(tolerance) || tolerance <= 0) throw new RangeError("toleranceSeconds must be a positive whole number.");
  const { timestamp, signatures } = parseHeader(header);

  const now = Math.floor((options.now ?? new Date()).getTime() / 1000);
  // An invalid Date would make the comparison below false and skip the replay check.
  if (!Number.isFinite(now)) throw new RangeError("now must be a valid Date.");
  if (Math.abs(now - timestamp) > tolerance) {
    throw new MuxPaySignatureError("timestamp_out_of_tolerance", `The signature timestamp is more than ${tolerance} seconds away from now.`);
  }

  const expected = createHmac("sha256", secret).update(`${timestamp}.`, "utf8").update(bytes).digest();
  // Compare every value, so the time taken does not reveal which one matched.
  let matched = false;
  for (const signature of signatures) {
    if (timingSafeEqual(expected, Buffer.from(signature, "hex"))) matched = true;
  }
  if (!matched) throw new MuxPaySignatureError("no_matching_signature", "No v1 signature matches this body and secret.");
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function parseEvent(bytes: Buffer): WebhookEvent {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    // No cause: the parser's message quotes part of the body.
    throw new MuxPayWebhookEventError("The webhook body is not valid UTF-8 JSON.");
  }
  if (!isRecord(value) || typeof value["id"] !== "string" || typeof value["type"] !== "string" || !isRecord(value["data"])) {
    throw new MuxPayWebhookEventError("The webhook body is not an event: it needs an id, a type and a data object.");
  }
  if (!(WEBHOOK_EVENT_TYPES as readonly string[]).includes(value["type"])) {
    const shown = value["type"].length > 64 ? `${value["type"].slice(0, 64)}…` : value["type"];
    throw new MuxPayWebhookEventError(`Unknown webhook event type ${JSON.stringify(shown)}. Supported types: ${WEBHOOK_EVENT_TYPES.join(", ")}.`);
  }
  return value as unknown as WebhookEvent;
}

/**
 * The receiver's one call: verifies the signature over the raw body, then returns the event, typed by its `type`.
 * Pass the body exactly as it arrived (a string or the bytes), never `JSON.stringify(parsedBody)`: any change in the bytes
 * breaks the signature. The event is checked for its envelope (`id`, `type` in the catalog, `data`); the fields of `data`
 * are the ones the API documents and are not re-validated here.
 */
export function verifyWebhook(body: RawWebhookBody, header: string | null | undefined, secret: string, options: VerifyWebhookOptions = {}): WebhookEvent {
  verifyWebhookSignature(body, header, secret, options);
  return parseEvent(rawBytes(body));
}
