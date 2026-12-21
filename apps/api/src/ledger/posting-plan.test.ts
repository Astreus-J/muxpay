import { describe, expect, it } from "vitest";
import { MAX_I128 } from "./amounts.js";
import {
  planAdjustmentPostings,
  planMovementPostings,
  planPaymentPostings,
  planReversalPostings,
  type AdjustmentPostingInput,
  type MovementPostingInput,
  type PaymentPostingInput,
  type PostingLeg,
} from "./posting-plan.js";

const TENANT = "0192f1b0-1111-7111-8111-111111111111";
const PAYMENT = "0192f1c0-6666-7666-8666-666666666666";
const VAULT = "0192f1a1-4444-7444-8444-444444444444";
const ASSET = "0192f19e-5555-7555-8555-555555555555";
const CUSTOMER = "0192f1b8-2222-7222-8222-222222222222";

function input(over: Partial<PaymentPostingInput> = {}): PaymentPostingInput {
  return {
    tenantId: TENANT,
    paymentId: PAYMENT,
    vaultId: VAULT,
    assetId: ASSET,
    amount: 2_500n,
    customerId: CUSTOMER,
    ...over,
  };
}

function sumByAsset(legs: readonly PostingLeg[]): Map<string, bigint> {
  const sums = new Map<string, bigint>();
  for (const { account, amount } of legs) {
    const assetId = account.assetId;
    sums.set(assetId, (sums.get(assetId) ?? 0n) + amount);
  }
  return sums;
}

describe("planPaymentPostings", () => {
  it("books under one payment journal of the input's tenant", () => {
    expect(planPaymentPostings(input()).journal).toEqual({ tenantId: TENANT, kind: "payment", paymentId: PAYMENT });
  });

  it("debits the vault holdings and credits the customer with the negated amount, so every asset sums to zero", () => {
    const plan = planPaymentPostings(input({ amount: 2_500n }));

    expect(plan.legs).toEqual([
      { account: { type: "vault_holdings", tenantId: TENANT, vaultId: VAULT, assetId: ASSET }, amount: 2_500n },
      { account: { type: "customer", tenantId: TENANT, customerId: CUSTOMER, assetId: ASSET }, amount: -2_500n },
    ]);
    expect(sumByAsset(plan.legs)).toEqual(new Map([[ASSET, 0n]]));
    expect(plan.legs.reduce((sum, leg) => sum + leg.amount, 0n)).toBe(0n);
  });

  it("credits the vault's unattributed account when there is no customer", () => {
    const plan = planPaymentPostings(input({ customerId: null, amount: 700n }));

    expect(plan.legs).toEqual([
      { account: { type: "vault_holdings", tenantId: TENANT, vaultId: VAULT, assetId: ASSET }, amount: 700n },
      { account: { type: "unattributed", tenantId: TENANT, vaultId: VAULT, assetId: ASSET }, amount: -700n },
    ]);
    expect(plan.legs.some((leg) => leg.account.type === "customer")).toBe(false);
    expect(sumByAsset(plan.legs).get(ASSET)).toBe(0n);
  });

  it("keeps the tenant, asset and customer or vault of each leg, so a payment cannot credit another tenant or asset", () => {
    for (const customerId of [CUSTOMER, null]) {
      const plan = planPaymentPostings(input({ customerId }));
      for (const { account } of plan.legs) {
        expect(account.tenantId).toBe(TENANT);
        expect(account.assetId).toBe(ASSET);
      }
      expect(plan.legs[0].account).toMatchObject({ vaultId: VAULT });
      expect(plan.legs[1].account.type === "customer" ? plan.legs[1].account.customerId : plan.legs[1].account.vaultId).toBe(customerId ?? VAULT);
    }
  });

  it.each([1n, 2n ** 53n + 1n, MAX_I128])("balances exactly at %s, across the full i128 range", (amount) => {
    const plan = planPaymentPostings(input({ amount }));

    expect(plan.legs.map((leg) => leg.amount)).toEqual([amount, -amount]);
    expect(sumByAsset(plan.legs).get(ASSET)).toBe(0n);
  });

  it("gives different vaults, customers and assets distinct accounts instead of sharing a balance", () => {
    const base = planPaymentPostings(input());
    const otherVault = planPaymentPostings(input({ vaultId: "0192f1a1-4444-7444-8444-444444444445" }));
    const otherCustomer = planPaymentPostings(input({ customerId: "0192f1b8-2222-7222-8222-222222222223" }));
    const otherAsset = planPaymentPostings(input({ assetId: "0192f19e-5555-7555-8555-555555555556" }));

    expect(otherVault.legs[0].account).not.toEqual(base.legs[0].account);
    expect(otherCustomer.legs[1].account).not.toEqual(base.legs[1].account);
    expect(otherAsset.legs[0].account).not.toEqual(base.legs[0].account);
    expect(otherAsset.legs[1].account).not.toEqual(base.legs[1].account);
  });

  it.each([0n, -1n, -MAX_I128, MAX_I128 + 1n])("rejects amount %s before planning any posting", (amount) => {
    expect(() => planPaymentPostings(input({ amount }))).toThrow(RangeError);
  });

  it.each([5, 5.5, 2 ** 53 + 1, "5"])("rejects non-bigint amount %s instead of rounding it", (amount) => {
    expect(() => planPaymentPostings(input({ amount: amount as unknown as bigint }))).toThrow(TypeError);
  });
});

