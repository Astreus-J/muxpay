import { Controller, Get, Inject, Module, type OnModuleInit, Res } from "@nestjs/common";
import { ApiExcludeController } from "@nestjs/swagger";
import type { ServerResponse } from "node:http";
import type { Redis } from "ioredis";
import type { Pool } from "pg";
import type { Logger } from "pino";
import { Public } from "../auth/decorators.js";
import { HEALTH_PROBES, LOGGER, PG_POOL, REDIS_CLIENT } from "../common/tokens.js";
import { SkipIpRateLimit } from "../rate-limit/rate-limit.js";

export type HealthProbes = Record<string, () => Promise<unknown>>;

const PROBE_TIMEOUT_MS = 2_000;

function withTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("probe timed out")), PROBE_TIMEOUT_MS);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

@Public()
@SkipIpRateLimit()
@ApiExcludeController()
@Controller("health")
export class HealthController implements OnModuleInit {
  constructor(
    @Inject(HEALTH_PROBES) private readonly probes: HealthProbes,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  onModuleInit(): void {
    this.logger.debug({ probes: Object.keys(this.probes) }, "health probes registered");
  }

  /** Process is up. Never touches dependencies, so an orchestrator does not restart on a Redis blip. */
  @Get("live")
  live(): { status: "ok" } {
    return { status: "ok" };
  }

  /** Dependencies are reachable. 503 when any probe fails; the body names the probe, never the error. */
  @Get("ready")
  async ready(@Res({ passthrough: true }) res: ServerResponse): Promise<{ status: "ok" | "unavailable"; checks: Record<string, "ok" | "fail"> }> {
    const entries = await Promise.all(
      Object.entries(this.probes).map(async ([name, probe]): Promise<[string, "ok" | "fail"]> => {
        try {
          await withTimeout(probe());
          return [name, "ok"];
        } catch (err) {
          this.logger.warn({ err, probe: name }, "readiness probe failed");
          return [name, "fail"];
        }
      }),
    );
    const checks = Object.fromEntries(entries);
    const healthy = entries.every(([, state]) => state === "ok");
    if (!healthy) res.statusCode = 503;
    return { status: healthy ? "ok" : "unavailable", checks };
  }
}

@Module({
  controllers: [HealthController],
  providers: [
    {
      provide: HEALTH_PROBES,
      inject: [PG_POOL, REDIS_CLIENT],
      useFactory: (pool: Pool, redis: Redis): HealthProbes => ({
        postgres: () => pool.query("SELECT 1"),
        redis: () => redis.ping(),
      }),
    },
  ],
})
export class HealthModule {}
