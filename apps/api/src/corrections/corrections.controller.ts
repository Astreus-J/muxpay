import { Body, Controller, HttpCode, Inject, Param, Post } from "@nestjs/common";
import { ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiTags } from "@nestjs/swagger";
import { ClientIp, RequireScope, Tenant } from "../auth/decorators.js";
import type { TenantContext } from "../auth/tenant-context.js";
import {
  ApiCommonErrors,
  ApiConflictProblem,
  ApiIdempotencyKey,
  ApiNotFoundProblem,
  ApiServiceUnavailableProblem,
  ApiUnprocessableProblem,
  IDEMPOTENT_REPLAYED_HEADER,
  responseHeaders,
} from "../common/api-docs.js";
import { PaymentDto, type PaymentView } from "../payments/payment.dto.js";
import { StrictRateLimit } from "../rate-limit/rate-limit.js";
import { AdjustmentDto, AssignPaymentDto, CreateAdjustmentDto, ReversalParams, ReversePaymentDto, type AdjustmentView } from "./correction.dto.js";
import { CorrectionsService } from "./corrections.service.js";

const NOTE =
  "Requires the `admin` scope and the strict rate limit (10 requests per minute per key; Redis failures answer 503). The action is written to the audit log with its reason.";

/** Manual corrections move money in the books, so they need the admin scope and get the strict rate limit (api-security.md). */
@ApiTags("corrections")
@ApiCommonErrors()
@RequireScope("admin")
@StrictRateLimit()
@Controller()
export class CorrectionsController {
  constructor(@Inject(CorrectionsService) private readonly corrections: CorrectionsService) {}

  @Post("payments/:id/reversal")
  @HttpCode(200)
  @ApiOperation({
    operationId: "reversePayment",
    summary: "Reverse a payment",
    description: `${NOTE} The payment becomes \`reversed\` and stays so. A reversal journal cancels the payment journal, which is kept, so the vault holdings and the customer (or the unattributed pool) change by the payment amount. A \`payment.reversed\` webhook is queued. Accepts an optional Idempotency-Key.`,
  })
  @ApiIdempotencyKey()
  @ApiOkResponse({ description: "The payment, now reversed.", type: PaymentDto, headers: responseHeaders(IDEMPOTENT_REPLAYED_HEADER) })
  @ApiNotFoundProblem("Payment not found (`not_found`).")
  @ApiConflictProblem(
    "The payment is already reversed, the account that holds it no longer has the amount, or the same Idempotency-Key is still being processed (`conflict`).",
  )
  @ApiUnprocessableProblem()
  @ApiServiceUnavailableProblem("The strict rate limiter cannot reach Redis (`service_unavailable`).")
  reverse(@Tenant() ctx: TenantContext, @Param() params: ReversalParams, @Body() body: ReversePaymentDto, @ClientIp() ip: string | null): Promise<PaymentView> {
    return this.corrections.reverse(ctx, params.id, body, ip);
  }

  @Post("payments/:id/assignment")
  @HttpCode(200)
  @ApiOperation({
    operationId: "assignPayment",
    summary: "Assign an unattributed payment to a customer",
    description: `${NOTE} Only an \`unattributed\` payment can be assigned. It becomes \`confirmed\` with the customer, an adjustment journal moves the amount from the vault's unattributed pool to the customer, and a \`payment.confirmed\` webhook is queued. The payment gets no destination. Accepts an optional Idempotency-Key.`,
  })
  @ApiIdempotencyKey()
  @ApiOkResponse({ description: "The payment, now confirmed.", type: PaymentDto, headers: responseHeaders(IDEMPOTENT_REPLAYED_HEADER) })
  @ApiNotFoundProblem("The payment or the customer is not the caller's (`not_found`).")
  @ApiConflictProblem(
    "The payment is not unattributed, the pool no longer holds the amount, or the same Idempotency-Key is still being processed (`conflict`).",
  )
  @ApiUnprocessableProblem()
  @ApiServiceUnavailableProblem("The strict rate limiter cannot reach Redis (`service_unavailable`).")
  assign(@Tenant() ctx: TenantContext, @Param() params: ReversalParams, @Body() body: AssignPaymentDto, @ClientIp() ip: string | null): Promise<PaymentView> {
    return this.corrections.assign(ctx, params.id, body, ip);
  }

  @Post("adjustments")
  @ApiOperation({
    operationId: "createAdjustment",
    summary: "Move money between a vault's unattributed pool and a customer",
    description: `${NOTE} An adjustment journal moves the amount; the vault holdings do not change. \`credit_customer\` takes from the vault's unattributed money and fails with 409 when that is less than the amount; \`debit_customer\` gives from the customer back to it. Accepts an optional Idempotency-Key.`,
  })
  @ApiIdempotencyKey()
  @ApiCreatedResponse({ description: "The adjustment was booked.", type: AdjustmentDto, headers: responseHeaders(IDEMPOTENT_REPLAYED_HEADER) })
  @ApiNotFoundProblem("The vault, the customer or the asset is not the caller's (`not_found`).")
  @ApiConflictProblem("The giving account holds less than the amount, or the same Idempotency-Key is still being processed (`conflict`).")
  @ApiUnprocessableProblem()
  @ApiServiceUnavailableProblem("The strict rate limiter cannot reach Redis (`service_unavailable`).")
  adjust(@Tenant() ctx: TenantContext, @Body() body: CreateAdjustmentDto, @ClientIp() ip: string | null): Promise<AdjustmentView> {
    return this.corrections.adjust(ctx, body, ip);
  }
}
