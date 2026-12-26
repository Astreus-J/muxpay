import { Inject, Injectable } from "@nestjs/common";
import { isRpcError } from "@muxpay/stellar";
import type { TenantContext } from "../auth/tenant-context.js";
import type { AppConfig } from "../common/config.js";
import { AppException, ErrorCode } from "../common/errors.js";
import { APP_CONFIG } from "../common/tokens.js";
import { PrismaService } from "../database/prisma.service.js";
import { TenantDbService } from "../database/tenant-db.js";
import { Prisma } from "../generated/prisma/client.js";
import { streamKeyOf } from "../indexer/postgres-page-sink.js";
import { unattributedBalance, vaultHoldings, vaultOutflows } from "../ledger/balances.js";
import { enqueueReconciliationMismatch } from "../webhooks/outbox.js";
import { reconcile } from "./reconcile.js";
import type { ReconciliationView, RunReconciliationInput } from "./reconciliation.dto.js";
import { READ_TOKEN_BALANCE, type ReadTokenBalance } from "./reconciliation.tokens.js";

/** What the books say, read in one snapshot so the balance and the ledger it is as of belong together. */
interface Books {
  indexedLedger: number;
  streamHasGap: boolean;
  gapAccepted: boolean;
  holdings: bigint;
  unattributed: bigint;
  outflows: bigint;
}

@Injectable()
export class ReconciliationService {
  constructor(
    @Inject(TenantDbService) private readonly db: TenantDbService,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(READ_TOKEN_BALANCE) private readonly readBalance: ReadTokenBalance,
  ) {}

  /**
   * Compares the vault's balance of an asset on chain with the subledger.
   *
   * The books are read first, in one snapshot with the ledger the indexer had reached, and the chain after: the chain can
   * only be ahead of the books, which is what `unindexed_ledger` and the tolerance are about. Read the other way round the
   * books could hold events the chain read does not have yet, and the difference would mean nothing. The chain can only
   * be read at its latest ledger, so the two are never the same ledger; the result says which ledgers they are.
   */
  async run(ctx: TenantContext, input: RunReconciliationInput): Promise<ReconciliationView> {
    const vault = await this.db
      .forTenant(ctx)
      .vault.findUnique({ where: { id: input.vaultId }, select: { id: true, contractId: true, registeredFromLedger: true } });
    if (vault === null) throw new AppException(404, ErrorCode.NotFound, "Vault not found.");
    const asset = await this.prisma.asset.findUnique({ where: { id: input.assetId }, select: { id: true, sacContractId: true } });
    if (asset === null) throw new AppException(404, ErrorCode.NotFound, "Asset not found.");
    const held = await this.prisma.vaultAsset.findUnique({ where: { vaultId_assetId: { vaultId: vault.id, assetId: asset.id } }, select: { assetId: true } });
    if (held === null) throw new AppException(422, ErrorCode.AssetNotSupported, "The vault does not hold this asset.");

    const books = await this.readBooks(vault.id, asset.id, vault.registeredFromLedger);
    const chain = await this.readChain(asset.sacContractId, vault.contractId);

    const outcome = reconcile({
      onChain: chain.balance?.amount ?? 0n,
      subledger: books.holdings,
      indexedLedger: books.indexedLedger,
      chainLedger: chain.latestLedger,
      streamHasGap: books.streamHasGap,
      gapAccepted: books.gapAccepted,
      clawbackEnabled: chain.balance?.clawback ?? null,
      toleranceLedgers: this.config.RECONCILIATION_TOLERANCE_LEDGERS,
    });

    const view = {
      vaultId: vault.id,
      assetId: asset.id,
      status: outcome.status,
      onChainBalance: (chain.balance?.amount ?? 0n).toString(),
      subledgerBalance: books.holdings.toString(),
      difference: outcome.difference.toString(),
      indexedLedger: books.indexedLedger,
      chainLedger: chain.latestLedger,
      lagLedgers: outcome.lagLedgers,
      causes: outcome.causes,
      unattributedBalance: books.unattributed.toString(),
      outflows: books.outflows.toString(),
    };
    if (outcome.status !== "mismatch") return { ...view, webhookQueued: false };

    const { events } = await this.prisma.$transaction((tx) =>
      enqueueReconciliationMismatch(tx, ctx.tenantId, {
        vaultId: view.vaultId,
        assetId: view.assetId,
        onChainBalance: view.onChainBalance,
        subledgerBalance: view.subledgerBalance,
        difference: view.difference,
        indexedLedger: view.indexedLedger,
        chainLedger: view.chainLedger,
        causes: view.causes,
      }),
    );
    return { ...view, webhookQueued: events > 0 };
  }

  private readBooks(vaultId: string, assetId: string, registeredFromLedger: bigint | null): Promise<Books> {
    const streamKey = streamKeyOf(this.config.STELLAR_NETWORK);
    return this.prisma.$transaction(
      async (tx): Promise<Books> => {
        const cursor = await tx.chainCursor.findUnique({ where: { streamKey }, select: { lastLedger: true, status: true } });
        // Ledgers given up after the vault existed. A vault with no recorded start counts every acceptance.
        const accepted = await tx.gapAcceptance.count({
          where: { streamKey, ...(registeredFromLedger === null ? {} : { toLedger: { gt: Number(registeredFromLedger) } }) },
        });
        return {
          indexedLedger: cursor?.lastLedger ?? 0,
          streamHasGap: cursor?.status === "gap",
          gapAccepted: accepted > 0,
          holdings: await vaultHoldings(tx, vaultId, assetId),
          unattributed: await unattributedBalance(tx, vaultId, assetId),
          outflows: await vaultOutflows(tx, vaultId, assetId),
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  private async readChain(tokenContractId: string, vaultContractId: string): ReturnType<ReadTokenBalance> {
    try {
      return await this.readBalance(tokenContractId, vaultContractId);
    } catch (err) {
      // The caller did nothing wrong and can retry. A request the node calls invalid is our bug and stays a 500.
      if (isRpcError(err) && err.kind !== "request") {
        throw new AppException(503, ErrorCode.ServiceUnavailable, "The Stellar node could not be reached to read the vault's balance. Try again.");
      }
      throw err;
    }
  }
}
