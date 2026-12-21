import { createZodDto } from "nestjs-zod";
import { z } from "zod";
import { pageOf, pageQuerySchema } from "../common/pagination.js";

const label = z
  .string()
  .min(1)
  .max(255)
  .refine((value) => !value.includes("\u0000"), { message: "Must not contain a NUL character." })
  .describe("A note of the tenant's own, for example an invoice number. Never on chain.");

export const destinationSchema = z.object({
  id: z.uuid(),
  customerId: z.uuid(),
  vaultId: z.uuid(),
  muxId: z
    .string()
    .regex(/^[1-9][0-9]{0,19}$/)
    .describe("The mux id, 1 to 2^64 - 1. A string: it does not fit a JavaScript number."),
  wAddress: z.string().describe("The `W...` address a payer sends to: the vault and the mux id."),
  label: label.nullable(),
  createdAt: z.iso.datetime(),
});

export const createDestinationSchema = z.object({
  customerId: z.uuid(),
  vaultId: z.uuid(),
  label: label.optional(),
});

export const listDestinationsQuerySchema = pageQuerySchema.extend({
  customerId: z.uuid().optional().describe("Only the destinations of this customer."),
  vaultId: z.uuid().optional().describe("Only the destinations on this vault."),
});

export type DestinationView = z.infer<typeof destinationSchema>;
export type CreateDestinationInput = z.infer<typeof createDestinationSchema>;
export type ListDestinationsQuery = z.infer<typeof listDestinationsQuerySchema>;

export class DestinationDto extends createZodDto(destinationSchema) {}
export class DestinationPageDto extends createZodDto(pageOf(destinationSchema)) {}
export class CreateDestinationDto extends createZodDto(createDestinationSchema) {}
export class ListDestinationsQueryDto extends createZodDto(listDestinationsQuerySchema) {}
export class DestinationIdParams extends createZodDto(z.object({ id: z.uuid() })) {}
