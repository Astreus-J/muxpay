import { describe, expect, it } from "vitest";
import {
  assertTransition,
  canTransition,
  customerPresenceAllowed,
  InvalidPaymentTransitionError,
  PAYMENT_STATUSES,
  type PaymentStatus,
} from "./payment-status.js";

const ALLOWED: ReadonlyArray<readonly [PaymentStatus, PaymentStatus]> = [
  ["unattributed", "confirmed"],
  ["unattributed", "reversed"],
  ["confirmed", "reversed"],
];

describe("payment status transitions", () => {
  const pairs = PAYMENT_STATUSES.flatMap((from) => PAYMENT_STATUSES.map((to) => [from, to] as const));

  it.each(pairs)("%s -> %s", (from, to) => {
    const allowed = ALLOWED.some(([a, b]) => a === from && b === to);
    expect(canTransition(from, to)).toBe(allowed);
    if (allowed) expect(assertTransition(from, to)).toBe(to);
    else expect(() => assertTransition(from, to)).toThrow(InvalidPaymentTransitionError);
  });

  it("names both statuses in the error", () => {
    expect(() => assertTransition("reversed", "confirmed")).toThrow("a reversed payment cannot become confirmed");
  });

  it("has no way out of reversed", () => {
    expect(PAYMENT_STATUSES.filter((to) => canTransition("reversed", to))).toEqual([]);
  });
});

describe("customer presence", () => {
  it.each([
    ["confirmed", true, true],
    ["confirmed", false, false],
    ["unattributed", false, true],
    ["unattributed", true, false],
    ["reversed", true, true],
    ["reversed", false, true],
  ] as const)("%s with customer=%s is %s", (status, hasCustomer, allowed) => {
    expect(customerPresenceAllowed(status, hasCustomer)).toBe(allowed);
  });
});
