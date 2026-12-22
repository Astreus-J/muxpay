import type { Prisma } from "../generated/prisma/client.js";
import { toAmount } from "./amounts.js";

type BalanceDb = Pick<Prisma.TransactionClient, "posting">;

async function sumOf(db: BalanceDb, account: Prisma.AccountWhereInput): Promise<bigint> {
  const { _sum } = await db.posting.aggregate({ _sum: { amount: true }, where: { account } });
  return _sum.amount === null ? 0n : toAmount(_sum.amount);
}

/** What the vault holds according to the subledger. The chain balance is the truth; reconciliation compares them. */
export const vaultHoldings = (db: BalanceDb, vaultId: string, assetId: string): Promise<bigint> => sumOf(db, { type: "vault_holdings", vaultId, assetId });

/** Payments attributed to a customer. Credits are stored negative, so the balance is the sum negated. */
export async function customerBalance(db: BalanceDb, tenantId: string, customerId: string, assetId: string): Promise<bigint> {
  return -(await sumOf(db, { type: "customer", tenantId, customerId, assetId }));
}

/** Payments into a vault that could not be attributed to any customer. */
export async function unattributedBalance(db: BalanceDb, vaultId: string, assetId: string): Promise<bigint> {
  return -(await sumOf(db, { type: "unattributed", vaultId, assetId }));
}

/** What has left a vault with no customer behind it: sweeps, withdrawals, burns and clawbacks (I-09). Never negative. */
export const vaultOutflows = (db: BalanceDb, vaultId: string, assetId: string): Promise<bigint> => sumOf(db, { type: "vault_outflows", vaultId, assetId });

/** What a vault owes back to payers after reversals, until the refunds leave it (P-05). A credit, stored negative, like a customer's. */
export async function reversalPayable(db: BalanceDb, vaultId: string, assetId: string): Promise<bigint> {
  return -(await sumOf(db, { type: "reversal_payable", vaultId, assetId }));
}
