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
  /** Signed base units: a payment debits the vault's holdings (positive) and credits the customer or unattributed account (negative); a movement does the reverse. */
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

export interface MovementPostingInput {
  tenantId: string;
  movementId: string;
  vaultId: string;
  assetId: string;
  /** Base units, 1 to i128::MAX. */
  amount: bigint;
}

export interface MovementPostingPlan {
  readonly journal: { readonly tenantId: string; readonly kind: "movement"; readonly movementId: string };
  /** The vault holdings credit first, then the outflows debit; their amounts sum to zero. */
  readonly legs: readonly [PostingLeg, PostingLeg];
}

/**
 * Plans one vault movement's journal (I-09): credit the vault holdings `-X`, debit the vault's outflows account `+X`.
 * The outflows account is the other side because no customer is behind the money that left: customers keep what they
 * were credited, and the vault holds less. Reconciliation compares the holdings with the chain.
 */
export function planMovementPostings(input: MovementPostingInput): MovementPostingPlan {
  assertPaymentAmount(input.amount);
  const { tenantId, movementId, vaultId, assetId, amount } = input;
  return {
    journal: { tenantId, kind: "movement", movementId },
    legs: [
      { account: { type: "vault_holdings", tenantId, vaultId, assetId }, amount: -amount },
      { account: { type: "vault_outflows", tenantId, vaultId, assetId }, amount },
    ],
  };
}

export interface ReversalPostingPlan {
  readonly journal: { readonly tenantId: string; readonly kind: "reversal"; readonly paymentId: string };
  /** The debit of the account that held the payment first, then the credit of the vault's reversal-payable account; the amounts sum to zero. */
  readonly legs: readonly [PostingLeg, PostingLeg];
}

/**
 * Plans the journal that undoes a payment (P-05): the account that holds the payment, the customer's or the unattributed
 * one, gives it up (debit, `+X`) and the vault's reversal-payable account takes it (credit, `-X`): what is owed back to the payer.
 * The vault holdings do not move, because the money is still in the vault until the refund is sent; that refund is booked
 * later as a vault movement (I-09), so the holdings and the chain agree at every step. The payment journal is never edited.
 */
export function planReversalPostings(input: PaymentPostingInput): ReversalPostingPlan {
  const payment = planPaymentPostings(input);
  const [, holder] = payment.legs;
  const { tenantId, paymentId } = payment.journal;
  return {
    journal: { tenantId, kind: "reversal", paymentId },
    legs: [
      { account: holder.account, amount: -holder.amount },
      { account: { type: "reversal_payable", tenantId, vaultId: input.vaultId, assetId: input.assetId }, amount: holder.amount },
    ],
  };
}

/** Which way a manual adjustment moves money between the unattributed pool of a vault and one customer. */
export const ADJUSTMENT_DIRECTIONS = ["credit_customer", "debit_customer"] as const;
export type AdjustmentDirection = (typeof ADJUSTMENT_DIRECTIONS)[number];

export interface AdjustmentPostingInput {
  tenantId: string;
  vaultId: string;
  assetId: string;
  customerId: string;
  /** Base units, 1 to i128::MAX. */
  amount: bigint;
  direction: AdjustmentDirection;
}

export interface AdjustmentPostingPlan {
  readonly journal: { readonly tenantId: string; readonly kind: "adjustment" };
  /** The account that gives first, then the one that receives. The amounts sum to zero. */
  readonly legs: readonly [PostingLeg, PostingLeg];
  /** The account that gives the money: it must hold at least the amount. */
  readonly source: LedgerAccountKey;
}

/**
 * Plans an adjustment (P-05, and P-07 for assigning an unattributed payment): money moves between the vault's
 * unattributed account and a customer's account. The vault holdings do not change, because no money entered or left
 * the vault: only who it belongs to changes. `credit_customer` takes from the unattributed pool; `debit_customer` gives back.
 */
export function planAdjustmentPostings(input: AdjustmentPostingInput): AdjustmentPostingPlan {
  assertPaymentAmount(input.amount);
  const { tenantId, vaultId, assetId, customerId, amount, direction } = input;
  const pool: LedgerAccountKey = { type: "unattributed", tenantId, vaultId, assetId };
  const customer: LedgerAccountKey = { type: "customer", tenantId, customerId, assetId };
  // Accounts are credit-normal here: a balance is the negated sum, so giving money away is a debit (`+X`).
  const [from, to] = direction === "credit_customer" ? [pool, customer] : [customer, pool];
  return {
    journal: { tenantId, kind: "adjustment" },
    legs: [
      { account: from, amount },
      { account: to, amount: -amount },
    ],
    source: from,
  };
}
