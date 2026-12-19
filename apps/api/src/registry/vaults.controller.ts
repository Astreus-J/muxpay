import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, Res } from "@nestjs/common";
import { ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiTags } from "@nestjs/swagger";
import type { ServerResponse } from "node:http";
import { RequireScope, Tenant } from "../auth/decorators.js";
import type { TenantContext } from "../auth/tenant-context.js";
import { PageQueryDto, type Page } from "../common/pagination.js";
import { StrictRateLimit } from "../rate-limit/rate-limit.js";
import { EnableAssetDto, RegisterVaultDto, VaultAssetDto, VaultDto, VaultIdParams, VaultPageDto, type VaultAssetView, type VaultView } from "./registry.dto.js";
import { VaultsService } from "./vaults.service.js";

@ApiTags("vaults")
@Controller("vaults")
export class VaultsController {
  constructor(@Inject(VaultsService) private readonly vaults: VaultsService) {}

  /** 201 when the vault is new, 200 when this tenant had registered it already, 409 when another tenant has it. */
  @Post()
  @RequireScope("admin")
  @StrictRateLimit()
  @HttpCode(201)
  @ApiOperation({ summary: "Register a vault", description: "The contract is read from the chain: it must run Wasm code whose hash is on the allow-list." })
  @ApiCreatedResponse({ type: VaultDto })
  async register(@Tenant() ctx: TenantContext, @Body() body: RegisterVaultDto, @Res({ passthrough: true }) res: ServerResponse): Promise<VaultView> {
    const { item, created } = await this.vaults.register(ctx, body);
    if (!created) res.statusCode = 200;
    return item;
  }

  @Get()
  @ApiOperation({ summary: "List the vaults of the tenant, oldest first" })
  @ApiOkResponse({ type: VaultPageDto })
  list(@Tenant() ctx: TenantContext, @Query() query: PageQueryDto): Promise<Page<VaultView>> {
    return this.vaults.list(ctx, query);
  }

  @Get(":id")
  @ApiOperation({ summary: "Read a vault" })
  @ApiOkResponse({ type: VaultDto })
  get(@Tenant() ctx: TenantContext, @Param() params: VaultIdParams): Promise<VaultView> {
    return this.vaults.get(ctx, params.id);
  }

  /** 201 when the vault did not hold the asset, 200 when it already did. */
  @Post(":id/assets")
  @RequireScope("admin")
  @HttpCode(201)
  @ApiOperation({ summary: "Let a vault hold an asset" })
  @ApiCreatedResponse({ type: VaultAssetDto })
  async enableAsset(
    @Tenant() ctx: TenantContext,
    @Param() params: VaultIdParams,
    @Body() body: EnableAssetDto,
    @Res({ passthrough: true }) res: ServerResponse,
  ): Promise<VaultAssetView> {
    const { item, created } = await this.vaults.enableAsset(ctx, params.id, body.assetId);
    if (!created) res.statusCode = 200;
    return item;
  }
}
