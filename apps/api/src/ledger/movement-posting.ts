import { ensureAccount } from "./ledger-account.js";
import type { PostedPayment, PostingDb } from "./payment-posting.js";
import { planMovementPostings, type MovementPostingInput } from "./posting-plan.js";

export type { MovementPostingInput } from "./posting-plan.js";

/** `journalId` and whether this call wrote it, as for a payment. */
export type PostedMovement = PostedPayment;

/**
 * Books a vault movement: credit the vault holdings, debit the vault's outflows account (ADR-0015, I-09).
 * Idempotent like `postPayment`: a movement has one journal (UNIQUE(kind, movement_id)), so a replay, even a
 * concurrent one, writes nothing. Run it in the transaction that inserts the movement; the balance rule is checked at
 * its COMMIT. A replay is recognised by `movementId` alone, so the caller must pass what it passed the first time.
 */
export async function postMovement(db: PostingDb, input: MovementPostingInput): Promise<PostedMovement> {
  const plan = planMovementPostings(input);
  const { tenantId, movementId } = plan.journal;
  const [credit, debit] = plan.legs;
  const holdings = await ensureAccount(db, credit.account);
  const outflows = await ensureAccount(db, debit.account);

  const { count } = await db.journal.createMany({ data: plan.journal, skipDuplicates: true });
  const journal = await db.journal.findUniqueOrThrow({ where: { kind_movementId: { kind: "movement", movementId } } });
  if (count === 0) return { journalId: journal.id, created: false };

  await db.posting.createMany({
    data: [
      { accountId: holdings.id, ...credit },
      { accountId: outflows.id, ...debit },
    ].map((leg) => ({ tenantId, journalId: journal.id, accountId: leg.accountId, assetId: leg.account.assetId, amount: leg.amount.toString() })),
  });
  return { journalId: journal.id, created: true };
}
