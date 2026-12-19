import { Body, Controller, Get, HttpCode, Inject, Post, Query, Res } from "@nestjs/common";
import { ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiTags } from "@nestjs/swagger";
import type { ServerResponse } from "node:http";
import { RequireScope } from "../auth/decorators.js";
import {
  ApiCommonErrors,
  ApiIdempotencyKey,
  ApiProblemResponse,
  ApiServiceUnavailableProblem,
  IDEMPOTENT_REPLAYED_HEADER,
  responseHeaders,
} from "../common/api-docs.js";
import { PageQueryDto, type Page } from "../common/pagination.js";
import { StrictRateLimit } from "../rate-limit/rate-limit.js";
import { AssetsService } from "./assets.service.js";
import { AssetDto, AssetPageDto, RegisterAssetDto, type AssetView } from "./registry.dto.js";

@ApiTags("assets")
@ApiCommonErrors()
@Controller("assets")
export class AssetsController {
  constructor(@Inject(AssetsService) private readonly assets: AssetsService) {}

  /** 201 when the asset is new, 200 when it was already registered. It reads the chain, hence the admin scope and the strict rate limit. */
  @Post()
  @RequireScope("admin")
  @StrictRateLimit()
  @HttpCode(201)
  @ApiOperation({
    operationId: "registerAsset",
    summary: "Register a Stellar Asset Contract",
    description:
      "Requires the `admin` scope and the strict rate limit. Reads the contract from the chain: the asset code, issuer and decimals come from the contract itself, never from the request, and anything that is not a Stellar Asset Contract is refused. `network` must be the network this deployment follows. Assets belong to no tenant, so registering one that is known answers 200 with it and writes nothing. Accepts an optional Idempotency-Key.",
  })
  @ApiIdempotencyKey()
  @ApiCreatedResponse({
    description: "The asset was registered (200 instead of 201 when it already was).",
    type: AssetDto,
    headers: responseHeaders(IDEMPOTENT_REPLAYED_HEADER),
  })
  @ApiProblemResponse(422, {
    description:
      "The address has no contract, is not a Stellar Asset Contract or cannot be read (`asset_not_supported`), or the Idempotency-Key was used with another request (`idempotency_key_reuse`).",
  })
  @ApiServiceUnavailableProblem(
    "The Stellar node could not be reached to read the contract, or the strict rate limiter cannot reach Redis (`service_unavailable`). Retry.",
  )
  async register(@Body() body: RegisterAssetDto, @Res({ passthrough: true }) res: ServerResponse): Promise<AssetView> {
    const { item, created } = await this.assets.register(body);
    if (!created) res.statusCode = 200;
    return item;
  }

  @Get()
  @ApiOperation({
    operationId: "listAssets",
    summary: "List the registered assets, oldest first",
    description:
      "Lists the assets registered on this deployment's network, the same for every tenant, with cursor pagination. The cursor is opaque; a malformed cursor answers 400 bad_request.",
  })
  @ApiOkResponse({ description: "One page of assets.", type: AssetPageDto, headers: responseHeaders() })
  list(@Query() query: PageQueryDto): Promise<Page<AssetView>> {
    return this.assets.list(query);
  }
}
