import type { Prisma } from "../generated/prisma/client.js";
import { ensureAccount } from "./ledger-account.js";
import { planPaymentPostings, type PaymentPostingInput } from "./posting-plan.js";

export type { PaymentPostingInput } from "./posting-plan.js";

/** The handle of the caller's transaction (the indexer's page transaction), so postings commit with it. */
export type PostingDb = Pick<Prisma.TransactionClient, "account" | "journal" | "posting">;

export interface PostedPayment {
  journalId: string;
  /** False when the payment had been posted before and nothing was written. */
  created: boolean;
}

/**
 * Books a payment: debit the vault holdings, credit the customer or the unattributed account (ADR-0015).
 * Idempotent: a payment has one payment journal (UNIQUE(kind, payment_id)), so a replay, even a concurrent
 * one, writes nothing. Run it in the transaction that inserts the payment; the balance rule is checked at its COMMIT.
 *
 * A replay is recognised by `paymentId` alone and its other fields are not compared: the caller must pass the same
 * data it passed the first time. The foreign key on (tenant_id, payment_id) from I-03 keeps the tenant right.
 *
 * Needs READ COMMITTED (the default). Under REPEATABLE READ or SERIALIZABLE, concurrent replays fail with a write
 * conflict (the result stays correct: one journal), so the caller must retry.
 */
export async function postPayment(db: PostingDb, input: PaymentPostingInput): Promise<PostedPayment> {
  const plan = planPaymentPostings(input);
  const { tenantId, paymentId } = plan.journal;
  const [debit, credit] = plan.legs;
  const holdings = await ensureAccount(db, debit.account);
  const creditAccount = await ensureAccount(db, credit.account);

  // DO NOTHING: a concurrent insert of the same payment makes this statement wait for its commit, then skip.
  const { count } = await db.journal.createMany({ data: plan.journal, skipDuplicates: true });
  const journal = await db.journal.findUniqueOrThrow({ where: { kind_paymentId: { kind: "payment", paymentId } } });
  if (count === 0) return { journalId: journal.id, created: false };

  const written = [
    { accountId: holdings.id, ...debit },
    { accountId: creditAccount.id, ...credit },
  ];
  await db.posting.createMany({
    data: written.map((leg) => ({
      tenantId,
      journalId: journal.id,
      accountId: leg.accountId,
      assetId: leg.account.assetId,
      amount: leg.amount.toString(),
    })),
  });
  return { journalId: journal.id, created: true };
}
