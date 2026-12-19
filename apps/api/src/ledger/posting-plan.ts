import { assertPaymentAmount } from "./amounts.js";
import type { LedgerAccountKey } from "./ledger-account.js";

/**
 * The pure part of booking a payment (ADR-0015, P-02): which journal a payment gets and the two postings that
 * balance it per asset to zero. No database access: `postPayment` writes this plan, and unit tests check it
 * without Postgres.
 */

export interface PaymentPostingInput {
  tenantId: string;
  paymentId: string;
  vaultId: string;
  assetId: string;
  /** Base units, 1 to i128::MAX. */
  amount: bigint;
  /** The customer the payment is attributed to, or null when it is unattributed. */
  customerId: string | null;
}

/** One side of a payment journal: the account and the signed base units posted to it. */
export interface PostingLeg {
  readonly account: LedgerAccountKey;
  /** Signed base units: positive debits the vault's holdings, negative credits the customer or unattributed account. */
  readonly amount: bigint;
}

export interface PaymentPostingPlan {
  readonly journal: { readonly tenantId: string; readonly kind: "payment"; readonly paymentId: string };
  /** The vault holdings debit first, then the credit leg; their amounts sum to zero for every asset. */
  readonly legs: readonly [PostingLeg, PostingLeg];
}

/** The account that receives the credit: the customer's when attributed, the vault's unattributed one otherwise. */
export function creditAccountOf(input: PaymentPostingInput): LedgerAccountKey {
  const { tenantId, vaultId, assetId, customerId } = input;
  return customerId === null ? { type: "unattributed", tenantId, vaultId, assetId } : { type: "customer", tenantId, customerId, assetId };
}

/**
 * Plans one payment's journal: debit the vault holdings `+X`, credit the customer or the unattributed account `-X`.
 * The amount is validated here so an invalid payment never reaches the database.
 */
export function planPaymentPostings(input: PaymentPostingInput): PaymentPostingPlan {
  assertPaymentAmount(input.amount);
  const { tenantId, paymentId, vaultId, assetId, amount } = input;
  return {
    journal: { tenantId, kind: "payment", paymentId },
    legs: [
      { account: { type: "vault_holdings", tenantId, vaultId, assetId }, amount },
      { account: creditAccountOf(input), amount: -amount },
    ],
  };
}
