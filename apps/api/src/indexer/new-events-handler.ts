import type { RpcContractEvent } from "@muxpay/stellar";
import type { Prisma } from "../generated/prisma/client.js";
import type { EventPage, IndexerLogger } from "./indexer-loop.js";

/** What reaches the handler: the events of one page that were stored for the first time, in the node's order. */
export interface NewEvents {
  events: RpcContractEvent[];
  /** The page they came from. `page.contractIds` is the registry the request was built from; match against that set. */
  page: EventPage;
}

/**
 * The step after storage: matching an event to a vault and a destination, then the payment, its journal and the
 * outbox row (I-03). It runs **inside the page's transaction**, with the transaction's client, so its effects commit
 * together with the raw events and the cursor or not at all. It is called only for events inserted by this page: an
 * event the database already held never reaches it twice (T-02), and a page with nothing new does not call it.
 *
 * Throwing rolls the whole page back; the loop reads the same page again after a wait.
 */
export interface NewEventsHandler {
  handle(tx: Prisma.TransactionClient, batch: NewEvents): Promise<void>;
}

/** Until I-03: stores nothing of its own. */
export class NoopNewEventsHandler implements NewEventsHandler {
  constructor(private readonly logger: IndexerLogger) {}

  handle(_tx: Prisma.TransactionClient, batch: NewEvents): Promise<void> {
    this.logger.debug({ events: batch.events.length, cursor: batch.page.cursor }, "new events stored; matching arrives with I-03");
    return Promise.resolve();
  }
}
