import { Module } from "@nestjs/common";
import { readTokenBalance, RpcClient } from "@muxpay/stellar";
import type { Logger } from "pino";
import type { AppConfig } from "../common/config.js";
import { rpcLogger } from "../common/rpc-logger.js";
import { APP_CONFIG, LOGGER } from "../common/tokens.js";
import { ReconciliationController } from "./reconciliation.controller.js";
import { ReconciliationService } from "./reconciliation.service.js";
import { READ_TOKEN_BALANCE, type ReadTokenBalance } from "./reconciliation.tokens.js";

/** Reconciling a vault's balance on chain with the subledger (P-04, UC-06). */
@Module({
  controllers: [ReconciliationController],
  providers: [
    ReconciliationService,
    {
      provide: READ_TOKEN_BALANCE,
      inject: [APP_CONFIG, LOGGER],
      useFactory: (config: AppConfig, logger: Logger): ReadTokenBalance => {
        const rpc = new RpcClient({ endpoints: config.STELLAR_RPC_URLS, logger: rpcLogger(logger) });
        return (tokenContractId, holderContractId) => readTokenBalance(rpc, tokenContractId, holderContractId);
      },
    },
  ],
})
export class ReconciliationModule {}
