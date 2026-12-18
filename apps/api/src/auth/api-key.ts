import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * API key format: `mpk_<prefix>_<secret>`.
 *  - prefix: 12 hex chars, public, used to find the row (UNIQUE in api_keys).
 *  - secret: 64 hex chars (256 bits of randomness).
 * Hex has no `_`, so the key splits unambiguously. Only HMAC-SHA256(pepper, key) is stored.
 */
const KEY_PATTERN = /^mpk_([a-f0-9]{12})_([a-f0-9]{64})$/;

export interface GeneratedApiKey {
  /** The full key. Shown once, never stored, never logged. */
  key: string;
  prefix: string;
  hash: Buffer;
}

export function hashApiKey(pepper: string, key: string): Buffer {
  return createHmac("sha256", pepper).update(key).digest();
}

export function generateApiKey(pepper: string): GeneratedApiKey {
  const prefix = randomBytes(6).toString("hex");
  const key = `mpk_${prefix}_${randomBytes(32).toString("hex")}`;
  return { key, prefix, hash: hashApiKey(pepper, key) };
}

/**
 * Extracts the prefix from `Authorization: Bearer <key>`, or undefined for anything malformed.
 * The scheme is matched case-insensitively (RFC 7235, section 2.1); the key itself is not.
 */
export function parseBearerKey(header: string | undefined): { key: string; prefix: string } | undefined {
  if (header === undefined) return undefined;
  const match = /^bearer +(\S+)$/i.exec(header);
  const key = match?.[1];
  if (key === undefined) return undefined;
  const parts = KEY_PATTERN.exec(key);
  const prefix = parts?.[1];
  return prefix === undefined ? undefined : { key, prefix };
}

/** Constant-time comparison of two hashes of equal length. */
export function hashesEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}
