import { Body, Controller, Delete, Get, Header, HttpCode, Inject, Param, Post } from "@nestjs/common";
import { RequireScope, Tenant } from "../auth/decorators.js";
import { IdempotencyUnsupported } from "../idempotency/idempotency.decorators.js";
import type { TenantContext } from "../auth/tenant-context.js";
import { StrictRateLimit } from "../rate-limit/rate-limit.js";
import { CreateWebhookEndpointDto, type CreatedWebhookEndpointView, type WebhookEndpointView } from "./webhook-endpoint.dto.js";
import { WebhookEndpointsService } from "./webhook-endpoints.service.js";

/** Endpoint management needs the admin scope on top of read or write, and gets the strict rate limit (api-security.md). */
@RequireScope("admin")
@StrictRateLimit()
@Controller("webhook-endpoints")
export class WebhookEndpointsController {
  constructor(@Inject(WebhookEndpointsService) private readonly endpoints: WebhookEndpointsService) {}

  /** The response carries the signing secret; it is never shown again, so no cache may keep it. */
  @Post()
  @IdempotencyUnsupported()
  @HttpCode(201)
  @Header("Cache-Control", "no-store")
  create(@Tenant() ctx: TenantContext, @Body() body: CreateWebhookEndpointDto): Promise<CreatedWebhookEndpointView> {
    return this.endpoints.create(ctx, body);
  }

  @Get()
  async list(@Tenant() ctx: TenantContext): Promise<{ data: WebhookEndpointView[] }> {
    return { data: await this.endpoints.list(ctx) };
  }

  /** Disables the endpoint: no further deliveries. The row stays for the delivery log. */
  @Delete(":id")
  disable(@Tenant() ctx: TenantContext, @Param("id") id: string): Promise<WebhookEndpointView> {
    return this.endpoints.disable(ctx, id);
  }
}
