import { Body, Controller, Get, HttpCode, Inject, Post, Query, Res } from "@nestjs/common";
import { ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiTags } from "@nestjs/swagger";
import type { ServerResponse } from "node:http";
import { RequireScope } from "../auth/decorators.js";
import { PageQueryDto, type Page } from "../common/pagination.js";
import { StrictRateLimit } from "../rate-limit/rate-limit.js";
import { AssetsService } from "./assets.service.js";
import { AssetDto, AssetPageDto, RegisterAssetDto, type AssetView } from "./registry.dto.js";

@ApiTags("assets")
@Controller("assets")
export class AssetsController {
  constructor(@Inject(AssetsService) private readonly assets: AssetsService) {}

  /** 201 when the asset is new, 200 when it was already registered. It reads the chain, hence the admin scope and the strict rate limit. */
  @Post()
  @RequireScope("admin")
  @StrictRateLimit()
  @HttpCode(201)
  @ApiOperation({
    summary: "Register a Stellar Asset Contract",
    description: "The code, issuer and decimals are read from the chain. Anything that is not a SAC is refused.",
  })
  @ApiCreatedResponse({ type: AssetDto })
  async register(@Body() body: RegisterAssetDto, @Res({ passthrough: true }) res: ServerResponse): Promise<AssetView> {
    const { item, created } = await this.assets.register(body);
    if (!created) res.statusCode = 200;
    return item;
  }

  @Get()
  @ApiOperation({ summary: "List the registered assets of this network, oldest first" })
  @ApiOkResponse({ type: AssetPageDto })
  list(@Query() query: PageQueryDto): Promise<Page<AssetView>> {
    return this.assets.list(query);
  }
}
