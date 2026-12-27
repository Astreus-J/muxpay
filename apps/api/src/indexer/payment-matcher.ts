import { parseSacEvent, type NormalizedRemoval, type NormalizedTransfer } from "@muxpay/stellar";
import type { Prisma } from "../generated/prisma/client.js";
import { postPayment } from "../ledger/payment-posting.js";
import { enqueuePaymentEvents, type OutboxResult, type PaymentToAnnounce } from "../webhooks/outbox.js";
import type { IndexerLogger } from "./indexer-loop.js";
import {
  decideMatch,
  decideMovement,
  destinationKey,
  outflowOf,
  removalOf,
  type IgnoreReason,
  type MatchDestination,
  type MatchVault,
  type MovementCandidate,
} from "./match-decision.js";
import type { NewEvents, NewEventsHandler } from "./new-events-handler.js";
import { writeMovements, type PendingMovement } from "./vault-movement-writer.js";

export interface PaymentMatcherOptions {
  network: "testnet" | "mainnet";
  logger: IndexerLogger;
}

/** One payment to write, in the order the node sent its event. */
interface PendingPayment {
  transfer: NormalizedTransfer;
  tenantId: string;
  vaultId: string;
  assetId: string;
  status: "confirmed" | "unattributed";
  destinationId: string | null;
  customerId: string | null;
}

/**
 * The matcher (I-03): for every event stored for the first time, decide ignore, unattributed or confirmed, and write
 * the payment with its journal. It runs inside the page's transaction (`NewEventsHandler`), so the payments commit with
 * the raw events and the cursor, or none of them does.
 *
 * Facts it uses, all read in that transaction:
 *   - the vaults whose contract id is the destination of some transfer of the page: verified, on this network, with the
 *     assets they hold enabled. A pending or disabled vault is not followed, so a transfer into it stays in raw events;
 *   - the destinations named by the page's muxed transfers, compared as NUMERIC (a u64 does not fit a JS number).
 *
 * A payment is booked in the ledger here, because a payment without its journal would be money the books do not know
 * about, and it is announced here too (W-03): its `payment.confirmed` or `payment.unattributed` event and the
 * deliveries to the subscribed endpoints are written in the same transaction (`enqueuePaymentEvents`), so a committed
 * payment always has its notification queued and a rolled-back page has none.
 *
 * What leaves a vault is booked here too (I-09): a transfer the vault sends (a `withdraw` or a `sweep`), a `burn` and a
 * `clawback` of its balance become a vault movement with a journal that lowers the vault's holdings and credits no
 * customer. A clawback is also logged at `warn`: it is the issuer acting on a balance, and someone should know.
 *
 * What it does not do, with their own issues: the status transitions (P-03), and the delivery itself (W-05).
 */
export class PaymentMatcher implements NewEventsHandler {
  constructor(private readonly options: PaymentMatcherOptions) {}

  async handle(tx: Prisma.TransactionClient, batch: NewEvents): Promise<void> {
    const registry = new Set(batch.page.contractIds);
    const transfers: NormalizedTransfer[] = [];
    const removals: NormalizedRemoval[] = [];
    const unrecognized = new Map<string, string[]>();
    for (const event of batch.events) {
      const parsed = parseSacEvent(event, registry);
      if (parsed.status === "parsed") transfers.push(parsed.transfer);
      else if (parsed.status === "removal") removals.push(parsed.removal);
      // An unregistered contract or another event type is not ours. A registered SAC's event we cannot read is a
      // possible lost payment: it stays in raw events, and it is reported here so that someone looks (VF-47).
      else if (parsed.status === "unrecognized") unrecognized.set(parsed.reason, [...(unrecognized.get(parsed.reason) ?? []), event.id]);
    }
    for (const [reason, eventIds] of unrecognized) {
      this.options.logger.warn(
        { reason, count: eventIds.length, eventIds: eventIds.slice(0, 5) },
        "unrecognized event of a registered SAC; stored raw, no payment",
      );
    }
    if (transfers.length === 0 && removals.length === 0) return;

    const vaults = await this.loadVaults(tx, [...transfers.flatMap((t) => [t.to, t.from]), ...removals.map((r) => r.from)]);
    const destinations = await this.loadDestinations(tx, transfers, vaults);

    const pending: PendingPayment[] = [];
    const ignored = new Map<IgnoreReason, number>();
    for (const transfer of transfers) {
      const decision = decideMatch(transfer, vaults, destinations);
      if (decision.outcome === "ignore") ignored.set(decision.reason, (ignored.get(decision.reason) ?? 0) + 1);
      else pending.push({ transfer, ...decision });
    }

    const outbox = pending.length > 0 ? await this.writePayments(tx, pending) : { events: 0, deliveries: 0 };
    const movements = await this.writeVaultMovements(tx, this.movementsOf(transfers, removals, vaults, ignored));
    this.options.logger.info(
      {
        events: batch.events.length,
        transfers: transfers.length,
        confirmed: pending.filter((p) => p.status === "confirmed").length,
        unattributed: pending.filter((p) => p.status === "unattributed").length,
        movements: movements.length,
        ignored: Object.fromEntries(ignored),
        webhookEvents: outbox.events,
        webhookDeliveries: outbox.deliveries,
        unrecognized: [...unrecognized.values()].reduce((sum, ids) => sum + ids.length, 0),
      },
      "page matched",
    );
  }

