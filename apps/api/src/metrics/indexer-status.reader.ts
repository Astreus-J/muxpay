import { Inject, Injectable } from "@nestjs/common";
import type { Pool } from "pg";
import { z } from "zod";
import type { AppConfig } from "../common/config.js";
import { APP_CONFIG, PG_POOL } from "../common/tokens.js";
import { streamKeyOf } from "../indexer/postgres-page-sink.js";
import { assessIndexer, type IndexerAssessment, type IndexerThresholds } from "./indexer-assessment.js";

export type IndexerStatusConfig = Pick<AppConfig, "STELLAR_NETWORK" | "INDEXER_LAG_DEGRADED_LEDGERS" | "INDEXER_STALE_AFTER_SECONDS">;

/** Webhook deliveries waiting to be sent: the outbox's backlog. */
export interface OutboxBacklog {
  pending: number;
  /** Age of the oldest pending delivery, 0 when there is none. */
  oldestPendingAgeSeconds: number;
}

export interface IndexerStatusReport {
  indexer: IndexerAssessment;
  /** Null when the outbox could not be read. */
  outbox: OutboxBacklog | null;
}

const cursorRow = z.object({
  status: z.enum(["running", "gap"]),
  last_ledger: z.number().int(),
  latest_ledger: z.number().int().nullable(),
  updated_at: z.date(),
});

const outboxRow = z.object({ pending: z.number().int().min(0), oldest_age_seconds: z.number().min(0) });

const CURSOR_SQL = "SELECT status::text AS status, last_ledger, latest_ledger, updated_at FROM chain_cursors WHERE stream_key = $1";
const OUTBOX_SQL = `SELECT count(*)::int AS pending, COALESCE(EXTRACT(EPOCH FROM (now() - min(created_at))), 0)::float8 AS oldest_age_seconds
FROM webhook_deliveries WHERE status = 'pending'`;

/**
 * Reads the indexer's progress and the outbox's backlog from Postgres. The indexer writes the cursor in the same transaction as
 * each page, so any process can answer for it: the API serves it without running the loop.
 */
@Injectable()
export class IndexerStatusReader {
  private readonly streamKey: string;
  private readonly thresholds: IndexerThresholds;

  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(APP_CONFIG) config: IndexerStatusConfig,
  ) {
    this.streamKey = streamKeyOf(config.STELLAR_NETWORK);
    this.thresholds = { lagDegradedLedgers: config.INDEXER_LAG_DEGRADED_LEDGERS, staleAfterSeconds: config.INDEXER_STALE_AFTER_SECONDS };
  }

  /** The indexer alone: what readiness shows. Throws when Postgres cannot be read; the caller decides what that means. */
  async readIndexer(now: Date = new Date()): Promise<IndexerAssessment> {
    const { rows } = await this.pool.query<Record<string, unknown>>(CURSOR_SQL, [this.streamKey]);
    if (rows.length === 0) return assessIndexer(null, now, this.thresholds);
    const row = cursorRow.parse(rows[0]);
    return assessIndexer(
      { streamStatus: row.status, lastLedger: row.last_ledger, latestLedger: row.latest_ledger, updatedAt: row.updated_at },
      now,
      this.thresholds,
    );
  }

  async readOutbox(): Promise<OutboxBacklog> {
    const { rows } = await this.pool.query<Record<string, unknown>>(OUTBOX_SQL);
    const row = outboxRow.parse(rows[0]);
    return { pending: row.pending, oldestPendingAgeSeconds: row.oldest_age_seconds };
  }

  /** Both, for the metrics endpoint and the status script. Throws when either cannot be read. */
  async read(now: Date = new Date()): Promise<IndexerStatusReport> {
    const [indexer, outbox] = await Promise.all([this.readIndexer(now), this.readOutbox()]);
    return { indexer, outbox };
  }
}
