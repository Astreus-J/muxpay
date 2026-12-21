import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, Res } from "@nestjs/common";
import { ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiTags } from "@nestjs/swagger";
import type { ServerResponse } from "node:http";
import { RequireScope, Tenant } from "../auth/decorators.js";
import type { TenantContext } from "../auth/tenant-context.js";
import {
  ApiCommonErrors,
  ApiConflictProblem,
  ApiIdempotencyKey,
  ApiNotFoundProblem,
  ApiProblemResponse,
  ApiServiceUnavailableProblem,
  IDEMPOTENT_REPLAYED_HEADER,
  responseHeaders,
} from "../common/api-docs.js";
import { PageQueryDto, type Page } from "../common/pagination.js";
import { StrictRateLimit } from "../rate-limit/rate-limit.js";
import { EnableAssetDto, RegisterVaultDto, VaultAssetDto, VaultDto, VaultIdParams, VaultPageDto, type VaultAssetView, type VaultView } from "./registry.dto.js";
import { VaultsService } from "./vaults.service.js";

@ApiTags("vaults")
@ApiCommonErrors()
@Controller("vaults")
export class VaultsController {
  constructor(@Inject(VaultsService) private readonly vaults: VaultsService) {}

  /** 201 when the vault is new, 200 when this tenant had registered it already, 409 when another tenant has it. */
  @Post()
  @RequireScope("admin")
  @StrictRateLimit()
  @HttpCode(201)
  @ApiOperation({
    operationId: "registerVault",
    summary: "Register a vault",
    description:
      "Requires the `admin` scope and the strict rate limit. Reads the contract from the chain: it must run Wasm code whose hash is on the allow-list (`MUXPAY_VAULT_WASM_HASHES`), or any Wasm contract when the deployment sets `ALLOW_UNVERIFIED_VAULTS` for development. The vault is registered as `verified`, with the hash and the ledger the node was at. `network` must be the network this deployment follows. Registering a vault the caller already holds answers 200 with it; one that another tenant holds answers 409 without saying whose. Accepts an optional Idempotency-Key.",
  })
  @ApiIdempotencyKey()
  @ApiCreatedResponse({
    description: "The vault was registered (200 instead of 201 when the caller already held it).",
    type: VaultDto,
    headers: responseHeaders(IDEMPOTENT_REPLAYED_HEADER),
  })
  @ApiConflictProblem("Another tenant has registered this vault, or the same Idempotency-Key is still being processed (`conflict`).")
  @ApiProblemResponse(422, {
    description:
      "The address has no contract, it is not Wasm code, its hash is not on the allow-list or it cannot be read (`vault_not_verified`), or the Idempotency-Key was used with another request (`idempotency_key_reuse`).",
  })
  @ApiServiceUnavailableProblem(
    "The Stellar node could not be reached to read the contract, or the strict rate limiter cannot reach Redis (`service_unavailable`). Retry.",
  )
  async register(@Tenant() ctx: TenantContext, @Body() body: RegisterVaultDto, @Res({ passthrough: true }) res: ServerResponse): Promise<VaultView> {
    const { item, created } = await this.vaults.register(ctx, body);
    if (!created) res.statusCode = 200;
    return item;
  }

  @Get()
  @ApiOperation({
    operationId: "listVaults",
    summary: "List the vaults of the tenant, oldest first",
    description:
      "Lists the caller's vaults with the assets each holds, with cursor pagination. The cursor is opaque; a malformed cursor answers 400 bad_request.",
  })
  @ApiOkResponse({ description: "One page of vaults.", type: VaultPageDto, headers: responseHeaders() })
  list(@Tenant() ctx: TenantContext, @Query() query: PageQueryDto): Promise<Page<VaultView>> {
    return this.vaults.list(ctx, query);
  }

  @Get(":id")
  @ApiOperation({
    operationId: "getVault",
    summary: "Read a vault",
    description: "Reads a vault of the caller's tenant with the assets it holds. An unknown id or another tenant's id answers 404 not_found.",
  })
  @ApiOkResponse({ description: "The vault.", type: VaultDto, headers: responseHeaders() })
  @ApiNotFoundProblem("Vault not found (`not_found`).")
  get(@Tenant() ctx: TenantContext, @Param() params: VaultIdParams): Promise<VaultView> {
    return this.vaults.get(ctx, params.id);
  }

  /** 201 when the vault did not hold the asset, 200 when it already did. */
  @Post(":id/assets")
  @RequireScope("admin")
  @HttpCode(201)
  @ApiOperation({
    operationId: "enableVaultAsset",
    summary: "Let a vault hold an asset",
    description:
      "Requires the `admin` scope. Without this the indexer ignores the asset's transfers into the vault. The asset must be registered and on the vault's network. Enabling an asset the vault already holds, also one that was switched off, leaves it enabled and answers 200. Accepts an optional Idempotency-Key.",
  })
  @ApiIdempotencyKey()
  @ApiCreatedResponse({
    description: "The vault holds the asset (200 instead of 201 when it already did).",
    type: VaultAssetDto,
    headers: responseHeaders(IDEMPOTENT_REPLAYED_HEADER),
  })
  @ApiNotFoundProblem("The vault is not the caller's, or the asset is not registered (`not_found`).")
  @ApiConflictProblem("The vault is disabled, or the same Idempotency-Key is still being processed (`conflict`).")
  @ApiProblemResponse(422, {
    description:
      "The asset is on another network than the vault (`asset_not_supported`), or the Idempotency-Key was used with another request (`idempotency_key_reuse`).",
  })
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
