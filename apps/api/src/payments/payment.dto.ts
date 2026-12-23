import { createZodDto } from "nestjs-zod";
import { z } from "zod";
import { pageOf, pageQuerySchema } from "../common/pagination.js";

/** Base units as a decimal string: an i128 does not fit a JSON number (docs/api/README.md). */
const amount = z
  .string()
  .regex(/^[0-9]+$/)
  .describe("Amount in base units, as a decimal string.");

export const paymentStatusSchema = z.enum(["confirmed", "unattributed", "reversed"]);

export const paymentSchema = z.object({
  id: z.uuid(),
  status: paymentStatusSchema,
  customerId: z.uuid().nullable().describe("Null while the payment is unattributed."),
  destinationId: z.uuid().nullable(),
  vaultId: z.uuid(),
  assetId: z.uuid(),
  amount,
  from: z.string().nullable().describe("The sender's address; null for a mint."),
  txHash: z.string().describe("Chain evidence: the transaction."),
  ledger: z.number().int().describe("Chain evidence: the ledger it closed in."),
  eventId: z.string().describe("Chain evidence: the contract event, `<TOID>-<index>`."),
  occurredAt: z.iso.datetime().describe("When the ledger closed."),
});

const dateBound = z.iso.datetime({ offset: true });

/** Filters of `GET /v1/payments`, on top of `limit` and `cursor`. `from` is inclusive and `to` exclusive, on `occurredAt`. */
export const listPaymentsQuerySchema = pageQuerySchema
  .extend({
    customerId: z.uuid().optional(),
    status: paymentStatusSchema.optional(),
    assetId: z.uuid().optional(),
    vaultId: z.uuid().optional(),
    from: dateBound.optional().describe("Payments that occurred at or after this time."),
    to: dateBound.optional().describe("Payments that occurred before this time."),
  })
  .refine((query) => query.from === undefined || query.to === undefined || Date.parse(query.from) < Date.parse(query.to), {
    message: "`from` must be before `to`.",
    path: ["from"],
  });

/** Like `amount`, for a figure that can be below zero: a vault that sent out more than the subledger saw come in. */
const signedAmount = z
  .string()
  .regex(/^-?[0-9]+$/)
  .describe("Amount in base units, as a decimal string; negative when more left than the subledger saw arrive.");

export const balancesSchema = z.object({
  customerId: z.uuid(),
  balances: z.array(z.object({ assetId: z.uuid(), amount })).describe("One entry per asset the customer has been credited in, from the ledger postings."),
});

export const vaultBalancesSchema = z.object({
  vaultId: z.uuid(),
  assets: z
    .array(
      z.object({
        assetId: z.uuid(),
        total: signedAmount.describe(
          "What the subledger says the vault holds in this asset: attributed plus unattributed plus owed back, minus what left it. Below zero when more left than the subledger saw arrive, for example funds that were there before the vault was registered.",
        ),
        attributed: amount.describe("The part credited to customers. What left the vault does not reduce it."),
        unattributed: amount.describe("The part that arrived without a known destination and waits for an owner."),
        owedBack: amount.describe(
          "What reversals have moved out of customers' and the unattributed balances to be paid back, in total. It is credited to no one and is not reduced when a refund is booked: the refund lowers `total` and `outflows` instead.",
        ),
        outflows: amount.describe("What left the vault with no customer behind it: sweeps, withdrawals, burns and clawbacks."),
      }),
    )
    .describe("One entry per asset the vault has received, from the ledger postings."),
});

export type VaultBalancesView = z.infer<typeof vaultBalancesSchema>;
export type PaymentView = z.infer<typeof paymentSchema>;
export type ListPaymentsQuery = z.infer<typeof listPaymentsQuerySchema>;
export type BalancesView = z.infer<typeof balancesSchema>;

export class PaymentDto extends createZodDto(paymentSchema) {}
export class PaymentPageDto extends createZodDto(pageOf(paymentSchema)) {}
export class ListPaymentsQueryDto extends createZodDto(listPaymentsQuerySchema) {}
export class PaymentIdParams extends createZodDto(z.object({ id: z.uuid() })) {}
export class BalancesDto extends createZodDto(balancesSchema) {}
export class BalancesParams extends createZodDto(z.object({ id: z.uuid() })) {}
export class VaultBalancesDto extends createZodDto(vaultBalancesSchema) {}
export class VaultBalancesParams extends createZodDto(z.object({ id: z.uuid() })) {}
