import type { RpcLogger } from "@muxpay/stellar";
import type { Logger } from "pino";

/** Lets the RPC client (no Nest, no pino) log through the application's logger. */
export const rpcLogger = (logger: Logger): RpcLogger => ({
  debug: (message, fields) => logger.debug(fields ?? {}, message),
  info: (message, fields) => logger.info(fields ?? {}, message),
  warn: (message, fields) => logger.warn(fields ?? {}, message),
  error: (message, fields) => logger.error(fields ?? {}, message),
});