describe("planMovementPostings", () => {
  const MOVEMENT = "0192f1d0-7777-7777-8777-777777777777";
  const movement = (over: Partial<MovementPostingInput> = {}): MovementPostingInput => ({
    tenantId: TENANT,
    movementId: MOVEMENT,
    vaultId: VAULT,
    assetId: ASSET,
    amount: 400n,
    ...over,
  });

  it("credits the vault holdings and debits the vault's outflows, for the same amount", () => {
    const plan = planMovementPostings(movement());
    expect(plan.journal).toEqual({ tenantId: TENANT, kind: "movement", movementId: MOVEMENT });
    expect(plan.legs).toEqual([
      { account: { type: "vault_holdings", tenantId: TENANT, vaultId: VAULT, assetId: ASSET }, amount: -400n },
      { account: { type: "vault_outflows", tenantId: TENANT, vaultId: VAULT, assetId: ASSET }, amount: 400n },
    ]);
  });

  it("balances to zero for every asset, also for the largest i128", () => {
    for (const amount of [1n, 2_500n, MAX_I128]) {
      for (const total of sumByAsset(planMovementPostings(movement({ amount })).legs).values()) expect(total).toBe(0n);
    }
  });

  it("names no customer: nothing a customer holds changes", () => {
    for (const leg of planMovementPostings(movement()).legs) expect(leg.account.type).not.toBe("customer");
  });

  it.each([0n, -1n, MAX_I128 + 1n])("refuses the amount %s before anything is written", (amount) => {
    expect(() => planMovementPostings(movement({ amount }))).toThrow(RangeError);
  });
});

describe("planReversalPostings", () => {
  it.each([CUSTOMER, null])("is the exact opposite of the payment journal (customer %s)", (customerId) => {
    const payment = planPaymentPostings(input({ customerId }));
    const reversal = planReversalPostings(input({ customerId }));
    expect(reversal.journal).toEqual({ tenantId: TENANT, kind: "reversal", paymentId: PAYMENT });
    expect(reversal.legs.map((leg) => leg.account)).toEqual(payment.legs.map((leg) => leg.account));
    expect(reversal.legs.map((leg) => leg.amount)).toEqual(payment.legs.map((leg) => -leg.amount));
  });

  it("gives the vault holdings back first, then the account that held the payment", () => {
    const [holdings, holder] = planReversalPostings(input()).legs;
    expect(holdings).toEqual({ account: { type: "vault_holdings", tenantId: TENANT, vaultId: VAULT, assetId: ASSET }, amount: -2_500n });
    expect(holder).toEqual({ account: { type: "customer", tenantId: TENANT, customerId: CUSTOMER, assetId: ASSET }, amount: 2_500n });
  });

  it("balances to zero, also for the largest i128, and refuses an amount that is not a payment amount", () => {
    for (const total of sumByAsset(planReversalPostings(input({ amount: MAX_I128 })).legs).values()) expect(total).toBe(0n);
    expect(() => planReversalPostings(input({ amount: 0n }))).toThrow(RangeError);
  });
});

describe("planAdjustmentPostings", () => {
  const adjustment = (over: Partial<AdjustmentPostingInput> = {}): AdjustmentPostingInput => ({
    tenantId: TENANT,
    vaultId: VAULT,
    assetId: ASSET,
    customerId: CUSTOMER,
    amount: 400n,
    direction: "credit_customer",
    ...over,
  });
  const pool = { type: "unattributed", tenantId: TENANT, vaultId: VAULT, assetId: ASSET };
  const customer = { type: "customer", tenantId: TENANT, customerId: CUSTOMER, assetId: ASSET };

  it("credits the customer out of the unattributed pool", () => {
    const plan = planAdjustmentPostings(adjustment());
    expect(plan.journal).toEqual({ tenantId: TENANT, kind: "adjustment" });
    expect(plan.legs).toEqual([
      { account: pool, amount: 400n },
      { account: customer, amount: -400n },
    ]);
    expect(plan.source).toEqual(pool);
  });

  it("debits the customer back into the pool", () => {
    const plan = planAdjustmentPostings(adjustment({ direction: "debit_customer" }));
    expect(plan.legs).toEqual([
      { account: customer, amount: 400n },
      { account: pool, amount: -400n },
    ]);
    expect(plan.source).toEqual(customer);
  });

  it("never touches the vault holdings and balances to zero", () => {
    for (const direction of ["credit_customer", "debit_customer"] as const) {
      const { legs } = planAdjustmentPostings(adjustment({ direction, amount: MAX_I128 }));
      expect(legs.map((leg) => leg.account.type)).not.toContain("vault_holdings");
      for (const total of sumByAsset(legs).values()) expect(total).toBe(0n);
    }
  });

  it.each([0n, -1n, MAX_I128 + 1n])("refuses the amount %s", (amount) => {
    expect(() => planAdjustmentPostings(adjustment({ amount }))).toThrow(RangeError);
  });
});
