import { describe, expect, it } from "vitest";
import { canonicalJson, requestHash } from "./request-hash.js";

describe("canonicalJson", () => {
  it("sorts object keys at every depth and keeps the order of arrays", () => {
    expect(canonicalJson({ b: 1, a: { d: [3, 1], c: null } })).toBe('{"a":{"c":null,"d":[3,1]},"b":1}');
  });

  it("drops undefined members, as JSON does, and writes an undefined body as null", () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
    expect(canonicalJson(undefined)).toBe("null");
  });

  it("sorts the keys of objects inside arrays too", () => {
    expect(canonicalJson([{ b: 1, a: 2 }, [{ d: 1, c: 2 }]])).toBe('[{"a":2,"b":1},[{"c":2,"d":1}]]');
  });

  it("keeps values that differ apart", () => {
    expect(canonicalJson({ a: "1" })).not.toBe(canonicalJson({ a: 1 }));
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
  });
});

describe("requestHash", () => {
  const base = requestHash("POST", "/v1/customers", { name: "Ada", plan: "pro" });

  it("is the same for the same request, whatever the key order or the method case", () => {
    expect(requestHash("post", "/v1/customers", { plan: "pro", name: "Ada" })).toBe(base);
  });

  it.each([
    ["the method", requestHash("PATCH", "/v1/customers", { name: "Ada", plan: "pro" })],
    ["the path", requestHash("POST", "/v1/vaults", { name: "Ada", plan: "pro" })],
    ["the query", requestHash("POST", "/v1/customers?a=1", { name: "Ada", plan: "pro" })],
    ["the body", requestHash("POST", "/v1/customers", { name: "Ada", plan: "free" })],
  ])("changes with %s", (_label, other) => {
    expect(other).not.toBe(base);
  });

  it("is a SHA-256 hex digest", () => {
    expect(base).toMatch(/^[0-9a-f]{64}$/);
  });
});
