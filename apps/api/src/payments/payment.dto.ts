import { balancesSchema, listPaymentsQuerySchema, paymentSchema, vaultBalancesSchema } from "@muxpay/shared";
import type { Balances, ListPaymentsQuery, Payment, VaultBalances } from "@muxpay/shared";
import { createZodDto } from "nestjs-zod";
import { z } from "zod";
import { pageOf } from "../common/pagination.js";

export { balancesSchema, listPaymentsQuerySchema, paymentSchema, vaultBalancesSchema };
export type { ListPaymentsQuery };

export type VaultBalancesView = VaultBalances;
export type PaymentView = Payment;
export type BalancesView = Balances;

export class PaymentDto extends createZodDto(paymentSchema) {}
export class PaymentPageDto extends createZodDto(pageOf(paymentSchema)) {}
export class ListPaymentsQueryDto extends createZodDto(listPaymentsQuerySchema) {}
export class PaymentIdParams extends createZodDto(z.object({ id: z.uuid() })) {}
export class BalancesDto extends createZodDto(balancesSchema) {}
export class BalancesParams extends createZodDto(z.object({ id: z.uuid() })) {}
export class VaultBalancesDto extends createZodDto(vaultBalancesSchema) {}
export class VaultBalancesParams extends createZodDto(z.object({ id: z.uuid() })) {}
