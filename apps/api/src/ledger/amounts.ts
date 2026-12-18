/** Largest value of a Soroban i128, the type of every SAC amount. */
export const MAX_I128 = 2n ** 127n - 1n;

/** Anything with an exact decimal string form: Prisma's Decimal, or a string from pg. */
type DecimalLike = { toFixed(decimalPlaces?: number): string } | string;

/** Exact conversion of a numeric(39,0) value to bigint. Never goes through Number. */
export function toAmount(value: DecimalLike): bigint {
  return BigInt(typeof value === "string" ? value : value.toFixed(0));
}

/** A payment amount is a positive i128; anything else cannot come from a chain event. */
export function assertPaymentAmount(amount: bigint): void {
  // Types do not exist at runtime: a number would be rounded silently when it reaches the database.
  if (typeof amount !== "bigint") throw new TypeError("payment amount must be a bigint");
  if (amount <= 0n || amount > MAX_I128) throw new RangeError("payment amount must be between 1 and i128::MAX");
}
