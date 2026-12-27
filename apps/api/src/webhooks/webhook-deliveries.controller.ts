import { Controller, Get, HttpCode, Inject, Param, Post, Query } from "@nestjs/common";
import { ApiAcceptedResponse, ApiOkResponse, ApiOperation, ApiParam, ApiTags } from "@nestjs/swagger";
import { ClientIp, Tenant } from "../auth/decorators.js";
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
import { StrictRateLimit } from "../rate-limit/rate-limit.js";
import type { Page } from "../common/pagination.js";
import { ListWebhookDeliveriesQueryDto, WebhookDeliveryDto, WebhookDeliveryPageDto, type WebhookDeliveryView } from "./webhook-delivery.dto.js";
import { WebhookDeliveriesService } from "./webhook-deliveries.service.js";

const STRICT_RATE_LIMIT_NOTE = "Takes the strict rate limit (10 requests per minute per key; Redis failures answer 503).";

@ApiTags("webhooks")
@ApiCommonErrors()
@Controller("webhook-deliveries")
export class WebhookDeliveriesController {
  constructor(@Inject(WebhookDeliveriesService) private readonly deliveries: WebhookDeliveriesService) {}

  @Get()
  @ApiOperation({
    operationId: "listWebhookDeliveries",
    summary: "List webhook deliveries, oldest first, with their attempts",
    description:
      "Reads the caller's tenant's delivery log. Filters `endpointId` and `status` combine with AND and keep working across pages. Each delivery carries its attempts in order, with the HTTP status, duration and short error; response bodies are never stored or returned. Deliveries are ordered by id, oldest first.",
  })
  @ApiOkResponse({ description: "One page of webhook deliveries with their attempts.", type: WebhookDeliveryPageDto, headers: responseHeaders() })
  list(@Tenant() context: TenantContext, @Query() query: ListWebhookDeliveriesQueryDto): Promise<Page<WebhookDeliveryView>> {
    return this.deliveries.list(context, query);
  }

  /** Requeues a failed or delivered delivery; the worker sends the same event id and stored envelope again. */
  @Post(":id/redeliver")
  @StrictRateLimit()
  @HttpCode(202)
  @ApiOperation({
    operationId: "redeliverWebhookDelivery",
    summary: "Queue a manual redelivery of a webhook event",
    description: `${STRICT_RATE_LIMIT_NOTE} Queues a new delivery attempt for a failed or delivered delivery, keeping the same event id and stored payload. The delivery becomes pending with the next attempt due immediately; its attempt log stays and the next attempt number continues from it. A pending delivery or an endpoint that is disabled answers 409 conflict. An unknown or another tenant's id answers 404 not_found. Accepts an optional Idempotency-Key.`,
  })
  @ApiParam({ name: "id", description: "Webhook delivery id (UUID).", schema: { type: "string", format: "uuid" } })
  @ApiIdempotencyKey()
  @ApiAcceptedResponse({
    description: "The delivery is queued for another attempt under the same event id.",
    type: WebhookDeliveryDto,
    headers: responseHeaders(IDEMPOTENT_REPLAYED_HEADER),
  })
  @ApiNotFoundProblem("Webhook delivery not found (`not_found`).")
  @ApiConflictProblem("The delivery is already pending, its endpoint is disabled, or the same Idempotency-Key is still being processed (`conflict`).")
  @ApiUnprocessableProblem()
  @ApiServiceUnavailableProblem("The strict rate limiter cannot reach Redis (`service_unavailable`).")
  redeliver(@Tenant() context: TenantContext, @Param("id") id: string, @ClientIp() ip: string | null): Promise<WebhookDeliveryView> {
    return this.deliveries.redeliver(context, id, ip);
  }
}
