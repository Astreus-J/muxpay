import type { Account, AccountType, Prisma } from "../generated/prisma/client.js";

type AccountDb = Pick<Prisma.TransactionClient, "account">;

/**
 * Identifies a ledger account (ADR-0015). Vault accounts are held per vault and asset, customer
 * accounts per customer and asset; the union makes the invalid combinations unrepresentable.
 */
export type LedgerAccountKey =
  | { type: "vault_holdings" | "unattributed" | "vault_outflows" | "reversal_payable"; tenantId: string; vaultId: string; assetId: string }
  | { type: "customer"; tenantId: string; customerId: string; assetId: string };

/** The columns of an account row: usable both to create the row and to look it up. */
interface AccountColumns {
  type: AccountType;
  tenantId: string;
  vaultId: string | null;
  customerId: string | null;
  assetId: string;
}

function columnsOf(key: LedgerAccountKey): AccountColumns {
  const { type, tenantId, assetId } = key;
  return key.type === "customer"
    ? { type, tenantId, assetId, vaultId: null, customerId: key.customerId }
    : { type, tenantId, assetId, vaultId: key.vaultId, customerId: null };
}

/**
 * Returns the account for a key, creating it on first use. Safe under concurrency: the unique
 * index makes a racing insert a no-op, and the lookup then finds the winner's row.
 */
export async function ensureAccount(db: AccountDb, key: LedgerAccountKey): Promise<Account> {
  const columns = columnsOf(key);
  await db.account.createMany({ data: columns, skipDuplicates: true });
  return db.account.findFirstOrThrow({ where: columns });
}
