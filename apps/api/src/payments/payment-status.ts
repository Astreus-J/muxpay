/** The status of a payment, as the `payment_status` enum of the database. */
export const PAYMENT_STATUSES = ["confirmed", "unattributed", "reversed"] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

/**
 * Where a payment may go from each status (ADR-0015). The trigger `payments_status_transitions` enforces the same
 * edges in the database; this table is what the code that moves a payment asks first, to fail with a clear error
 * instead of a constraint violation.
 *
 * - `unattributed -> confirmed` is a manual assignment (P-07), the only change that gives a payment a customer.
 * - `unattributed -> reversed` and `confirmed -> reversed` are corrections (P-05).
 * - `reversed` is final.
 */
const TRANSITIONS: Readonly<Record<PaymentStatus, readonly PaymentStatus[]>> = {
  unattributed: ["confirmed", "reversed"],
  confirmed: ["reversed"],
  reversed: [],
};

export function canTransition(from: PaymentStatus, to: PaymentStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export class InvalidPaymentTransitionError extends Error {
  constructor(
    readonly from: PaymentStatus,
    readonly to: PaymentStatus,
  ) {
    super(`a ${from} payment cannot become ${to}`);
    this.name = "InvalidPaymentTransitionError";
  }
}

/** Returns `to` when the payment may go there from `from`, and throws `InvalidPaymentTransitionError` otherwise. */
export function assertTransition(from: PaymentStatus, to: PaymentStatus): PaymentStatus {
  if (!canTransition(from, to)) throw new InvalidPaymentTransitionError(from, to);
  return to;
}

/** What a payment must have to be in `status`: customer presence follows it (the CHECKs of the `payments` table). */
export function customerPresenceAllowed(status: PaymentStatus, hasCustomer: boolean): boolean {
  if (status === "confirmed") return hasCustomer;
  if (status === "unattributed") return !hasCustomer;
  return true;
}
