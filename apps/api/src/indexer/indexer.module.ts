import { Module } from "@nestjs/common";
import { RpcClient, type RpcLogger } from "@muxpay/stellar";
import type { Logger } from "pino";
import type { AppConfig } from "../common/config.js";
import { APP_CONFIG, LOGGER } from "../common/tokens.js";
import { IndexerService } from "./indexer.service.js";
import { MemoryPageSink } from "./memory-page-sink.js";
import { PrismaAssetRegistry } from "./prisma-asset-registry.js";
import { ASSET_REGISTRY, EVENT_SOURCE, PAGE_SINK } from "./tokens.js";

const rpcLogger = (logger: Logger): RpcLogger => ({
  debug: (message, fields) => logger.debug(fields ?? {}, message),
  info: (message, fields) => logger.info(fields ?? {}, message),
  warn: (message, fields) => logger.warn(fields ?? {}, message),
  error: (message, fields) => logger.error(fields ?? {}, message),
});

/** The indexer: node client, SAC registry, processing step and the loop that ties them. */
@Module({
  providers: [
    {
      provide: EVENT_SOURCE,
      inject: [APP_CONFIG, LOGGER],
      useFactory: (config: AppConfig, logger: Logger): RpcClient => new RpcClient({ endpoints: config.STELLAR_RPC_URLS, logger: rpcLogger(logger) }),
    },
    PrismaAssetRegistry,
    { provide: ASSET_REGISTRY, useExisting: PrismaAssetRegistry },
    { provide: PAGE_SINK, inject: [LOGGER], useFactory: (logger: Logger): MemoryPageSink => new MemoryPageSink(logger) },
    IndexerService,
  ],
  exports: [IndexerService],
})
export class IndexerModule {}
