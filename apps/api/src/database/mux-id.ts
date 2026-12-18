import type { Prisma } from "../generated/prisma/client.js";

/** Largest valid Stellar u64 id. Mux ids are numeric(20,0) in Postgres because bigint is signed. */
export const MAX_U64 = 18_446_744_073_709_551_615n;

/** Anything with an exact decimal string form: Prisma's Decimal, or a string from pg. */
type DecimalLike = { toFixed(decimalPlaces?: number): string } | string;

/** Exact conversion of a numeric(20,0) value to bigint. Never goes through Number. */
export function toBigInt(value: DecimalLike): bigint {
  const text = typeof value === "string" ? value : value.toFixed(0);
  const result = BigInt(text);
  if (result < 0n || result > MAX_U64) throw new RangeError("value is outside the u64 range");
  return result;
}

/**
 * Hands out the next mux id of a vault (starts at 1, strictly increasing, see ADR-0008).
 * Run it in the same transaction that inserts the destination: the counter row stays locked
 * until commit, so concurrent callers for one vault queue up and never receive the same id.
 */
export async function allocateMuxId(tx: Pick<Prisma.TransactionClient, "$queryRaw">, vaultId: string): Promise<bigint> {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT allocate_mux_id(${vaultId}::uuid)::text AS id`;
  const row = rows[0];
  if (row === undefined) throw new Error("allocate_mux_id returned no row");
  return toBigInt(row.id);
}
