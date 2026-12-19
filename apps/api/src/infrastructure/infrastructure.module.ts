import { Global, Inject, Module, type OnApplicationShutdown } from "@nestjs/common";
import { Redis } from "ioredis";
import { Pool } from "pg";
import type { Logger } from "pino";
import type { AppConfig } from "../common/config.js";
import { APP_CONFIG, LOGGER, PG_POOL, REDIS_CLIENT } from "../common/tokens.js";

/**
 * Shared connections. Postgres is a lazy pool (nothing connects until the first query).
 * This Redis client is for probes and plain commands and fails fast when Redis is down;
 * BullMQ gets its own connection (maxRetriesPerRequest: null) in the worker module.
 */
@Global()
@Module({
  providers: [
    {
      provide: PG_POOL,
      inject: [APP_CONFIG, LOGGER],
      useFactory: (config: AppConfig, logger: Logger): Pool => {
        const pool = new Pool({
          connectionString: config.DATABASE_URL,
          max: 5,
          connectionTimeoutMillis: 2_000,
          query_timeout: 2_000,
        });
        pool.on("error", (err) => logger.warn({ err }, "idle postgres client error"));
        return pool;
      },
    },
    {
      provide: REDIS_CLIENT,
      inject: [APP_CONFIG, LOGGER],
      useFactory: (config: AppConfig, logger: Logger): Redis => {
        const redis = new Redis(config.REDIS_URL, { maxRetriesPerRequest: 1, enableOfflineQueue: false });
        let reported = false;
        redis.on("error", (err) => {
          if (reported) return;
          reported = true;
          logger.warn({ err }, "redis connection error");
        });
        redis.on("ready", () => {
          reported = false;
        });
        return redis;
      },
    },
  ],
  exports: [PG_POOL, REDIS_CLIENT],
})
export class InfrastructureModule implements OnApplicationShutdown {
  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  async onApplicationShutdown(): Promise<void> {
    // QUIT needs a live connection. With Redis down it fails at once (no offline queue), and a client that is left
    // reconnecting keeps the process alive for ever, so a failed QUIT is followed by a plain disconnect.
    await Promise.allSettled([this.pool.end(), this.redis.quit().catch(() => this.redis.disconnect())]);
  }
}
