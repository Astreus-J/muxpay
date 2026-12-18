import { describe, expect, it } from "vitest";
import { MAX_I128, assertPaymentAmount, toAmount } from "./amounts.js";

describe("toAmount", () => {
  it("reads a numeric string and a decimal exactly, beyond the safe integer range", () => {
    expect(toAmount("170141183460469231731687303715884105727")).toBe(MAX_I128);
    expect(toAmount({ toFixed: () => "-9007199254740993" })).toBe(-9007199254740993n);
  });
});

describe("assertPaymentAmount", () => {
  it("accepts 1 and i128::MAX", () => {
    expect(() => assertPaymentAmount(1n)).not.toThrow();
    expect(() => assertPaymentAmount(MAX_I128)).not.toThrow();
  });

  it.each([0n, -1n, MAX_I128 + 1n])("rejects %s", (amount) => {
    expect(() => assertPaymentAmount(amount)).toThrow(RangeError);
  });
});
