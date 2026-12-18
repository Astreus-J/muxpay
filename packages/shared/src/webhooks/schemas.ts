import { z } from "zod";

/**
 * Webhook payload contract (ADR-0012). Within a major version the envelope and
 * event data only change additively, so unknown fields are ignored on parse.
 */
export const WEBHOOK_API_VERSION = "v1" as const;

export const WEBHOOK_EVENT_TYPES = ["payment.confirmed", "payment.unattributed", "reconciliation.mismatch"] as const;

export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];

const eventIdSchema = z.string().regex(/^evt_[A-Za-z0-9_-]+$/, "Event id must start with evt_");
const apiVersionSchema = z.literal(WEBHOOK_API_VERSION);
const timestampSchema = z.iso.datetime({ offset: true });
const uuidSchema = z.uuid();

/** Base units are decimal strings on the wire: never a JSON number. */
const amountSchema = z.string().regex(/^[1-9][0-9]{0,38}$/, "Amount must be a positive base-unit integer as a decimal string");
const balanceSchema = z.string().regex(/^(0|[1-9][0-9]{0,38})$/, "Balance must be a non-negative base-unit integer as a decimal string");
const differenceSchema = z.string().regex(/^(0|-?[1-9][0-9]{0,38})$/, "Difference must be a signed base-unit integer as a decimal string");

/** Sender of a SAC transfer: a classic account (G...) or a contract (C...). */
const fromAddressSchema = z.string().regex(/^[GC][A-Z2-7]{55}$/, "Sender must be a Stellar G... or C... address");
const txHashSchema = z.string().regex(/^[0-9a-f]{64}$/, "Transaction hash must be 64 lowercase hex characters");
const ledgerSchema = z.number().int().min(0).max(0xffffffff);
const rpcEventIdSchema = z.string().regex(/^\d+-\d+$/, "Event id must be the Stellar RPC event id (<ledger>-<index>)");

const paymentDetails = {
  vaultId: uuidSchema,
  assetId: uuidSchema,
  amount: amountSchema,
  from: fromAddressSchema,
  txHash: txHashSchema,
  ledger: ledgerSchema,
  eventId: rpcEventIdSchema,
  occurredAt: timestampSchema,
};

export const PaymentConfirmedDataSchema = z.object({
  id: uuidSchema,
  status: z.literal("confirmed"),
  customerId: uuidSchema,
  destinationId: uuidSchema,
  ...paymentDetails,
});

export const PaymentUnattributedDataSchema = z.object({
  id: uuidSchema,
  status: z.literal("unattributed"),
  customerId: z.null(),
  destinationId: z.null(),
  ...paymentDetails,
});

/** Candidate explanations for a vault balance vs subledger difference (P-04). */
export const ReconciliationMismatchCauseSchema = z.enum(["unindexed_ledger", "unattributed", "clawback"]);

export const ReconciliationMismatchDataSchema = z.object({
  vaultId: uuidSchema,
  assetId: uuidSchema,
  onChainBalance: balanceSchema,
  subledgerBalance: balanceSchema,
  difference: differenceSchema,
  indexedLedger: ledgerSchema,
  chainLedger: ledgerSchema,
  causes: z.array(ReconciliationMismatchCauseSchema),
});

export const PaymentConfirmedEventSchema = z.object({
  id: eventIdSchema,
  type: z.literal("payment.confirmed"),
  api_version: apiVersionSchema,
  created_at: timestampSchema,
  data: PaymentConfirmedDataSchema,
});

export const PaymentUnattributedEventSchema = z.object({
  id: eventIdSchema,
  type: z.literal("payment.unattributed"),
  api_version: apiVersionSchema,
  created_at: timestampSchema,
  data: PaymentUnattributedDataSchema,
});

export const ReconciliationMismatchEventSchema = z.object({
  id: eventIdSchema,
  type: z.literal("reconciliation.mismatch"),
  api_version: apiVersionSchema,
  created_at: timestampSchema,
  data: ReconciliationMismatchDataSchema,
});

/** The event catalog: only the supported types are accepted. */
export const WebhookEventSchema = z.discriminatedUnion("type", [
  PaymentConfirmedEventSchema,
  PaymentUnattributedEventSchema,
  ReconciliationMismatchEventSchema,
]);

export type PaymentConfirmedData = z.infer<typeof PaymentConfirmedDataSchema>;
export type PaymentUnattributedData = z.infer<typeof PaymentUnattributedDataSchema>;
export type ReconciliationMismatchCause = z.infer<typeof ReconciliationMismatchCauseSchema>;
export type ReconciliationMismatchData = z.infer<typeof ReconciliationMismatchDataSchema>;
export type PaymentConfirmedEvent = z.infer<typeof PaymentConfirmedEventSchema>;
export type PaymentUnattributedEvent = z.infer<typeof PaymentUnattributedEventSchema>;
export type ReconciliationMismatchEvent = z.infer<typeof ReconciliationMismatchEventSchema>;
export type WebhookEvent = z.infer<typeof WebhookEventSchema>;
