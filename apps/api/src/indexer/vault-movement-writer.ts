import type { Prisma } from "../generated/prisma/client.js";
import { postMovement } from "../ledger/movement-posting.js";

/** One movement to write: the event it came from and the vault it left, decided by `decideMovement`. */
export interface PendingMovement {
  eventId: string;
  ledger: number;
  txHash: string;
  /** Close time of the ledger, as the node reported it. */
  ledgerClosedAt: string;
  kind: "outflow" | "burn" | "clawback";
  amount: bigint;
  /** Where an outflow went; null for a burn or a clawback. */
  counterparty: string | null;
  tenantId: string;
  vaultId: string;
  assetId: string;
}

export interface WrittenMovement {
  movementId: string;
  movement: PendingMovement;
}

/**
 * Writes the vault movements of a page, each with its journal (I-09), in the page's transaction. Like payments, a
 * movement is written only for an event stored for the first time, so a conflict cannot happen; if it does, the count
 * says so and the page fails and is read again.
 */
export async function writeMovements(tx: Prisma.TransactionClient, network: "testnet" | "mainnet", pending: PendingMovement[]): Promise<WrittenMovement[]> {
  const created = await tx.vaultMovement.createManyAndReturn({
    data: pending.map((p) => ({
      tenantId: p.tenantId,
      network,
      eventId: p.eventId,
      vaultId: p.vaultId,
      assetId: p.assetId,
      kind: p.kind,
      amount: p.amount.toString(),
      counterparty: p.counterparty,
      txHash: p.txHash,
      ledger: p.ledger,
      occurredAt: closedAt(p),
    })),
    skipDuplicates: true,
    select: { id: true, eventId: true },
  });
  if (created.length !== pending.length) {
    throw new Error(`expected ${pending.length} new vault movements and the database created ${created.length}`);
  }
  const idOf = new Map(created.map((row) => [row.eventId, row.id]));
  const written: WrittenMovement[] = [];
  for (const movement of pending) {
    const movementId = idOf.get(movement.eventId);
    if (movementId === undefined) throw new Error(`vault movement of event ${movement.eventId} was not returned by the insert`);
    await postMovement(tx, { tenantId: movement.tenantId, movementId, vaultId: movement.vaultId, assetId: movement.assetId, amount: movement.amount });
    written.push({ movementId, movement });
  }
  return written;
}

function closedAt(movement: PendingMovement): Date {
  const date = new Date(movement.ledgerClosedAt);
  if (Number.isNaN(date.getTime())) throw new RangeError(`event ${movement.eventId} has an unreadable close time: ${movement.ledgerClosedAt}`);
  return date;
}
