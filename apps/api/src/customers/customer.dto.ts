import { createZodDto } from "nestjs-zod";
import { z } from "zod";
import { pageOf } from "../common/pagination.js";

/** Postgres text and jsonb cannot hold U+0000, so it is refused here as a 400 instead of failing later as a 500. */
const hasNul = (value: unknown): boolean => {
  if (typeof value === "string") return value.includes("\u0000");
  if (Array.isArray(value)) return value.some(hasNul);
  if (typeof value === "object" && value !== null) return Object.entries(value).some(([key, item]) => hasNul(key) || hasNul(item));
  return false;
};
const withoutNul = (value: unknown): boolean => !hasNul(value);
const noNul = { message: "Must not contain a NUL character." };

const externalId = z.string().min(1).max(255).refine(withoutNul, noNul).describe("The customer's id in the tenant's own system. Unique per tenant.");
const name = z.string().min(1).max(255).refine(withoutNul, noNul);
const metadata = z.record(z.string(), z.json()).refine(withoutNul, noNul).describe("Free-form JSON object kept for the tenant.");

export const customerSchema = z.object({
  id: z.uuid(),
  externalId: externalId.nullable(),
  name: name.nullable(),
  metadata,
  createdAt: z.iso.datetime(),
});

export const createCustomerSchema = z.object({ externalId: externalId.optional(), name: name.optional(), metadata: metadata.optional() });

/** PATCH replaces the fields it names; `null` clears externalId or name, and metadata is replaced as a whole. */
export const updateCustomerSchema = z
  .object({ externalId: externalId.nullable(), name: name.nullable(), metadata })
  .partial()
  .refine((fields) => Object.values(fields).some((value) => value !== undefined), { message: "At least one field is required." });

export type CustomerView = z.infer<typeof customerSchema>;
export type CreateCustomerInput = z.infer<typeof createCustomerSchema>;
export type UpdateCustomerInput = z.infer<typeof updateCustomerSchema>;

export class CustomerDto extends createZodDto(customerSchema) {}
export class CustomerPageDto extends createZodDto(pageOf(customerSchema)) {}
export class CreateCustomerDto extends createZodDto(createCustomerSchema) {}
export class UpdateCustomerDto extends createZodDto(updateCustomerSchema) {}
export class CustomerIdParams extends createZodDto(z.object({ id: z.uuid() })) {}
