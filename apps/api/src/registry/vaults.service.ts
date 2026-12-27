import { Inject, Injectable } from "@nestjs/common";
import { verifyVaultCode, type ContractInstance, type VaultCodeRefusal } from "@muxpay/stellar";
import type { Logger } from "pino";
import type { TenantContext } from "../auth/tenant-context.js";
import type { AppConfig } from "../common/config.js";
import { AppException, ErrorCode } from "../common/errors.js";
import { pageArgs, toPage, type Page, type PageQuery } from "../common/pagination.js";
import { APP_CONFIG, LOGGER } from "../common/tokens.js";
import { PrismaService } from "../database/prisma.service.js";
import { TenantDbService } from "../database/tenant-db.js";
import { Prisma, type Vault, type VaultAsset } from "../generated/prisma/client.js";
import { readForRegistration } from "./chain-errors.js";
import { assertConfiguredNetwork, type Registered } from "./assets.service.js";
import type { RegisterVaultInput, VaultAssetView, VaultView } from "./registry.dto.js";
import { READ_CONTRACT, type ReadContract } from "./registry.tokens.js";

type VaultRow = Vault & { assets: VaultAsset[] };

const present = (row: VaultRow): VaultView => ({
  id: row.id,
  network: row.network,
  contractId: row.contractId,
  wasmHash: row.wasmHash,
  status: row.status,
  registeredFromLedger: row.registeredFromLedger === null ? null : row.registeredFromLedger.toString(),
  createdAt: row.createdAt.toISOString(),
  assets: row.assets.map((held) => ({ assetId: held.assetId, enabled: held.enabled })).sort((a, b) => a.assetId.localeCompare(b.assetId)),
});

const REFUSAL: Record<VaultCodeRefusal["reason"], string> = {
  not_found: "No contract was found at that address on the network.",
  not_wasm: "The contract is not a Wasm contract, so it cannot be a MuxPay vault.",
  unknown_code: "The contract's code is not one MuxPay trusts as a vault (its Wasm hash is not on the allow-list).",
};

const INCLUDE_ASSETS = { assets: true } as const;
const vaultNotFound = (): AppException => new AppException(404, ErrorCode.NotFound, "Vault not found.");
const isUniqueViolation = (err: unknown): boolean => err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";

@Injectable()
export class VaultsService {
  constructor(
    @Inject(TenantDbService) private readonly db: TenantDbService,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(READ_CONTRACT) private readonly readContract: ReadContract,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  /**
   * Registers a vault after reading it from the chain: it has to be a Wasm contract whose code hash is on the allow-list
   * (`MUXPAY_VAULT_WASM_HASHES`), or any Wasm contract when `ALLOW_UNVERIFIED_VAULTS` is set for development. A contract
   * another tenant registered is a conflict, and the answer does not say whose it is. Registering your own again answers with it.
   */
  async register(ctx: TenantContext, input: RegisterVaultInput): Promise<Registered<VaultView>> {
    assertConfiguredNetwork(this.config, input.network);
    const vaults = this.db.forTenant(ctx).vault;
    const own = await vaults.findFirst({ where: { network: input.network, contractId: input.contractId }, include: INCLUDE_ASSETS });
    if (own !== null) return { item: present(own), created: false };

    const { instance, latestLedger } = await readForRegistration(this.readContract, input.contractId, ErrorCode.VaultNotVerified);
    const wasmHash = this.verifyCode(instance, input.contractId);

    try {
      const row = await vaults.create({
        data: {
          tenantId: ctx.tenantId,
          network: input.network,
          contractId: input.contractId,
          wasmHash,
          status: "verified",
          registeredFromLedger: BigInt(latestLedger),
        },
        include: INCLUDE_ASSETS,
      });
      return { item: present(row), created: true };
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      // The same tenant registered it in the meantime: that is the registration asked for. Otherwise it belongs to someone else.
      const winner = await vaults.findFirst({ where: { network: input.network, contractId: input.contractId }, include: INCLUDE_ASSETS });
      if (winner !== null) return { item: present(winner), created: false };
      throw new AppException(409, ErrorCode.Conflict, "That vault is already registered.");
    }
  }

  async list(ctx: TenantContext, query: PageQuery): Promise<Page<VaultView>> {
    const rows = await this.db.forTenant(ctx).vault.findMany({ ...pageArgs(query), include: INCLUDE_ASSETS });
    return toPage(rows, query.limit, present);
  }

  async get(ctx: TenantContext, id: string): Promise<VaultView> {
    const row = await this.db.forTenant(ctx).vault.findUnique({ where: { id }, include: INCLUDE_ASSETS });
    if (row === null) throw vaultNotFound();
    return present(row);
  }

  /**
   * Lets the vault hold an asset: its transfers count from now on (the indexer ignores an asset the vault does not hold).
   * Enabling one that is held, even one that was switched off, leaves it enabled and writes nothing new.
   */
  async enableAsset(ctx: TenantContext, vaultId: string, assetId: string): Promise<Registered<VaultAssetView>> {
    const vaults = this.db.forTenant(ctx).vault;
    const vault = await vaults.findUnique({ where: { id: vaultId }, include: INCLUDE_ASSETS });
    if (vault === null) throw vaultNotFound();
    if (vault.status === "disabled") throw new AppException(409, ErrorCode.Conflict, "The vault is disabled.");

    // Assets are not tenant data: they are the chain's, and any registered one can be held by any vault of its network.
    const asset = await this.prisma.asset.findUnique({ where: { id: assetId }, select: { id: true, network: true } });
    if (asset === null) throw new AppException(404, ErrorCode.NotFound, "Asset not found.");
    if (asset.network !== vault.network) throw new AppException(422, ErrorCode.AssetNotSupported, "The asset is on another network than the vault.");

    const held = vault.assets.find((item) => item.assetId === assetId);
    if (held?.enabled === true) return { item: { vaultId, assetId, enabled: true }, created: false };
    // One INSERT ... ON CONFLICT, so requests that race do not fail on the primary key. The table has no tenant column,
    // and the vault was just read through the tenant's own client, so this writes to a vault that is the caller's.
    await this.prisma.vaultAsset.upsert({
      where: { vaultId_assetId: { vaultId, assetId } },
      create: { vaultId, assetId, enabled: true },
      update: { enabled: true },
    });
    return { item: { vaultId, assetId, enabled: true }, created: held === undefined };
  }

  /** The Wasm hash of the contract, once it is known to be a vault: on the allow-list, or any Wasm code when development allows it. */
  private verifyCode(instance: ContractInstance | null, contractId: string): string {
    const verdict = verifyVaultCode(instance, { allowList: this.config.MUXPAY_VAULT_WASM_HASHES, allowUnverified: this.config.ALLOW_UNVERIFIED_VAULTS });
    if (verdict.status === "refused") throw new AppException(422, ErrorCode.VaultNotVerified, REFUSAL[verdict.reason]);
    if (verdict.status === "unverified") {
      this.logger.warn({ contractId, wasmHash: verdict.wasmHash }, "registering a vault whose Wasm hash is not on the allow-list (ALLOW_UNVERIFIED_VAULTS)");
    }
    return verdict.wasmHash;
  }
}
