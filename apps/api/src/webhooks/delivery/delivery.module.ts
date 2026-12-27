import { Inject, Injectable, Module, type OnApplicationBootstrap, type OnModuleDestroy } from "@nestjs/common";
import { Redis } from "ioredis";
import type { Logger } from "pino";
import type { AppConfig } from "../../common/config.js";
import type { SecretBox } from "../../common/secret-box.js";
import { ShutdownController } from "../../common/shutdown.js";
import { APP_CONFIG, LOGGER, SECRET_BOX } from "../../common/tokens.js";
import { PrismaService } from "../../database/prisma.service.js";
import { DeliveryRunner } from "./delivery-runner.js";
import { WebhookDeliveryService } from "./delivery.service.js";
import { SafeHttpClient, type WebhookHttp } from "./safe-http.js";

const DELIVERY_REDIS = Symbol("DELIVERY_REDIS");
const WEBHOOK_HTTP = Symbol("WEBHOOK_HTTP");

/** Starts the delivery runner with the worker process and stops it first on shutdown, before the connections close. */
@Injectable()
export class DeliveryWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly runner: DeliveryRunner;

  constructor(
    service: WebhookDeliveryService,
    @Inject(DELIVERY_REDIS) private readonly redis: Redis,
    @Inject(APP_CONFIG) config: AppConfig,
    @Inject(LOGGER) private readonly logger: Logger,
    @Inject(ShutdownController) private readonly shutdown: ShutdownController,
  ) {
    this.runner = new DeliveryRunner({
      service,
      connection: redis,
      concurrency: config.WEBHOOK_DELIVERY_CONCURRENCY,
      reconcileIntervalMs: config.WEBHOOK_RECONCILE_INTERVAL_MS,
      logger,
    });
  }

  async onApplicationBootstrap(): Promise<void> {
    try {
      await this.runner.start();
    } catch (error) {
      this.logger.fatal({ error: error instanceof Error ? error.message : "unknown error" }, "webhook delivery worker could not start");
      this.shutdown.request("webhook delivery worker failed", 1);
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.runner.stop();
    this.redis.disconnect();
  }
}

/** The webhook delivery worker (W-05): signed POSTs to tenants' endpoints, retried on the ADR-0012 schedule. */
@Module({
  providers: [
    {
      provide: DELIVERY_REDIS,
      inject: [APP_CONFIG, LOGGER],
      // BullMQ blocks on this connection and must never give up on a command (VF-35), unlike the API's probe client.
      useFactory: (config: AppConfig, logger: Logger): Redis => {
        const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
        let reported = false;
        redis.on("error", (err) => {
          if (reported) return;
          reported = true;
          logger.warn({ err }, "webhook worker redis connection error");
        });
        redis.on("ready", () => {
          reported = false;
        });
        return redis;
      },
    },
    {
      provide: WEBHOOK_HTTP,
      inject: [APP_CONFIG, LOGGER],
      useFactory: (config: AppConfig, logger: Logger): WebhookHttp => {
        if (config.WEBHOOK_ALLOW_PRIVATE_TARGETS) {
          logger.warn(
            "WEBHOOK_ALLOW_PRIVATE_TARGETS is set: webhooks are delivered to http and to private, loopback and link-local addresses. Development only.",
          );
        }
        return new SafeHttpClient({ allowPrivateTargets: config.WEBHOOK_ALLOW_PRIVATE_TARGETS });
      },
    },
    {
      provide: WebhookDeliveryService,
      inject: [PrismaService, SECRET_BOX, WEBHOOK_HTTP, LOGGER],
      useFactory: (prisma: PrismaService, secrets: SecretBox, http: WebhookHttp, logger: Logger): WebhookDeliveryService =>
        new WebhookDeliveryService({ prisma, secrets, http, logger }),
    },
    DeliveryWorker,
  ],
})
export class WebhookDeliveryModule {}
