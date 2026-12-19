import { Module } from "@nestjs/common";
import { readContractInstance, RpcClient, type RpcLogger } from "@muxpay/stellar";
import type { Logger } from "pino";
import type { AppConfig } from "../common/config.js";
import { APP_CONFIG, LOGGER } from "../common/tokens.js";
import { AssetsController } from "./assets.controller.js";
import { AssetsService } from "./assets.service.js";
import { READ_CONTRACT, type ReadContract } from "./registry.tokens.js";
import { VaultsController } from "./vaults.controller.js";
import { VaultsService } from "./vaults.service.js";

const rpcLogger = (logger: Logger): RpcLogger => ({
  debug: (message, fields) => logger.debug(fields ?? {}, message),
  info: (message, fields) => logger.info(fields ?? {}, message),
  warn: (message, fields) => logger.warn(fields ?? {}, message),
  error: (message, fields) => logger.error(fields ?? {}, message),
});

/** Registering assets and vaults: both are checked against the chain before they are written (B-05). */
@Module({
  controllers: [AssetsController, VaultsController],
  providers: [
    AssetsService,
    VaultsService,
    {
      provide: READ_CONTRACT,
      inject: [APP_CONFIG, LOGGER],
      useFactory: (config: AppConfig, logger: Logger): ReadContract => {
        const rpc = new RpcClient({ endpoints: config.STELLAR_RPC_URLS, logger: rpcLogger(logger) });
        return (contractId) => readContractInstance(rpc, contractId);
      },
    },
  ],
})
export class RegistryModule {}
