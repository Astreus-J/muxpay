import { Body, Controller, Delete, Get, Header, HttpCode, Inject, Param, Post } from "@nestjs/common";
import { ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiParam, ApiTags } from "@nestjs/swagger";
import { ClientIp, RequireScope, Tenant } from "../auth/decorators.js";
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
import { IdempotencyUnsupported } from "../idempotency/idempotency.decorators.js";
import type { TenantContext } from "../auth/tenant-context.js";
import { StrictRateLimit } from "../rate-limit/rate-limit.js";
import {
  CreateWebhookEndpointDto,
  CreatedWebhookEndpointDto,
  RotatedWebhookEndpointDto,
  WebhookEndpointDto,
  WebhookEndpointListDto,
  type CreatedWebhookEndpointView,
  type RotatedWebhookEndpointView,
  type WebhookEndpointView,
} from "./webhook-endpoint.dto.js";
import { WebhookEndpointsService } from "./webhook-endpoints.service.js";

const STRICT_RATE_LIMIT_NOTE = "Requires the `admin` scope and the strict rate limit (10 requests per minute per key; Redis failures answer 503).";

/** Endpoint management needs the admin scope on top of read or write, and gets the strict rate limit (api-security.md). */
@ApiTags("webhooks")
@ApiCommonErrors()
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
  @ApiOperation({
    operationId: "createWebhookEndpoint",
    summary: "Register a webhook endpoint",
    description: `${STRICT_RATE_LIMIT_NOTE} The response carries the signing secret once and is sent with Cache-Control: no-store. Sending Idempotency-Key is refused with 400 validation_failed because a stored response would keep the secret.`,
  })
  @ApiCreatedResponse({
    description: "The endpoint was created. The signing secret is shown only in this response.",
    type: CreatedWebhookEndpointDto,
    headers: responseHeaders({ "Cache-Control": { description: "Always `no-store`.", schema: { type: "string", enum: ["no-store"] } } }),
  })
  @ApiServiceUnavailableProblem("The strict rate limiter cannot reach Redis (`service_unavailable`).")
  create(@Tenant() ctx: TenantContext, @Body() body: CreateWebhookEndpointDto, @ClientIp() ip: string | null): Promise<CreatedWebhookEndpointView> {
    return this.endpoints.create(ctx, body, ip);
  }

  @Get()
  @ApiOperation({
    operationId: "listWebhookEndpoints",
    summary: "List webhook endpoints",
    description: `${STRICT_RATE_LIMIT_NOTE} Endpoints are returned oldest first without pagination.`,
  })
  @ApiOkResponse({ description: "The caller's webhook endpoints, oldest first.", type: WebhookEndpointListDto, headers: responseHeaders() })
  @ApiServiceUnavailableProblem("The strict rate limiter cannot reach Redis (`service_unavailable`).")
  async list(@Tenant() ctx: TenantContext): Promise<{ data: WebhookEndpointView[] }> {
    return { data: await this.endpoints.list(ctx) };
  }

  /**
   * Rotates the signing secret: the new one is returned once, the old one stays valid during the overlap window.
   * Like creation, the response carries a secret and must not be cached or stored as an idempotent response.
   */
  @Post(":id/rotate-secret")
  @IdempotencyUnsupported()
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  @ApiOperation({
    operationId: "rotateWebhookEndpointSecret",
    summary: "Rotate a webhook endpoint's signing secret",
    description: `${STRICT_RATE_LIMIT_NOTE} Issues a new signing secret, returned only in this response with Cache-Control: no-store, and keeps the replaced secret valid until previousSecretExpiresAt (WEBHOOK_SECRET_ROTATION_OVERLAP_SECONDS; null when the overlap is 0). During the overlap deliveries carry one v1 signature per secret. Another rotation replaces the previous secret. A disabled endpoint answers 409 conflict. Sending Idempotency-Key is refused with 400 validation_failed because a stored response would keep the secret.`,
  })
  @ApiParam({ name: "id", description: "Webhook endpoint id (UUID).", schema: { type: "string", format: "uuid" } })
  @ApiOkResponse({
    description: "The secret was rotated. The new signing secret is shown only in this response.",
    type: RotatedWebhookEndpointDto,
    headers: responseHeaders({ "Cache-Control": { description: "Always `no-store`.", schema: { type: "string", enum: ["no-store"] } } }),
  })
  @ApiNotFoundProblem("Webhook endpoint not found (`not_found`).")
  @ApiConflictProblem("The webhook endpoint is disabled (`conflict`).")
  @ApiServiceUnavailableProblem("The strict rate limiter cannot reach Redis (`service_unavailable`).")
  rotateSecret(@Tenant() ctx: TenantContext, @Param("id") id: string, @ClientIp() ip: string | null): Promise<RotatedWebhookEndpointView> {
    return this.endpoints.rotateSecret(ctx, id, ip);
  }

  /** Disables the endpoint: no further deliveries. The row stays for the delivery log. */
  @Delete(":id")
  @ApiOperation({
    operationId: "disableWebhookEndpoint",
    summary: "Disable a webhook endpoint",
    description: `${STRICT_RATE_LIMIT_NOTE} Disabling is idempotent: a disabled endpoint stays disabled and the row stays for the delivery log. An unknown or another tenant's id answers 404 not_found. Accepts an optional Idempotency-Key.`,
  })
  @ApiParam({ name: "id", description: "Webhook endpoint id (UUID).", schema: { type: "string", format: "uuid" } })
  @ApiIdempotencyKey()
  @ApiOkResponse({
    description: "The endpoint is disabled.",
    type: WebhookEndpointDto,
    headers: responseHeaders(IDEMPOTENT_REPLAYED_HEADER),
  })
  @ApiNotFoundProblem("Webhook endpoint not found (`not_found`).")
  @ApiConflictProblem("The same Idempotency-Key is still being processed (`conflict`); retry shortly.")
  @ApiUnprocessableProblem()
  @ApiServiceUnavailableProblem("The strict rate limiter cannot reach Redis (`service_unavailable`).")
  disable(@Tenant() ctx: TenantContext, @Param("id") id: string, @ClientIp() ip: string | null): Promise<WebhookEndpointView> {
    return this.endpoints.disable(ctx, id, ip);
  }
}
