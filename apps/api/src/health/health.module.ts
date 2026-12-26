import { Controller, Get, Inject, Module, type OnModuleInit, Res } from "@nestjs/common";
import { ApiOkResponse, ApiOperation, ApiResponse, ApiTags } from "@nestjs/swagger";
import type { ServerResponse } from "node:http";
import type { Redis } from "ioredis";
import type { Pool } from "pg";
import type { Logger } from "pino";
import { Public } from "../auth/decorators.js";
import { responseHeaders } from "../common/api-docs.js";
import { HEALTH_PROBES, LOGGER, PG_POOL, REDIS_CLIENT } from "../common/tokens.js";
import { IndexerStatusReader } from "../metrics/indexer-status.reader.js";
import { MetricsModule } from "../metrics/metrics.module.js";
import { SkipIpRateLimit } from "../rate-limit/rate-limit.js";
import { HealthLiveDto, HealthReadyDto, type HealthLiveView, type HealthReadyView } from "./health.dto.js";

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
@ApiTags("health")
@Controller("health")
export class HealthController implements OnModuleInit {
  constructor(
    @Inject(HEALTH_PROBES) private readonly probes: HealthProbes,
    @Inject(LOGGER) private readonly logger: Logger,
    private readonly indexerStatus: IndexerStatusReader,
  ) {}

  onModuleInit(): void {
    this.logger.debug({ probes: Object.keys(this.probes) }, "health probes registered");
  }

  /** Process is up. Never touches dependencies, so an orchestrator does not restart on a Redis blip. */
  @Get("live")
  @ApiOperation({
    operationId: "healthLive",
    summary: "Liveness probe",
    description: "Public, unversioned probe. Answers 200 while the process is up and never touches dependencies.",
  })
  @ApiOkResponse({ description: "The process is up.", type: HealthLiveDto, headers: responseHeaders() })
  live(): HealthLiveView {
    return { status: "ok" };
  }

  /** Dependencies are reachable. 503 when any probe fails; the body names the probe, never the error. */
  @Get("ready")
  @ApiOperation({
    operationId: "healthReady",
    summary: "Readiness probe",
    description:
      "Public, unversioned probe. Pings Postgres and Redis (2 s timeout each) and answers 503 with the same body when any probe fails; the body names each probe's state and never the underlying error. `indexer` reports how far the indexer is behind the network; it is informational and never changes the status code.",
  })
  @ApiOkResponse({ description: "Every dependency is reachable.", type: HealthReadyDto, headers: responseHeaders() })
  @ApiResponse({
    status: 503,
    description: "At least one dependency is unreachable. The body is `HealthReadyDto`, not a problem details document.",
    type: HealthReadyDto,
    headers: responseHeaders(),
  })
  async ready(@Res({ passthrough: true }) res: ServerResponse): Promise<HealthReadyView> {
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
    return { status: healthy ? "ok" : "unavailable", checks, indexer: await this.indexer() };
  }

  /** The indexer's progress. Whatever goes wrong reading it is `unknown`, never a failed probe. */
  private async indexer(): Promise<HealthReadyView["indexer"]> {
    try {
      const { health, lagLedgers, lastLedger, latestLedger, reasons } = await withTimeout(this.indexerStatus.readIndexer());
      return { health, lagLedgers, lastLedger, latestLedger, reasons };
    } catch (err) {
      this.logger.warn({ err }, "indexer status could not be read");
      return { health: "unknown", lagLedgers: null, lastLedger: null, latestLedger: null, reasons: [] };
    }
  }
}

@Module({
  imports: [MetricsModule],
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
