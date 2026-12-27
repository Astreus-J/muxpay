import { z } from "zod";

/**
 * Webhook payload contract (ADR-0012). Within a major version the envelope and
 * event data only change additively, so unknown fields are ignored on parse.
 */
export const WEBHOOK_API_VERSION = "v1" as const;

export const WEBHOOK_EVENT_TYPES = ["payment.confirmed", "payment.unattributed", "payment.reversed", "reconciliation.mismatch"] as const;

export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];

const eventIdSchema = z.string().regex(/^evt_[A-Za-z0-9_-]+$/, "Event id must start with evt_");
const apiVersionSchema = z.literal(WEBHOOK_API_VERSION);
const timestampSchema = z.iso.datetime({ offset: true });
const uuidSchema = z.uuid();

/** Largest Stellar amount: amounts are i128 on chain. */
export const I128_MAX = 2n ** 127n - 1n;

/** Parses a base-unit decimal string, or returns null; refinements also run on values a regex rejected. */
function toBigInt(value: string): bigint | null {
  return /^-?[0-9]+$/.test(value) ? BigInt(value) : null;
}

const withinI128 = (value: string): boolean => {
  const parsed = toBigInt(value);
  return parsed === null || (parsed < 0n ? -parsed : parsed) <= I128_MAX;
};
const I128_MESSAGE = "Value must fit in a Stellar i128 amount";

/** Base units are decimal strings on the wire: never a JSON number. */
const amountSchema = z
  .string()
  .regex(/^[1-9][0-9]{0,38}$/, "Amount must be a positive base-unit integer as a decimal string")
  .refine(withinI128, I128_MESSAGE);
const balanceSchema = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,38})$/, "Balance must be a non-negative base-unit integer as a decimal string")
  .refine(withinI128, I128_MESSAGE);
const differenceSchema = z
  .string()
  .regex(/^(0|-?[1-9][0-9]{0,38})$/, "Difference must be a signed base-unit integer as a decimal string")
  .refine(withinI128, I128_MESSAGE);

/** Sender of a SAC transfer: a classic account (G...) or a contract (C...). */
const fromAddressSchema = z.string().regex(/^[GC][A-Z2-7]{55}$/, "Sender must be a Stellar G... or C... address");
const txHashSchema = z.string().regex(/^[0-9a-f]{64}$/, "Transaction hash must be 64 lowercase hex characters");
const ledgerSchema = z.number().int().min(0).max(0xffffffff);
const rpcEventIdSchema = z.string().regex(/^\d+-\d+$/, "Event id must be the Stellar RPC event id (<ledger>-<index>)");

const paymentDetails = {
  vaultId: uuidSchema,
  assetId: uuidSchema,
  amount: amountSchema,
  /** `null` for a mint, which has no sender: the payments API says the same (`from`). */
  from: fromAddressSchema.nullable(),
  txHash: txHashSchema,
  ledger: ledgerSchema,
  eventId: rpcEventIdSchema,
  occurredAt: timestampSchema,
};

export const PaymentConfirmedDataSchema = z.object({
  id: uuidSchema,
  status: z.literal("confirmed"),
  customerId: uuidSchema,
  /** Null for a payment that was unattributed and then assigned to a customer by hand (P-07): nobody paid to one of the customer's addresses. */
  destinationId: uuidSchema.nullable(),
  ...paymentDetails,
});

export const PaymentUnattributedDataSchema = z.object({
  id: uuidSchema,
  status: z.literal("unattributed"),
  customerId: z.null(),
  destinationId: z.null(),
  ...paymentDetails,
});

/**
 * A payment that was reversed by hand (P-05). It keeps what it had: the customer and destination it was attributed to,
 * or none when it was never attributed, so both may be null.
 */
export const PaymentReversedDataSchema = z.object({
  id: uuidSchema,
  status: z.literal("reversed"),
  customerId: uuidSchema.nullable(),
  destinationId: uuidSchema.nullable(),
  ...paymentDetails,
});

/** Candidate explanations for a vault balance vs subledger difference (P-04). */
export const ReconciliationMismatchCauseSchema = z.enum(["unindexed_ledger", "unattributed", "clawback"]);

/**
 * `difference` is `onChainBalance - subledgerBalance` and is never zero: a matching vault emits no
 * event. `causes` may be empty when no candidate explains the difference, and `indexedLedger` may
 * briefly exceed `chainLedger` when RPC nodes lag each other, so neither is constrained.
 */
export const ReconciliationMismatchDataSchema = z
  .object({
    vaultId: uuidSchema,
    assetId: uuidSchema,
    onChainBalance: balanceSchema,
    subledgerBalance: balanceSchema,
    difference: differenceSchema,
    indexedLedger: ledgerSchema,
    chainLedger: ledgerSchema,
    causes: z.array(ReconciliationMismatchCauseSchema),
  })
  .superRefine((data, ctx) => {
    const [onChain, subledger, difference] = [data.onChainBalance, data.subledgerBalance, data.difference].map(toBigInt);
    if (onChain == null || subledger == null || difference == null) return;
    const expected = onChain - subledger;
    if (expected === 0n || difference !== expected) {
      ctx.addIssue({ code: "custom", path: ["difference"], message: "Difference must equal onChainBalance - subledgerBalance and not be zero" });
    }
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

export const PaymentReversedEventSchema = z.object({
  id: eventIdSchema,
  type: z.literal("payment.reversed"),
  api_version: apiVersionSchema,
  created_at: timestampSchema,
  data: PaymentReversedDataSchema,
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
  PaymentReversedEventSchema,
  ReconciliationMismatchEventSchema,
]);

export type PaymentConfirmedData = z.infer<typeof PaymentConfirmedDataSchema>;
export type PaymentReversedData = z.infer<typeof PaymentReversedDataSchema>;
export type PaymentUnattributedData = z.infer<typeof PaymentUnattributedDataSchema>;
export type ReconciliationMismatchCause = z.infer<typeof ReconciliationMismatchCauseSchema>;
export type ReconciliationMismatchData = z.infer<typeof ReconciliationMismatchDataSchema>;
export type PaymentConfirmedEvent = z.infer<typeof PaymentConfirmedEventSchema>;
export type PaymentReversedEvent = z.infer<typeof PaymentReversedEventSchema>;
export type PaymentUnattributedEvent = z.infer<typeof PaymentUnattributedEventSchema>;
export type ReconciliationMismatchEvent = z.infer<typeof ReconciliationMismatchEventSchema>;
export type WebhookEvent = z.infer<typeof WebhookEventSchema>;
