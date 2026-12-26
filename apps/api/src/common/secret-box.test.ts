import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { keyIdOf, SecretBox, SecretBoxError } from "./secret-box.js";

const KEY = randomBytes(32).toString("base64");
const OTHER = randomBytes(32).toString("base64");
const SECRET = "whsec_top-secret-value";
const AAD = "webhook-endpoint-secret:tenant-a";

describe("SecretBox", () => {
  it("opens what it sealed, with the same context", () => {
    const box = new SecretBox([KEY]);
    expect(box.open(box.seal(SECRET, AAD), AAD)).toBe(SECRET);
  });

  it("stores nonce, ciphertext and tag, never the plaintext", () => {
    const sealed = new SecretBox([KEY]).seal(SECRET, AAD);
    expect(sealed.ciphertext.length).toBe(12 + Buffer.byteLength(SECRET) + 16);
    expect(sealed.ciphertext.includes(Buffer.from(SECRET))).toBe(false);
    expect(sealed.ciphertext.includes(Buffer.from("top-secret"))).toBe(false);
  });

  it("uses a fresh nonce every time", () => {
    const box = new SecretBox([KEY]);
    const nonces = new Set(Array.from({ length: 50 }, () => box.seal(SECRET, AAD).ciphertext.subarray(0, 12).toString("hex")));
    expect(nonces.size).toBe(50);
  });

  it("names the key with k_ and 16 hex characters of its SHA-256", () => {
    const box = new SecretBox([KEY]);
    expect(box.currentKeyId).toMatch(/^k_[0-9a-f]{16}$/);
    expect(box.currentKeyId).toBe(keyIdOf(Buffer.from(KEY, "base64")));
    expect(box.seal(SECRET, AAD).keyId).toBe(box.currentKeyId);
    expect(new SecretBox([OTHER]).currentKeyId).not.toBe(box.currentKeyId);
  });

  it("refuses another context: a value sealed for one tenant does not open for another", () => {
    const box = new SecretBox([KEY]);
    expect(() => box.open(box.seal(SECRET, AAD), "webhook-endpoint-secret:tenant-b")).toThrow(SecretBoxError);
  });

  it.each([
    ["nonce", 0],
    ["ciphertext", 12],
    ["tag", -1],
  ] as const)("detects a changed byte in the %s", (_part, index) => {
    const box = new SecretBox([KEY]);
    const sealed = box.seal(SECRET, AAD);
    const tampered = Buffer.from(sealed.ciphertext);
    const at = index < 0 ? tampered.length + index : index;
    tampered[at] = (tampered[at] ?? 0) ^ 1;
    expect(() => box.open({ keyId: sealed.keyId, ciphertext: tampered }, AAD)).toThrow(/failed authentication/);
  });

  it("refuses an unknown key id and a value too short to hold nonce and tag", () => {
    const box = new SecretBox([KEY]);
    const sealed = box.seal(SECRET, AAD);
    expect(() => box.open({ keyId: "k_0000000000000000", ciphertext: sealed.ciphertext }, AAD)).toThrow(/No encryption key with id/);
    expect(() => box.open({ keyId: sealed.keyId, ciphertext: sealed.ciphertext.subarray(0, 28) }, AAD)).toThrow(/too short/);
  });

  it("refuses a value sealed under a key it does not have", () => {
    const sealed = new SecretBox([OTHER]).seal(SECRET, AAD);
    expect(() => new SecretBox([KEY]).open(sealed, AAD)).toThrow(/No encryption key with id/);
  });

  it("rotates: seals with the first key and still opens values sealed with an older one", () => {
    const old = new SecretBox([OTHER]).seal(SECRET, AAD);
    const rotated = new SecretBox([KEY, OTHER]);
    expect(rotated.open(old, AAD)).toBe(SECRET);
    expect(rotated.seal(SECRET, AAD).keyId).toBe(keyIdOf(Buffer.from(KEY, "base64")));
  });

  it.each([16, 31, 33, 64])("refuses a key of %i bytes", (bytes) => {
    expect(() => new SecretBox([randomBytes(bytes).toString("base64")])).toThrow(/32 bytes/);
  });

  it("keeps key and plaintext out of every error message", () => {
    const box = new SecretBox([KEY]);
    const sealed = box.seal(SECRET, AAD);
    const messages: string[] = [];
    for (const attempt of [() => box.open(sealed, "other"), () => box.open({ ...sealed, keyId: "k_ffffffffffffffff" }, AAD)]) {
      try {
        attempt();
      } catch (error) {
        messages.push((error as Error).message);
      }
    }
    expect(messages).toHaveLength(2);
    for (const message of messages) {
      expect(message).not.toContain("top-secret");
      expect(message).not.toContain(KEY);
    }
  });
});
