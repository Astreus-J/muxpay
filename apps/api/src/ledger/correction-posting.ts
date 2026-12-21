import type { Prisma } from "../generated/prisma/client.js";
import { toAmount } from "./amounts.js";
import { ensureAccount, type LedgerAccountKey } from "./ledger-account.js";
import { planAdjustmentPostings, planReversalPostings, type AdjustmentPostingInput, type PaymentPostingInput, type PostingLeg } from "./posting-plan.js";

/** The handle of the caller's transaction: corrections lock accounts, so they only run inside one. */
export type CorrectionDb = Pick<Prisma.TransactionClient, "account" | "journal" | "posting" | "$queryRaw">;

/** The account that would have to give more than it holds: the correction is refused and nothing is written. */
export class InsufficientBalanceError extends Error {
  constructor(
    readonly account: LedgerAccountKey,
    readonly available: bigint,
    readonly needed: bigint,
  ) {
    super(`the ${account.type} account holds ${available} and the correction needs ${needed}`);
    this.name = "InsufficientBalanceError";
  }
}

/** The account's balance as a holder sees it: credits are stored negative, so the balance is the sum negated. */
async function balanceOf(db: CorrectionDb, accountId: string): Promise<bigint> {
  const { _sum } = await db.posting.aggregate({ _sum: { amount: true }, where: { accountId } });
  return _sum.amount === null ? 0n : -toAmount(_sum.amount);
}

/**
 * Locks the accounts a correction moves money out of, in id order so two corrections never wait for each other, then
 * checks that the one that gives holds enough. Two corrections on the same account therefore run one after the other:
 * the second one sees what the first left, and the account never goes below zero.
 */
async function lockAndCheck(db: CorrectionDb, accountIds: readonly string[], source: { id: string; key: LedgerAccountKey }, needed: bigint): Promise<void> {
  const ordered = [...accountIds].sort();
  await db.$queryRaw`SELECT id FROM accounts WHERE id = ANY(${ordered}::uuid[]) ORDER BY id FOR UPDATE`;
  const available = await balanceOf(db, source.id);
  if (available < needed) throw new InsufficientBalanceError(source.key, available, needed);
}

async function writeJournal(
  db: CorrectionDb,
  journal: Prisma.JournalUncheckedCreateInput,
  legs: readonly { accountId: string; assetId: string; amount: bigint }[],
): Promise<string> {
  const created = await db.journal.create({ data: journal, select: { id: true } });
  await db.posting.createMany({
    data: legs.map((leg) => ({
      tenantId: journal.tenantId,
      journalId: created.id,
      accountId: leg.accountId,
      assetId: leg.assetId,
      amount: leg.amount.toString(),
    })),
  });
  return created.id;
}

const legsOf = (resolved: readonly { account: { id: string }; leg: PostingLeg }[], assetId: string) =>
  resolved.map(({ account, leg }) => ({ accountId: account.id, assetId, amount: leg.amount }));

/**
 * Books the reversal of a payment: a second journal that cancels the payment's journal (P-05). The payment journal stays as it was.
 * `input.customerId` is whoever holds the payment now. A payment has one reversal journal (UNIQUE(kind, payment_id)),
 * so a second attempt fails on that constraint, a backstop behind the status check the caller makes under a lock.
 *
 * Refuses with `InsufficientBalanceError` when the account holding the payment has already given the money away.
 */
export async function postReversal(db: CorrectionDb, input: PaymentPostingInput): Promise<string> {
  const plan = planReversalPostings(input);
  const [holdingsLeg, holderLeg] = plan.legs;
  const holdings = await ensureAccount(db, holdingsLeg.account);
  const holder = await ensureAccount(db, holderLeg.account);
  await lockAndCheck(db, [holdings.id, holder.id], { id: holder.id, key: holderLeg.account }, input.amount);
  return writeJournal(
    db,
    plan.journal,
    legsOf(
      [
        { account: holdings, leg: holdingsLeg },
        { account: holder, leg: holderLeg },
      ],
      input.assetId,
    ),
  );
}

/** Books an adjustment: money moves between the vault's unattributed pool and one customer. Refuses when the giving account holds too little. */
export async function postAdjustment(db: CorrectionDb, input: AdjustmentPostingInput): Promise<string> {
  const plan = planAdjustmentPostings(input);
  const [fromLeg, toLeg] = plan.legs;
  const from = await ensureAccount(db, fromLeg.account);
  const to = await ensureAccount(db, toLeg.account);
  await lockAndCheck(db, [from.id, to.id], { id: from.id, key: plan.source }, input.amount);
  return writeJournal(
    db,
    plan.journal,
    legsOf(
      [
        { account: from, leg: fromLeg },
        { account: to, leg: toLeg },
      ],
      input.assetId,
    ),
  );
}
