import { Body, Controller, Get, Inject, Param, Post, Query } from "@nestjs/common";
import { ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiTags } from "@nestjs/swagger";
import { Tenant } from "../auth/decorators.js";
import type { TenantContext } from "../auth/tenant-context.js";
import {
  ApiCommonErrors,
  ApiConflictProblem,
  ApiIdempotencyKey,
  ApiNotFoundProblem,
  ApiProblemResponse,
  IDEMPOTENT_REPLAYED_HEADER,
  responseHeaders,
} from "../common/api-docs.js";
import type { Page } from "../common/pagination.js";
import {
  CreateDestinationDto,
  DestinationDto,
  DestinationIdParams,
  DestinationPageDto,
  ListDestinationsQueryDto,
  type DestinationView,
} from "./destination.dto.js";
import { DestinationsService } from "./destinations.service.js";

@ApiTags("destinations")
@ApiCommonErrors()
@Controller("destinations")
export class DestinationsController {
  constructor(@Inject(DestinationsService) private readonly destinations: DestinationsService) {}

  @Post()
  @ApiOperation({
    operationId: "createDestination",
    summary: "Allocate a destination for a customer",
    description:
      "Takes the next mux id of the vault and derives the `W...` address from the vault and that id. Ids start at 1, only grow, and are never reused. Accepts an optional Idempotency-Key: repeating the request with the same key and body answers with the same destination instead of allocating another. The vault must be verified.",
  })
  @ApiIdempotencyKey()
  @ApiCreatedResponse({ description: "The destination was allocated.", type: DestinationDto, headers: responseHeaders(IDEMPOTENT_REPLAYED_HEADER) })
  @ApiNotFoundProblem("The customer or the vault is not the caller's (`not_found`).")
  @ApiConflictProblem("The vault has no mux ids left, or the same Idempotency-Key is still being processed (`conflict`).")
  @ApiProblemResponse(422, {
    description: "The vault is not verified (`vault_not_verified`), or the Idempotency-Key was used with another request (`idempotency_key_reuse`).",
  })
  create(@Tenant() ctx: TenantContext, @Body() body: CreateDestinationDto): Promise<DestinationView> {
    return this.destinations.create(ctx, body);
  }

  @Get()
  @ApiOperation({
    operationId: "listDestinations",
    summary: "List destinations, oldest first",
    description:
      "Lists the caller's destinations by id (creation order), optionally of one customer or one vault, with cursor pagination. The cursor is opaque; a malformed cursor answers 400 bad_request.",
  })
  @ApiOkResponse({ description: "One page of destinations.", type: DestinationPageDto, headers: responseHeaders() })
  list(@Tenant() ctx: TenantContext, @Query() query: ListDestinationsQueryDto): Promise<Page<DestinationView>> {
    return this.destinations.list(ctx, query);
  }

  @Get(":id")
  @ApiOperation({
    operationId: "getDestination",
    summary: "Read a destination",
    description: "Reads a destination of the caller's tenant. An unknown id or another tenant's id answers 404 not_found.",
  })
  @ApiOkResponse({ description: "The destination.", type: DestinationDto, headers: responseHeaders() })
  @ApiNotFoundProblem("Destination not found (`not_found`).")
  get(@Tenant() ctx: TenantContext, @Param() params: DestinationIdParams): Promise<DestinationView> {
    return this.destinations.get(ctx, params.id);
  }
}
