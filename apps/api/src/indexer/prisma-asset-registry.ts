import { Inject, Injectable } from "@nestjs/common";
import type { AppConfig } from "../common/config.js";
import { APP_CONFIG } from "../common/tokens.js";
import { PrismaService } from "../database/prisma.service.js";
import type { AssetRegistry } from "./indexer-loop.js";

/**
 * The SACs the indexer follows: assets of the indexer's network that at least one verified vault holds enabled.
 * A pending or disabled vault does not pull its assets in. Read on every cycle, so a vault verified a minute ago is
 * followed from the next request on. The indexer is the one reader that is not scoped to a tenant (system context).
 */
@Injectable()
export class PrismaAssetRegistry implements AssetRegistry {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async listSacContractIds(): Promise<string[]> {
    const network = this.config.STELLAR_NETWORK;
    const rows = await this.prisma.asset.findMany({
      where: { network, vaultAssets: { some: { enabled: true, vault: { network, status: "verified" } } } },
      select: { sacContractId: true },
      orderBy: { sacContractId: "asc" },
    });
    return rows.map((row) => row.sacContractId);
  }
}
