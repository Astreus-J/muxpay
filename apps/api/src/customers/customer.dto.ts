import { createCustomerSchema, customerSchema, updateCustomerSchema } from "@muxpay/shared";
import type { CreateCustomerInput, Customer, UpdateCustomerInput } from "@muxpay/shared";
import { createZodDto } from "nestjs-zod";
import { z } from "zod";
import { pageOf } from "../common/pagination.js";

export { createCustomerSchema, customerSchema, updateCustomerSchema };
export type CustomerView = Customer;
export type { CreateCustomerInput, UpdateCustomerInput };

export class CustomerDto extends createZodDto(customerSchema) {}
export class CustomerPageDto extends createZodDto(pageOf(customerSchema)) {}
export class CreateCustomerDto extends createZodDto(createCustomerSchema) {}
export class UpdateCustomerDto extends createZodDto(updateCustomerSchema) {}
export class CustomerIdParams extends createZodDto(z.object({ id: z.uuid() })) {}
