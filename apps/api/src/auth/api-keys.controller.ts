import { Body, Controller, Delete, Get, Header, HttpCode, Inject, Param, Post } from "@nestjs/common";
import { ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiParam, ApiTags } from "@nestjs/swagger";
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
import { StrictRateLimit } from "../rate-limit/rate-limit.js";
import {
  ApiKeyDto,
  ApiKeyListDto,
  CreateApiKeyDto,
  CreatedApiKeyDto,
  CurrentApiKeyDto,
  type ApiKeyView,
  type CreatedApiKeyView,
  type CurrentApiKeyView,
} from "./api-keys.dto.js";
import { ApiKeysService } from "./api-keys.service.js";
import { ClientIp, RequireScope, Tenant } from "./decorators.js";
import type { TenantContext } from "./tenant-context.js";

const STRICT_RATE_LIMIT_NOTE = "Requires the `admin` scope and the strict rate limit (10 requests per minute per key; Redis failures answer 503).";

@ApiTags("api-keys")
@ApiCommonErrors()
@Controller("api-keys")
export class ApiKeysController {
  constructor(@Inject(ApiKeysService) private readonly keys: ApiKeysService) {}

  /** Answers from what the guard already resolved: no query, and never the secret, its prefix or its hash. */
  @Get("current")
  @ApiOperation({
    operationId: "getCurrentApiKey",
    summary: "Read the key that made the request",
    description:
      "Returns the id and the scopes of the API key in the `Authorization` header, so a client can tell what the key may do before using it. The read-only dashboard uses it to warn when a key that can write was pasted.",
  })
  @ApiOkResponse({ description: "The key's id and scopes.", type: CurrentApiKeyDto, headers: responseHeaders() })
  current(@Tenant() tenant: TenantContext): CurrentApiKeyView {
    return { id: tenant.keyId, scopes: [...tenant.scopes] };
  }

  @Get()
  @RequireScope("admin")
  @StrictRateLimit()
  @ApiOperation({
    operationId: "listApiKeys",
    summary: "List the tenant's API keys",
    description: `${STRICT_RATE_LIMIT_NOTE} Keys are returned oldest first without pagination, revoked and expired ones included. A key is described by its id, its public prefix, its scopes, its status and its dates; the secret and its hash are never returned.`,
  })
  @ApiOkResponse({ description: "The caller's API keys, oldest first.", type: ApiKeyListDto, headers: responseHeaders() })
  @ApiServiceUnavailableProblem("The strict rate limiter cannot reach Redis (`service_unavailable`).")
  async list(@Tenant() ctx: TenantContext): Promise<{ data: ApiKeyView[] }> {
    return { data: await this.keys.list(ctx) };
  }

  /** The response carries the key; it is never shown again, so no cache may keep it. */
  @Post()
  @RequireScope("admin")
  @StrictRateLimit()
  @IdempotencyUnsupported()
  @HttpCode(201)
  @Header("Cache-Control", "no-store")
  @ApiOperation({
    operationId: "createApiKey",
    summary: "Create an API key",
    description: `${STRICT_RATE_LIMIT_NOTE} Creates a key for the caller's tenant with the scopes asked for. The response carries the key once and is sent with Cache-Control: no-store; only a hash of it is kept, so it cannot be read again. Sending Idempotency-Key is refused with 400 validation_failed because a stored response would keep the key. The creation is written to the audit log with the key that made the request.`,
  })
  @ApiCreatedResponse({
    description: "The key was created. The key itself is shown only in this response.",
    type: CreatedApiKeyDto,
    headers: responseHeaders({ "Cache-Control": { description: "Always `no-store`.", schema: { type: "string", enum: ["no-store"] } } }),
  })
  @ApiServiceUnavailableProblem("The strict rate limiter cannot reach Redis (`service_unavailable`).")
  create(@Tenant() ctx: TenantContext, @Body() body: CreateApiKeyDto, @ClientIp() ip: string | null): Promise<CreatedApiKeyView> {
    return this.keys.create(ctx, body, ip);
  }

  @Delete(":id")
  @RequireScope("admin")
  @StrictRateLimit()
  @ApiOperation({
    operationId: "revokeApiKey",
    summary: "Revoke an API key",
    description: `${STRICT_RATE_LIMIT_NOTE} The key stops working at once. Revoking a revoked key is idempotent and writes nothing. The key that makes the request cannot revoke itself (409 conflict), so the session that manages keys is never cut off by its own call. An unknown or another tenant's id answers 404 not_found. Accepts an optional Idempotency-Key.`,
  })
  @ApiParam({ name: "id", description: "API key id (UUID).", schema: { type: "string", format: "uuid" } })
  @ApiIdempotencyKey()
  @ApiOkResponse({ description: "The key, now revoked.", type: ApiKeyDto, headers: responseHeaders(IDEMPOTENT_REPLAYED_HEADER) })
  @ApiNotFoundProblem("API key not found (`not_found`).")
  @ApiConflictProblem("The key is the one making the request, or the same Idempotency-Key is still being processed (`conflict`).")
  @ApiUnprocessableProblem()
  @ApiServiceUnavailableProblem("The strict rate limiter cannot reach Redis (`service_unavailable`).")
  revoke(@Tenant() ctx: TenantContext, @Param("id") id: string, @ClientIp() ip: string | null): Promise<ApiKeyView> {
    return this.keys.revoke(ctx, id, ip);
  }
}
