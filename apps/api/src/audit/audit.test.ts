import { describe, expect, it } from "vitest";
import { AUDIT_ACTIONS, assertNoSecrets } from "./audit.js";

describe("assertNoSecrets", () => {
  it("accepts the ids, names and counts an entry is made of", () => {
    expect(() =>
      assertNoSecrets({ prefix: "abc123", scopes: ["read"], url: "https://hooks.example.com", events: ["payment.confirmed"], operator: null }),
    ).not.toThrow();
  });

  it.each([
    "secret",
    "webhookSecret",
    "password",
    "token",
    "accessToken",
    "authorization",
    "credentials",
    "privateKey",
    "keyHash",
    "secretCiphertext",
    "key",
    "apiKey",
  ])("refuses a detail called %s", (name) => {
    expect(() => assertNoSecrets({ [name]: "x" })).toThrow(TypeError);
  });

  it("looks inside objects and arrays, and says where it found one", () => {
    expect(() => assertNoSecrets({ a: { b: [{ secret: "x" }] } })).toThrow("details.a.b[0].secret");
  });

  it("does not take a key id for a key", () => {
    expect(() => assertNoSecrets({ keyId: "1", actorKeyId: "2" })).not.toThrow();
  });
});

describe("AUDIT_ACTIONS", () => {
  it("name the manual corrections of the ledger (P-05)", () => {
    expect(AUDIT_ACTIONS).toEqual(expect.arrayContaining(["payment.reversed", "ledger.adjusted"]));
  });

  it("are all `<resource>.<verb>`, the shape the table accepts", () => {
    for (const action of AUDIT_ACTIONS) expect(action).toMatch(/^[a-z_]+\.[a-z_]+$/);
  });
});
