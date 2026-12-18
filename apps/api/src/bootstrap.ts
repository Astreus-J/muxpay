import "reflect-metadata";
import type { INestApplication, Type } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { ExpressAdapter } from "@nestjs/platform-express";
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";
import { cleanupOpenApiDoc, ZodValidationPipe } from "nestjs-zod";
import type { Logger } from "pino";
import { PinoLoggerService, createRequestLogging } from "./common/logging.js";
import { ProblemDetailsFilter } from "./common/problem-details.filter.js";
import { requestIdMiddleware } from "./common/request-context.js";
import { ShutdownController, type ShutdownRequest } from "./common/shutdown.js";
import type { AppConfig } from "./common/config.js";
import { APP_CONFIG, LOGGER } from "./common/tokens.js";
import { AppModule } from "./app.module.js";

/**
 * Everything that makes an HTTP app a MuxPay app, in one place so tests exercise the
 * same wiring as `main.ts`. Order matters: request id first, so every later line has it.
 */
export function configureApp(app: INestApplication): void {
  const logger = app.get<Logger>(LOGGER);
  const config = app.get<AppConfig>(APP_CONFIG);

  app.useLogger(app.get(PinoLoggerService));
  const adapter = app.getHttpAdapter();
  if (adapter instanceof ExpressAdapter) adapter.disable("x-powered-by");
  app.use(requestIdMiddleware);
  app.use(createRequestLogging(logger));
  app.useGlobalFilters(new ProblemDetailsFilter(logger));
  app.useGlobalPipes(new ZodValidationPipe());
  app.setGlobalPrefix("v1", { exclude: ["health/live", "health/ready"] });

  const document = SwaggerModule.createDocument(app, new DocumentBuilder().setTitle("MuxPay API").setVersion("0.0.0").addBearerAuth().build());
  SwaggerModule.setup("docs", app, cleanupOpenApiDoc(document), {
    jsonDocumentUrl: "v1/openapi.json",
    ui: config.NODE_ENV !== "production",
  });

  app.enableShutdownHooks();
}

export async function startHttp(): Promise<void> {
  const app = await NestFactory.create(AppModule, { bufferLogs: true });
  configureApp(app);
  const config = app.get<AppConfig>(APP_CONFIG);
  await app.listen(config.PORT, "0.0.0.0");
  app.get<Logger>(LOGGER).info({ port: config.PORT, entry: "api" }, "listening");
}

/**
 * Long-running process without HTTP (indexer, worker): a Nest application context
 * that stays up until SIGINT or SIGTERM and then closes its connections.
 */
export async function startContext(entry: "indexer" | "worker", module: Type<unknown>): Promise<void> {
  const app = await NestFactory.createApplicationContext(module, { bufferLogs: true });
  app.useLogger(app.get(PinoLoggerService));
  const logger = app.get<Logger>(LOGGER);
  logger.info({ entry }, "started");
  const stop = await Promise.race([
    new Promise<ShutdownRequest>((resolve) => {
      process.once("SIGINT", () => resolve({ reason: "SIGINT", exitCode: 0 }));
      process.once("SIGTERM", () => resolve({ reason: "SIGTERM", exitCode: 0 }));
    }),
    app.get(ShutdownController).requested,
  ]);
  logger.info({ entry, reason: stop.reason }, "stopping");
  await app.close();
  if (stop.exitCode !== 0) process.exitCode = stop.exitCode;
}
