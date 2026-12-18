import type { EventPage, IndexerLogger, PageSink } from "./indexer-loop.js";

/**
 * The processing step until I-02 lands: it counts what it receives and keeps the cursor in memory, nothing more.
 * A restart therefore begins again at `INDEXER_START_LEDGER` or at the node's latest ledger, and any event in between
 * is not seen. I-02 replaces this with the transactional sink (raw events, cursor and effects in one transaction).
 */
export class MemoryPageSink implements PageSink {
  private cursor: string | null = null;

  constructor(private readonly logger: IndexerLogger) {}

  resumeCursor(): Promise<string | null> {
    this.logger.warn({}, "the cursor is kept in memory only: a restart starts again (persistence arrives with I-02)");
    return Promise.resolve(this.cursor);
  }

  accept(page: EventPage): Promise<void> {
    this.cursor = page.cursor;
    this.logger.info({ events: page.events.length, cursor: page.cursor, latestLedger: page.latestLedger }, "page received (not stored)");
    return Promise.resolve();
  }
}
