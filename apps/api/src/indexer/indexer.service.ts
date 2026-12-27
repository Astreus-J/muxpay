import { Inject, Injectable, type OnApplicationBootstrap, type OnModuleDestroy } from "@nestjs/common";
import type { Logger } from "pino";
import type { AppConfig } from "../common/config.js";
import { ShutdownController } from "../common/shutdown.js";
import { APP_CONFIG, LOGGER } from "../common/tokens.js";
import { IndexerLoop, type AssetRegistry, type EventSource, type IndexerStatus, type PageSink } from "./indexer-loop.js";
import { ASSET_REGISTRY, EVENT_SOURCE, PAGE_SINK } from "./tokens.js";

/**
 * Runs the loop for the life of the process. It starts once the application is up, and stops in `onModuleDestroy`:
 * that hook runs before the database connection closes, so a page being applied can still finish.
 */
@Injectable()
export class IndexerService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly loop: IndexerLoop;
  private running: Promise<void> | undefined;

  constructor(
    @Inject(EVENT_SOURCE) source: EventSource,
    @Inject(ASSET_REGISTRY) registry: AssetRegistry,
    @Inject(PAGE_SINK) private readonly sink: PageSink,
    @Inject(APP_CONFIG) config: AppConfig,
    @Inject(LOGGER) private readonly logger: Logger,
    @Inject(ShutdownController) private readonly shutdown: ShutdownController,
  ) {
    this.loop = new IndexerLoop(
      source,
      registry,
      sink,
      { pageLimit: config.INDEXER_PAGE_LIMIT, pollIntervalMs: config.INDEXER_POLL_INTERVAL_MS, startLedger: config.INDEXER_START_LEDGER },
      logger,
    );
  }

  status(): IndexerStatus {
    return this.loop.status();
  }

  onApplicationBootstrap(): void {
    this.running = this.loop.run().catch((error: unknown) => {
      // The loop only ends by itself for an error retrying cannot fix: close the application and exit non-zero.
      this.logger.fatal({ error: error instanceof Error ? error.message : "unknown error" }, "indexer stopped by an unrecoverable error");
      this.shutdown.request("indexer failed", 1);
    });
  }

  async onModuleDestroy(): Promise<void> {
    await this.loop.stop();
    await this.running;
    // After the loop: a page being applied finishes first, and only then is the stream lock given back.
    await this.sink.close?.();
  }
}