  /** What the page takes out of an address, in the node's order: the transfers it sends and the burns and clawbacks of its balance. */
  private movementsOf(
    transfers: NormalizedTransfer[],
    removals: NormalizedRemoval[],
    vaults: ReadonlyMap<string, MatchVault>,
    ignored: Map<IgnoreReason, number>,
  ): PendingMovement[] {
    const found: { eventId: string; ledger: number; txHash: string; ledgerClosedAt: string; counterparty: string | null; candidate: MovementCandidate }[] = [];
    for (const t of transfers) {
      const candidate = outflowOf(t);
      // A transfer from an address that is not a contract cannot be a vault's: look no further. One a vault sends to itself leaves nothing.
      if (candidate !== null && t.from !== t.to && vaults.has(candidate.from)) {
        found.push({ eventId: t.eventId, ledger: t.ledger, txHash: t.txHash, ledgerClosedAt: t.ledgerClosedAt, counterparty: t.to, candidate });
      }
    }
    for (const r of removals) {
      found.push({ eventId: r.eventId, ledger: r.ledger, txHash: r.txHash, ledgerClosedAt: r.ledgerClosedAt, counterparty: null, candidate: removalOf(r) });
    }
    found.sort((a, b) => (a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0));
    const pending: PendingMovement[] = [];
    for (const { candidate, counterparty, ...event } of found) {
      const decision = decideMovement(candidate, vaults);
      if (decision.outcome === "ignore") {
        // An outflow is counted under the same reasons as an inflow, but only when it is a vault's: a transfer of a wallet is not ours to count.
        if (vaults.has(candidate.from)) ignored.set(decision.reason, (ignored.get(decision.reason) ?? 0) + 1);
        continue;
      }
      pending.push({
        ...event,
        kind: candidate.kind,
        amount: candidate.amount,
        counterparty,
        tenantId: decision.tenantId,
        vaultId: decision.vaultId,
        assetId: decision.assetId,
      });
    }
    return pending;
  }

  private async writeVaultMovements(tx: Prisma.TransactionClient, pending: PendingMovement[]): Promise<PendingMovement[]> {
    if (pending.length === 0) return [];
    const written = await writeMovements(tx, this.options.network, pending);
    for (const { movement, movementId } of written) {
      if (movement.kind !== "clawback") continue;
      this.options.logger.warn(
        {
          movementId,
          vaultId: movement.vaultId,
          assetId: movement.assetId,
          amount: movement.amount.toString(),
          eventId: movement.eventId,
          ledger: movement.ledger,
        },
        "clawback of a vault's balance recorded; the issuer took funds out of the vault",
      );
    }
    return written.map((w) => w.movement);
  }

  /** Vaults among the given addresses (a transfer's destination or sender, an address a burn or a clawback hit), keyed by contract id. */
  private async loadVaults(tx: Prisma.TransactionClient, addresses: (string | null)[]): Promise<Map<string, MatchVault>> {
    // Only a contract can be a vault; most addresses on a busy network are accounts (`G...`).
    const contractIds = [...new Set(addresses.filter((a): a is string => a !== null && a.startsWith("C")))];
    if (contractIds.length === 0) return new Map();
    const rows = await tx.vault.findMany({
      where: { network: this.options.network, status: "verified", contractId: { in: contractIds } },
      select: {
        id: true,
        tenantId: true,
        contractId: true,
        assets: { where: { enabled: true }, select: { assetId: true, asset: { select: { sacContractId: true } } } },
      },
    });
    return new Map(
      rows.map((row) => [
        row.contractId,
        {
          id: row.id,
          tenantId: row.tenantId,
          assets: new Map(row.assets.map((held) => [held.asset.sacContractId, held.assetId])),
        },
      ]),
    );
  }

