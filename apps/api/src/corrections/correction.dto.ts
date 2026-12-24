import { createZodDto } from "nestjs-zod";
import { z } from "zod";
import { MAX_I128 } from "../ledger/amounts.js";
import { ADJUSTMENT_DIRECTIONS } from "../ledger/posting-plan.js";

const reason = z
  .string()
  .min(1)
  .max(500)
  .refine((value) => !value.includes("\u0000"), { message: "Must not contain a NUL character." })
  .describe("Why the correction is made. Kept in the audit log, with who made it.");

export const reversePaymentSchema = z.object({ reason });

export const assignPaymentSchema = z.object({ customerId: z.uuid(), reason });

export const createAdjustmentSchema = z.object({
  vaultId: z.uuid(),
  assetId: z.uuid(),
  customerId: z.uuid(),
  amount: z
    .string()
    .regex(/^[1-9][0-9]*$/)
    .refine((value) => BigInt(value) <= MAX_I128, { message: "Must not exceed the largest i128." })
    .describe("Amount in base units, as a decimal string, at least 1."),
  direction: z
    .enum(ADJUSTMENT_DIRECTIONS)
    .describe("`credit_customer` moves the amount from the vault's unattributed money to the customer; `debit_customer` moves it back."),
  reason,
});

export const adjustmentSchema = createAdjustmentSchema.extend({
  id: z.uuid().describe("The adjustment journal."),
  createdAt: z.iso.datetime(),
});

export const paymentIdParamsSchema = z.object({ id: z.uuid() });

export type ReversePaymentInput = z.infer<typeof reversePaymentSchema>;
export type AssignPaymentInput = z.infer<typeof assignPaymentSchema>;
export type CreateAdjustmentInput = z.infer<typeof createAdjustmentSchema>;
export type AdjustmentView = z.infer<typeof adjustmentSchema>;

export class ReversePaymentDto extends createZodDto(reversePaymentSchema) {}
export class AssignPaymentDto extends createZodDto(assignPaymentSchema) {}
export class CreateAdjustmentDto extends createZodDto(createAdjustmentSchema) {}
export class AdjustmentDto extends createZodDto(adjustmentSchema) {}
export class ReversalParams extends createZodDto(paymentIdParamsSchema) {}
