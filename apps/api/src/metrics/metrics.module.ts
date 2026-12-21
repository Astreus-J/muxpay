import { Module } from "@nestjs/common";
import { IndexerStatusReader } from "./indexer-status.reader.js";
import { MetricsServer } from "./metrics.server.js";

/** Indexer lag and outbox backlog, read from Postgres: the internal metrics listener and the readiness probe's `indexer` field. */
@Module({
  providers: [IndexerStatusReader, MetricsServer],
  exports: [IndexerStatusReader],
})
export class MetricsModule {}
