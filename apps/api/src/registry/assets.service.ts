import { Inject, Injectable } from "@nestjs/common";
import type { SacAsset } from "@muxpay/stellar";
import type { AppConfig } from "../common/config.js";
import { AppException, ErrorCode } from "../common/errors.js";
import { pageArgs, toPage, type Page, type PageQuery } from "../common/pagination.js";
import { APP_CONFIG } from "../common/tokens.js";
import { PrismaService } from "../database/prisma.service.js";
import { Prisma, type Asset } from "../generated/prisma/client.js";
import { readForRegistration } from "./chain-errors.js";
import type { AssetView, RegisterAssetInput } from "./registry.dto.js";
import { READ_CONTRACT, type ReadContract } from "./registry.tokens.js";

const NATIVE_CODE = "XLM";

const present = (row: Asset): AssetView => ({
  id: row.id,
  network: row.network,
  sacContractId: row.sacContractId,
  code: row.code,
  issuer: row.issuer,
  decimals: row.decimals,
});

const columnsOf = (asset: SacAsset): { code: string; issuer: string | null } =>
  asset.type === "native" ? { code: NATIVE_CODE, issuer: null } : { code: asset.code, issuer: asset.issuer };

/** The network of the request has to be the one this deployment follows: the registry is read for one network at a time. */
export function assertConfiguredNetwork(config: AppConfig, network: string): void {
  if (network !== config.STELLAR_NETWORK) {
    throw new AppException(400, ErrorCode.ValidationFailed, `network must be ${config.STELLAR_NETWORK}: this deployment follows that network only.`);
  }
}

export interface Registered<Item> {
  item: Item;
  /** False when the registration already existed and nothing was written. */
  created: boolean;
}

/**
 * Assets are the same for everyone (a SAC and what it wraps are public facts of the chain), so the table has no tenant
 * and this is not a tenant-scoped service. What makes an asset followable is a verified vault of a tenant that enables it.
 */
@Injectable()
export class AssetsService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(READ_CONTRACT) private readonly readContract: ReadContract,
  ) {}

  /**
   * Registers a SAC. Everything about the asset comes from the chain, never from the request, and anything that is not a
   * Stellar Asset Contract is refused. Registering one that is known answers with it and writes nothing.
   */
  async register(input: RegisterAssetInput): Promise<Registered<AssetView>> {
    assertConfiguredNetwork(this.config, input.network);
    const known = await this.find(input);
    if (known !== null) return { item: present(known), created: false };

    const { instance } = await readForRegistration(this.readContract, input.sacContractId, ErrorCode.AssetNotSupported);
    if (instance === null) throw new AppException(422, ErrorCode.AssetNotSupported, "No contract was found at that address on the network.");
    if (instance.kind !== "stellar_asset")
      throw new AppException(422, ErrorCode.AssetNotSupported, "The contract is not a Stellar Asset Contract. Only SACs are supported.");

    try {
      const row = await this.prisma.asset.create({
        data: { network: input.network, sacContractId: input.sacContractId, decimals: instance.decimals, ...columnsOf(instance.asset) },
      });
      return { item: present(row), created: true };
    } catch (err) {
      if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002")) throw err;
      // Another request registered it first: the registration exists, which is what was asked for.
      const winner = await this.find(input);
      if (winner === null) throw err;
      return { item: present(winner), created: false };
    }
  }

  async list(query: PageQuery): Promise<Page<AssetView>> {
    const args = pageArgs(query);
    const rows = await this.prisma.asset.findMany({ ...args, where: { ...args.where, network: this.config.STELLAR_NETWORK } });
    return toPage(rows, query.limit, present);
  }

  private find(input: RegisterAssetInput): Promise<Asset | null> {
    return this.prisma.asset.findUnique({ where: { network_sacContractId: { network: input.network, sacContractId: input.sacContractId } } });
  }
}
