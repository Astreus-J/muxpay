import { describe, expect, it } from "vitest";
import { explorerTxUrl, formatAmount, shortId } from "./format.js";

describe("formatAmount", () => {
  it.each([
    ["10000000", 7, "1"],
    ["12345678", 7, "1.2345678"],
    ["10500000", 7, "1.05"],
    ["1", 7, "0.0000001"],
    ["0", 7, "0"],
    ["-25000000", 7, "-2.5"],
    ["42", 0, "42"],
    ["000120", 2, "1.2"],
    // Past 2^53: exact, no float rounding.
    ["123456789012345678901234567890", 7, "12345678901234567890123.456789"],
  ])("%s with %i decimals is %s", (amount, decimals, expected) => {
    expect(formatAmount(amount, decimals)).toBe(expected);
  });

  it.each([
    ["1.5", 7],
    ["", 7],
    ["abc", 7],
    ["10", -1],
    ["10", 1.5],
  ])("leaves %j (%s decimals) as it came instead of inventing a value", (amount, decimals) => {
    expect(formatAmount(amount, decimals)).toBe(amount);
  });
});

describe("explorerTxUrl", () => {
  it("links testnet and mainnet transactions on stellar.expert", () => {
    expect(explorerTxUrl("testnet", "ab".repeat(32))).toBe(`https://stellar.expert/explorer/testnet/tx/${"ab".repeat(32)}`);
    expect(explorerTxUrl("mainnet", "cd".repeat(32))).toBe(`https://stellar.expert/explorer/public/tx/${"cd".repeat(32)}`);
  });

  it("keeps a hostile hash inside the path", () => {
    expect(explorerTxUrl("testnet", "a/../b?x#y")).toBe("https://stellar.expert/explorer/testnet/tx/a%2F..%2Fb%3Fx%23y");
  });
});

describe("shortId", () => {
  it("keeps the head and the tail of a long value", () => {
    expect(shortId("0192f1c0-0000-7000-8000-000000000040")).toBe("0192f1…0040");
    expect(shortId("abcdefghijklmnop", 3, 2)).toBe("abc…op");
  });

  it("leaves a value that is short enough untouched", () => {
    expect(shortId("abcdefghijk")).toBe("abcdefghijk");
    expect(shortId("abcdefghijkl")).toBe("abcdef…ijkl");
  });
});
