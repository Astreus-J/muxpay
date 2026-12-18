import { Module } from "@nestjs/common";
import { RpcClient, type RpcLogger } from "@muxpay/stellar";
import type { Logger } from "pino";
import type { AppConfig } from "../common/config.js";
import { APP_CONFIG, LOGGER } from "../common/tokens.js";
import { IndexerService } from "./indexer.service.js";
import type { NewEventsHandler } from "./new-events-handler.js";
import { PaymentMatcher } from "./payment-matcher.js";
import { PostgresPageSink } from "./postgres-page-sink.js";
import { PrismaAssetRegistry } from "./prisma-asset-registry.js";
import { PrismaService } from "../database/prisma.service.js";
import { ASSET_REGISTRY, EVENT_SOURCE, NEW_EVENTS_HANDLER, PAGE_SINK } from "./tokens.js";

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
    {
      provide: NEW_EVENTS_HANDLER,
      inject: [APP_CONFIG, LOGGER],
      useFactory: (config: AppConfig, logger: Logger): PaymentMatcher => new PaymentMatcher({ network: config.STELLAR_NETWORK, logger }),
    },
    {
      provide: PAGE_SINK,
      inject: [PrismaService, APP_CONFIG, LOGGER, NEW_EVENTS_HANDLER],
      useFactory: (prisma: PrismaService, config: AppConfig, logger: Logger, handler: NewEventsHandler): PostgresPageSink =>
        new PostgresPageSink({ prisma, databaseUrl: config.DATABASE_URL, network: config.STELLAR_NETWORK, handler, logger }),
    },
    IndexerService,
  ],
  exports: [IndexerService],
})
export class IndexerModule {}