  /** The destinations named by the muxed transfers into followed vaults, in one query, compared as NUMERIC. */
  private async loadDestinations(
    tx: Prisma.TransactionClient,
    transfers: NormalizedTransfer[],
    vaults: ReadonlyMap<string, MatchVault>,
  ): Promise<Map<string, MatchDestination>> {
    const wanted = new Map<string, { vaultId: string; muxId: bigint }>();
    for (const transfer of transfers) {
      const vault = vaults.get(transfer.to);
      if (vault === undefined || transfer.muxedId === null) continue;
      wanted.set(destinationKey(vault.id, transfer.muxedId), { vaultId: vault.id, muxId: transfer.muxedId });
    }
    if (wanted.size === 0) return new Map();
    const pairs = [...wanted.values()];
    const rows = await tx.$queryRaw<{ id: string; tenant_id: string; customer_id: string; vault_id: string; mux_id: string }[]>`
      SELECT d.id, d.tenant_id, d.customer_id, d.vault_id, d.mux_id::text AS mux_id
      FROM destinations d
      JOIN unnest(${pairs.map((p) => p.vaultId)}::uuid[], ${pairs.map((p) => p.muxId.toString())}::numeric[]) AS q(vault_id, mux_id)
        ON d.vault_id = q.vault_id AND d.mux_id = q.mux_id
    `;
    return new Map(rows.map((row) => [destinationKey(row.vault_id, BigInt(row.mux_id)), { id: row.id, tenantId: row.tenant_id, customerId: row.customer_id }]));
  }

  private async writePayments(tx: Prisma.TransactionClient, pending: PendingPayment[]): Promise<OutboxResult> {
    const created = await tx.payment.createManyAndReturn({
      data: pending.map((p) => ({
        tenantId: p.tenantId,
        network: this.options.network,
        eventId: p.transfer.eventId,
        vaultId: p.vaultId,
        destinationId: p.destinationId,
        customerId: p.customerId,
        assetId: p.assetId,
        amount: p.transfer.amount.toString(),
        fromAddress: p.transfer.from,
        txHash: p.transfer.txHash,
        ledger: p.transfer.ledger,
        occurredAt: occurredAt(p.transfer),
        status: p.status,
      })),
      // The handler only sees events that were new, so a conflict here cannot happen. If it does, the count below says so.
      skipDuplicates: true,
      select: { id: true, eventId: true },
    });
    if (created.length !== pending.length) {
      // An event is stored once and becomes a payment once, in the same transaction. A shortfall means a payment
      // exists for an event the database had not stored: stop and retry rather than book on top of it.
      throw new Error(`expected ${pending.length} new payments and the database created ${created.length}`);
    }
    const idOf = new Map(created.map((row) => [row.eventId, row.id]));
    const announce: PaymentToAnnounce[] = [];
    for (const p of pending) {
      const paymentId = idOf.get(p.transfer.eventId);
      if (paymentId === undefined) throw new Error(`payment of event ${p.transfer.eventId} was not returned by the insert`);
      await postPayment(tx, {
        tenantId: p.tenantId,
        paymentId,
        vaultId: p.vaultId,
        assetId: p.assetId,
        amount: p.transfer.amount,
        customerId: p.customerId,
      });
      announce.push({
        paymentId,
        tenantId: p.tenantId,
        status: p.status,
        customerId: p.customerId,
        destinationId: p.destinationId,
        vaultId: p.vaultId,
        assetId: p.assetId,
        amount: p.transfer.amount,
        from: p.transfer.from,
        txHash: p.transfer.txHash,
        ledger: p.transfer.ledger,
        eventId: p.transfer.eventId,
        occurredAt: occurredAt(p.transfer),
      });
    }
    return enqueuePaymentEvents(tx, announce);
  }
}

function occurredAt(transfer: NormalizedTransfer): Date {
  const date = new Date(transfer.ledgerClosedAt);
  if (Number.isNaN(date.getTime())) throw new RangeError(`event ${transfer.eventId} has an unreadable close time: ${transfer.ledgerClosedAt}`);
  return date;
}
