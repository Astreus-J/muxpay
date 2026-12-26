import { Global, Module } from "@nestjs/common";
import type { Logger } from "pino";
import { loadConfig, type AppConfig } from "./config.js";
import { createLogger, PinoLoggerService } from "./logging.js";
import { SecretBox } from "./secret-box.js";
import { ShutdownController } from "./shutdown.js";
import { APP_CONFIG, LOGGER, SECRET_BOX } from "./tokens.js";

@Global()
@Module({
  providers: [
    { provide: APP_CONFIG, useFactory: (): AppConfig => loadConfig() },
    { provide: LOGGER, inject: [APP_CONFIG], useFactory: (config: AppConfig): Logger => createLogger(config.LOG_LEVEL) },
    { provide: PinoLoggerService, inject: [LOGGER], useFactory: (logger: Logger) => new PinoLoggerService(logger) },
    { provide: SECRET_BOX, inject: [APP_CONFIG], useFactory: (config: AppConfig): SecretBox => new SecretBox([config.APP_ENCRYPTION_KEY]) },
    ShutdownController,
  ],
  exports: [APP_CONFIG, LOGGER, PinoLoggerService, SECRET_BOX, ShutdownController],
})
export class CommonModule {}
