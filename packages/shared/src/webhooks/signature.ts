import { createHmac, timingSafeEqual } from "node:crypto";
import { parseWebhookEvent, WebhookEventParseError } from "./parse.js";
import type { WebhookEvent } from "./schemas.js";

/**
 * Webhook signatures (ADR-0012, docs/security/webhook-security.md):
 * `MuxPay-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`.
 * The secret string (`whsec_…`) is the HMAC key as UTF-8. During rotation the header
 * carries one `v1` per secret and a receiver accepts any of them.
 */
export const WEBHOOK_SIGNATURE_HEADER = "MuxPay-Signature";

/** Largest accepted distance between the signature time and now, in either direction. */
export const WEBHOOK_SIGNATURE_TOLERANCE_SECONDS = 300;

/** Longest header the verifier reads; a real one holds a timestamp and a few signatures. */
const MAX_HEADER_LENGTH = 1024;
const SIGNATURE_SCHEME = "v1";
const TIMESTAMP = /^[1-9][0-9]{0,14}$/;
const HEX_SHA256 = /^[0-9a-f]{64}$/;

export type WebhookSignatureErrorCode = "raw_body_required" | "invalid_secret" | "malformed_header" | "timestamp_out_of_tolerance" | "no_matching_signature";

/** Thrown when a webhook signature does not verify. Messages never contain the body, secret or signatures. */
export class WebhookSignatureError extends Error {
  readonly code: WebhookSignatureErrorCode;

  constructor(code: WebhookSignatureErrorCode, message: string) {
    super(message);
    this.name = "WebhookSignatureError";
    this.code = code;
  }
}

/** The exact bytes received; a parsed object cannot be verified. */
export type RawWebhookBody = string | Uint8Array;

export interface VerifyWebhookOptions {
  /** Current time, for tests; defaults to the system clock. */
  readonly now?: Date;
  /** Defaults to WEBHOOK_SIGNATURE_TOLERANCE_SECONDS. */
  readonly toleranceSeconds?: number;
}

function rawBytes(body: unknown): Buffer {
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  throw new WebhookSignatureError("raw_body_required", "Webhook verification needs the raw request body as a string or bytes, before any JSON parsing.");
}

function checkSecret(secret: unknown): string {
  if (typeof secret !== "string" || secret.length === 0) throw new WebhookSignatureError("invalid_secret", "The webhook secret must be a non-empty string.");
  return secret;
}

function checkTimestamp(timestamp: number): void {
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0) throw new RangeError("The signature timestamp must be a positive whole number of seconds.");
}

/** Hex HMAC-SHA256 of `"<timestamp>.<raw body>"`: the `v1` value for one secret. */
export function computeWebhookSignature(secret: string, timestamp: number, body: RawWebhookBody): string {
  checkTimestamp(timestamp);
  return createHmac("sha256", checkSecret(secret)).update(`${timestamp}.`, "utf8").update(rawBytes(body)).digest("hex");
}

/**
 * Builds the `MuxPay-Signature` header value: one `v1` per secret, in the given order,
 * so a rotation window can sign with the old and the new secret.
 */
export function signWebhook(body: RawWebhookBody, secrets: string | readonly string[], timestamp: number): string {
  const list = typeof secrets === "string" ? [secrets] : secrets;
  if (list.length === 0) throw new WebhookSignatureError("invalid_secret", "At least one webhook secret is needed to sign.");
  const signatures = list.map((secret) => `${SIGNATURE_SCHEME}=${computeWebhookSignature(secret, timestamp, body)}`);
  return [`t=${timestamp}`, ...signatures].join(",");
}

interface ParsedHeader {
  readonly timestamp: number;
  readonly signatures: readonly string[];
}

function malformed(reason: string): WebhookSignatureError {
  return new WebhookSignatureError("malformed_header", `The ${WEBHOOK_SIGNATURE_HEADER} header is malformed: ${reason}.`);
}

/** Reads `t` and every `v1`; other schemes are ignored so new ones can be added later. */
function parseHeader(header: unknown): ParsedHeader {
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
    } else if (key === SIGNATURE_SCHEME) {
      if (!HEX_SHA256.test(value)) throw malformed("v1 must be 64 lowercase hex characters");
      signatures.push(value);
    }
  }
  if (timestamp === undefined) throw malformed("t is missing");
  if (signatures.length === 0) throw malformed("no v1 signature");
  return { timestamp, signatures };
}

function toleranceOf(options: VerifyWebhookOptions): number {
  const tolerance = options.toleranceSeconds ?? WEBHOOK_SIGNATURE_TOLERANCE_SECONDS;
  if (!Number.isSafeInteger(tolerance) || tolerance <= 0) throw new RangeError("toleranceSeconds must be a positive whole number.");
  return tolerance;
}

/**
 * Checks the `MuxPay-Signature` header against the raw body and the endpoint secret.
 * Rejects a timestamp more than the tolerance away from now, and accepts the request
 * if any `v1` matches. Signatures are compared in constant time.
 */
export function verifyWebhookSignature(body: RawWebhookBody, header: string | null | undefined, secret: string, options: VerifyWebhookOptions = {}): void {
  const bytes = rawBytes(body);
  const key = checkSecret(secret);
  const tolerance = toleranceOf(options);
  const { timestamp, signatures } = parseHeader(header);

  const now = Math.floor((options.now ?? new Date()).getTime() / 1000);
  // An invalid Date would make the comparison below false and skip the replay check.
  if (!Number.isFinite(now)) throw new RangeError("now must be a valid Date.");
  if (Math.abs(now - timestamp) > tolerance) {
    throw new WebhookSignatureError("timestamp_out_of_tolerance", `The signature timestamp is more than ${tolerance} seconds away from now.`);
  }

  const expected = Buffer.from(computeWebhookSignature(key, timestamp, bytes), "hex");
  // Compare every value, so the time taken does not reveal which one matched.
  let matched = false;
  for (const signature of signatures) {
    if (timingSafeEqual(expected, Buffer.from(signature, "hex"))) matched = true;
  }
  if (!matched) throw new WebhookSignatureError("no_matching_signature", "No v1 signature matches this body and secret.");
}

function decodeUtf8(body: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    throw new WebhookEventParseError("Webhook event payload is not valid UTF-8.");
  }
}

/** Verifies the signature, then parses the body into a typed event: the receiver's one call. */
export function verifyWebhook(body: RawWebhookBody, header: string | null | undefined, secret: string, options: VerifyWebhookOptions = {}): WebhookEvent {
  verifyWebhookSignature(body, header, secret, options);
  return parseWebhookEvent(typeof body === "string" ? body : decodeUtf8(body));
}
