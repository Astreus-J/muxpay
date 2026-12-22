import { randomBytes } from "node:crypto";
import {
  PaymentConfirmedEventSchema,
  PaymentReversedEventSchema,
  PaymentUnattributedEventSchema,
  ReconciliationMismatchEventSchema,
  WEBHOOK_API_VERSION,
  type PaymentConfirmedEvent,
  type PaymentReversedEvent,
  type PaymentUnattributedEvent,
  type ReconciliationMismatchData,
  type ReconciliationMismatchEvent,
} from "@muxpay/shared";
import type { Prisma } from "../generated/prisma/client.js";

/**
 * The transactional outbox (W-03, ADR-0004, ADR-0012). A payment and the notification that announces it are one fact:
 * `enqueuePaymentEvents` runs inside the transaction that books the payment, so either both are committed or neither
 * is, and the delivery worker (W-05) only ever sees notifications of payments that exist.
 *
 * What it writes, per payment:
 *   - one `webhook_events` row holding the complete envelope, under the dedupe key `<type>:<payment id>`;
 *   - one `webhook_deliveries` row per endpoint of the payment's tenant that is active and subscribed to the type, at
 *     the moment of the write. An endpoint created later does not get past events, and one disabled later keeps the
 *     rows it already has: the worker, not this module, decides whether to send those.
 *
 * Replays: the unique dedupe key makes a second call for the same payment create no event, and the deliveries are
 * written only for events this call created, so a replay creates no delivery either.
 */

export type PaymentEventType = "payment.confirmed" | "payment.unattributed" | "payment.reversed";

/** What the outbox needs to know about a booked payment, in the shapes the payment table has. */
export interface PaymentToAnnounce {
  paymentId: string;
  tenantId: string;
  status: "confirmed" | "unattributed" | "reversed";
  /** Set when the status is `confirmed`; a reversed payment keeps what it had, so it may or may not have one. */
  customerId: string | null;
  destinationId: string | null;
  vaultId: string;
  assetId: string;
  /** Base units, always positive. */
  amount: bigint;
  /** `G...` or `C...`; null for a mint. */
  from: string | null;
  txHash: string;
  ledger: number;
  /** The id of the chain event the payment came from, `<ledger>-<index>`. */
  eventId: string;
  occurredAt: Date;
}

export interface OutboxOptions {
  /** The clock; one reading stamps every event of the call. */
  now?: () => Date;
  /** Makes the id of an event. Replaced in tests. */
  newEventId?: (now: Date) => string;
  /** Rows per INSERT; `ROWS_PER_INSERT` unless a test wants to cross the boundary with few rows. */
  rowsPerInsert?: number;
}

export interface OutboxResult {
  /** Events this call created: payments announced before are not counted. */
  events: number;
  deliveries: number;
}

/** The event type announcing a payment of this status. */
export function eventTypeOf(status: PaymentToAnnounce["status"]): PaymentEventType {
  return EVENT_TYPE_OF_STATUS[status];
}

const EVENT_TYPE_OF_STATUS: Readonly<Record<PaymentToAnnounce["status"], PaymentEventType>> = {
  confirmed: "payment.confirmed",
  unattributed: "payment.unattributed",
  reversed: "payment.reversed",
};

const EVENT_SCHEMA_OF_STATUS = {
  confirmed: PaymentConfirmedEventSchema,
  unattributed: PaymentUnattributedEventSchema,
  reversed: PaymentReversedEventSchema,
} as const;

/** The key a payment's event is deduplicated on: one event per payment and type, forever. */
export function dedupeKeyOf(type: PaymentEventType, paymentId: string): string {
  return `${type}:${paymentId}`;
}

/** `evt_` + 32 hex characters: the close time in milliseconds (so ids sort by age), then 80 random bits. */
export function newWebhookEventId(now: Date): string {
  return `evt_${now.getTime().toString(16).padStart(12, "0")}${randomBytes(10).toString("hex")}`;
}

/**
 * The envelope of a payment's event, checked against the published contract before it is stored. A payment whose
 * envelope does not parse is a bug on our side (the table's CHECKs already limit what a payment can be); it throws,
 * which rolls the page back, rather than queue something no consumer could read.
 */
export function buildPaymentEvent(
  payment: PaymentToAnnounce,
  id: string,
  createdAt: Date,
): PaymentConfirmedEvent | PaymentUnattributedEvent | PaymentReversedEvent {
  const data = {
    id: payment.paymentId,
    status: payment.status,
    customerId: payment.customerId,
    destinationId: payment.destinationId,
    vaultId: payment.vaultId,
    assetId: payment.assetId,
    amount: payment.amount.toString(),
    from: payment.from,
    txHash: payment.txHash,
    ledger: payment.ledger,
    eventId: payment.eventId,
    occurredAt: payment.occurredAt.toISOString(),
  };
  const parsed = EVENT_SCHEMA_OF_STATUS[payment.status].safeParse({
    id,
    type: eventTypeOf(payment.status),
    api_version: WEBHOOK_API_VERSION,
    created_at: createdAt.toISOString(),
    data,
  });
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ");
    throw new Error(`payment ${payment.paymentId} cannot be announced, its event does not match the webhook contract: ${problems}`);
  }
  return parsed.data;
}

