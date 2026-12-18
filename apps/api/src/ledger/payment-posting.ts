import type { Prisma } from "../generated/prisma/client.js";
import { assertPaymentAmount } from "./amounts.js";
import { ensureAccount, type LedgerAccountKey } from "./ledger-account.js";

/** The handle of the caller's transaction (the indexer's page transaction), so postings commit with it. */
export type PostingDb = Pick<Prisma.TransactionClient, "account" | "journal" | "posting">;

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

export interface PostedPayment {
  journalId: string;
  /** False when the payment had been posted before and nothing was written. */
  created: boolean;
}

/** The account that receives the credit: the customer's when attributed, the vault's unattributed one otherwise. */
function creditAccountOf(input: PaymentPostingInput): LedgerAccountKey {
  const { tenantId, vaultId, assetId, customerId } = input;
  return customerId === null ? { type: "unattributed", tenantId, vaultId, assetId } : { type: "customer", tenantId, customerId, assetId };
}

/**
 * Books a payment: debit the vault holdings, credit the customer or the unattributed account (ADR-0015).
 * Idempotent: a payment has one payment journal (UNIQUE(kind, payment_id)), so a replay, even a concurrent
 * one, writes nothing. Run it in the transaction that inserts the payment; the balance rule is checked at its COMMIT.
 *
 * A replay is recognised by `paymentId` alone and its other fields are not compared: the caller must pass the same
 * data it passed the first time. Until I-03 adds the foreign key to `payments`, a `paymentId` posted under another
 * tenant returns that tenant's journal id.
 *
 * Needs READ COMMITTED (the default). Under REPEATABLE READ or SERIALIZABLE, concurrent replays fail with a write
 * conflict (the result stays correct: one journal), so the caller must retry.
 */
export async function postPayment(db: PostingDb, input: PaymentPostingInput): Promise<PostedPayment> {
  assertPaymentAmount(input.amount);
  const { tenantId, paymentId, vaultId, assetId } = input;
  const holdings = await ensureAccount(db, { type: "vault_holdings", tenantId, vaultId, assetId });
  const credit = await ensureAccount(db, creditAccountOf(input));

  // DO NOTHING: a concurrent insert of the same payment makes this statement wait for its commit, then skip.
  const { count } = await db.journal.createMany({ data: { tenantId, kind: "payment", paymentId }, skipDuplicates: true });
  const journal = await db.journal.findUniqueOrThrow({ where: { kind_paymentId: { kind: "payment", paymentId } } });
  if (count === 0) return { journalId: journal.id, created: false };

  const amount = input.amount.toString();
  await db.posting.createMany({
    data: [
      { tenantId, journalId: journal.id, accountId: holdings.id, assetId, amount },
      { tenantId, journalId: journal.id, accountId: credit.id, assetId, amount: `-${amount}` },
    ],
  });
  return { journalId: journal.id, created: true };
}
