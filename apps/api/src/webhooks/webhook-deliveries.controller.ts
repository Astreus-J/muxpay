import { Controller, Get, Inject, Query } from "@nestjs/common";
import { ApiOkResponse, ApiOperation, ApiTags } from "@nestjs/swagger";
import { Tenant } from "../auth/decorators.js";
import type { TenantContext } from "../auth/tenant-context.js";
import { ApiCommonErrors, responseHeaders } from "../common/api-docs.js";
import type { Page } from "../common/pagination.js";
import { ListWebhookDeliveriesQueryDto, WebhookDeliveryPageDto, type WebhookDeliveryView } from "./webhook-delivery.dto.js";
import { WebhookDeliveriesService } from "./webhook-deliveries.service.js";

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
}