/** Rows per INSERT, so that a page full of payments and endpoints stays well under the driver's parameter limit. */
export const ROWS_PER_INSERT = 1000;

/**
 * Queues the notifications of payments that were just booked. Call it in the payment's transaction. Returns what it
 * created: for a payment announced before, nothing.
 */
export async function enqueuePaymentEvents(
  tx: Prisma.TransactionClient,
  payments: readonly PaymentToAnnounce[],
  options: OutboxOptions = {},
): Promise<OutboxResult> {
  if (payments.length === 0) return { events: 0, deliveries: 0 };
  const now = (options.now ?? (() => new Date()))();
  const newEventId = options.newEventId ?? newWebhookEventId;
  const batch = options.rowsPerInsert ?? ROWS_PER_INSERT;

  const rows = payments.map((payment) => {
    const type = eventTypeOf(payment.status);
    const event = buildPaymentEvent(payment, newEventId(now), now);
    return {
      id: event.id,
      tenantId: payment.tenantId,
      type,
      paymentId: payment.paymentId,
      dedupeKey: dedupeKeyOf(type, payment.paymentId),
      payload: event,
      createdAt: now,
    };
  });

  // `skipDuplicates` is `ON CONFLICT DO NOTHING` and only the rows it inserted come back: a payment announced before
  // returns nothing, and so gets no deliveries below. (The deliveries need no such guard: a delivery exists only after
  // its event, and an event that was just created has none.)
  const created: { id: string; tenantId: string; type: string }[] = [];
  for (let from = 0; from < rows.length; from += batch) {
    created.push(
      ...(await tx.webhookEvent.createManyAndReturn({
        data: rows.slice(from, from + batch),
        skipDuplicates: true,
        select: { id: true, tenantId: true, type: true },
      })),
    );
  }
  if (created.length === 0) return { events: 0, deliveries: 0 };

  return { events: created.length, deliveries: await fanOut(tx, created, batch) };
}

/**
 * One delivery per active endpoint of the event's tenant that is subscribed to its type, at this moment. One read of the
 * endpoints for all the events. No `skipDuplicates`: either every row goes in or the insert fails and takes the
 * transaction with it. Returns how many deliveries it wrote.
 */
async function fanOut(tx: Prisma.TransactionClient, created: readonly { id: string; tenantId: string; type: string }[], batch: number): Promise<number> {
  const endpoints = await tx.webhookEndpoint.findMany({
    where: { tenantId: { in: [...new Set(created.map((event) => event.tenantId))] }, status: "active" },
    select: { id: true, tenantId: true, events: true },
    orderBy: { id: "asc" },
  });
  const deliveries = created.flatMap((event) =>
    endpoints
      .filter((endpoint) => endpoint.tenantId === event.tenantId && endpoint.events.includes(event.type))
      .map((endpoint) => ({ tenantId: event.tenantId, eventId: event.id, endpointId: endpoint.id })),
  );
  for (let from = 0; from < deliveries.length; from += batch) {
    await tx.webhookDelivery.createMany({ data: deliveries.slice(from, from + batch) });
  }
  return deliveries.length;
}

/**
 * The key a reconciliation mismatch is deduplicated on: the same vault, asset, chain ledger and difference is one event,
 * so asking twice for the same ledger does not announce it twice.
 */
export function mismatchDedupeKeyOf(data: Pick<ReconciliationMismatchData, "vaultId" | "assetId" | "chainLedger" | "difference">): string {
  return `reconciliation.mismatch:${data.vaultId}:${data.assetId}:${data.chainLedger}:${data.difference}`;
}

/** The envelope of a mismatch, checked against the published contract before it is stored. */
export function buildMismatchEvent(data: ReconciliationMismatchData, id: string, createdAt: Date): ReconciliationMismatchEvent {
  const parsed = ReconciliationMismatchEventSchema.safeParse({
    id,
    type: "reconciliation.mismatch",
    api_version: WEBHOOK_API_VERSION,
    created_at: createdAt.toISOString(),
    data,
  });
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ");
    throw new Error(`reconciliation mismatch of vault ${data.vaultId} cannot be announced, its event does not match the webhook contract: ${problems}`);
  }
  return parsed.data;
}

/**
 * Queues `reconciliation.mismatch` for a tenant, in the caller's transaction. Returns `events: 0` when this vault, asset,
 * ledger and difference were announced before.
 */
export async function enqueueReconciliationMismatch(
  tx: Prisma.TransactionClient,
  tenantId: string,
  data: ReconciliationMismatchData,
  options: OutboxOptions = {},
): Promise<OutboxResult> {
  const now = (options.now ?? (() => new Date()))();
  const event = buildMismatchEvent(data, (options.newEventId ?? newWebhookEventId)(now), now);
  const created = await tx.webhookEvent.createManyAndReturn({
    data: [{ id: event.id, tenantId, type: event.type, paymentId: null, dedupeKey: mismatchDedupeKeyOf(data), payload: event, createdAt: now }],
    skipDuplicates: true,
    select: { id: true, tenantId: true, type: true },
  });
  if (created.length === 0) return { events: 0, deliveries: 0 };
  return { events: created.length, deliveries: await fanOut(tx, created, options.rowsPerInsert ?? ROWS_PER_INSERT) };
}
