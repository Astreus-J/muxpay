import { describe, expect, it } from "vitest";
import { generateApiKey, hashApiKey, hashesEqual, parseBearerKey } from "./api-key.js";

const PEPPER = "p".repeat(32);

describe("API key format", () => {
  it("is mpk_<12 hex>_<64 hex> and parses back to its prefix", () => {
    const { key, prefix } = generateApiKey(PEPPER);
    expect(key).toMatch(/^mpk_[a-f0-9]{12}_[a-f0-9]{64}$/);
    expect(parseBearerKey(`Bearer ${key}`)).toEqual({ key, prefix });
  });

  it("does not repeat prefixes or secrets across 2000 keys", () => {
    const keys = Array.from({ length: 2000 }, () => generateApiKey(PEPPER));
    expect(new Set(keys.map((k) => k.prefix)).size).toBe(2000);
    expect(new Set(keys.map((k) => k.key)).size).toBe(2000);
  });

  it.each(["Bearer", "bearer", "BEARER", "BeArEr"])("accepts the scheme spelled %s (RFC 7235: case-insensitive)", (scheme) => {
    const { key, prefix } = generateApiKey(PEPPER);
    expect(parseBearerKey(`${scheme} ${key}`)).toEqual({ key, prefix });
  });

  it("still rejects a key whose hex is in the wrong case, and other schemes", () => {
    const { key } = generateApiKey(PEPPER);
    expect(parseBearerKey(`Bearer ${key.toUpperCase()}`)).toBeUndefined();
    expect(parseBearerKey(`Token ${key}`)).toBeUndefined();
    expect(parseBearerKey(`Bearerx ${key}`)).toBeUndefined();
  });

  it.each([
    ["no header", undefined],
    ["empty", ""],
    ["wrong scheme", `Basic ${generateApiKey(PEPPER).key}`],
    ["scheme only", "Bearer"],
    ["two tokens", `Bearer ${generateApiKey(PEPPER).key} extra`],
    ["no prefix part", "Bearer mpk_deadbeef"],
    ["uppercase hex", `Bearer ${generateApiKey(PEPPER).key.toUpperCase()}`],
    ["short secret", `Bearer mpk_${"a".repeat(12)}_${"b".repeat(63)}`],
    ["long secret", `Bearer mpk_${"a".repeat(12)}_${"b".repeat(65)}`],
    ["other product prefix", `Bearer sk_${"a".repeat(12)}_${"b".repeat(64)}`],
  ])("rejects %s", (_name, header) => {
    expect(parseBearerKey(header)).toBeUndefined();
  });
});

describe("API key hash", () => {
  it("is HMAC-SHA256: 32 bytes, deterministic, and different per pepper and per key", () => {
    const { key, hash } = generateApiKey(PEPPER);
    expect(hash).toHaveLength(32);
    expect(hashApiKey(PEPPER, key).equals(hash)).toBe(true);
    expect(hashApiKey("q".repeat(32), key).equals(hash)).toBe(false);
    expect(hashApiKey(PEPPER, generateApiKey(PEPPER).key).equals(hash)).toBe(false);
  });

  it("does not contain the secret", () => {
    const { key, hash } = generateApiKey(PEPPER);
    const secret = key.split("_")[2] ?? "";
    expect(hash.toString("hex")).not.toContain(secret);
  });

  it("compares equal hashes true, different or differently sized ones false, without throwing", () => {
    const a = hashApiKey(PEPPER, "a");
    expect(hashesEqual(a, Buffer.from(a))).toBe(true);
    expect(hashesEqual(a, hashApiKey(PEPPER, "b"))).toBe(false);
    expect(hashesEqual(a, Buffer.alloc(31))).toBe(false);
  });
});
