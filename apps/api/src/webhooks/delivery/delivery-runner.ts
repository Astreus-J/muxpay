import { Queue, Worker } from "bullmq";
import type { Redis } from "ioredis";
import type { DeliveryLogger, WebhookDeliveryService } from "./delivery.service.js";

export const DELIVERY_QUEUE = "webhook-deliveries";

/** Rows read from Postgres at a time by the reconciler, and the most pages one pass reads (the rest wait for the next pass). */
export const RECONCILE_PAGE = 500;
export const RECONCILE_MAX_PAGES = 20;
/** How long `stop` waits for deliveries in flight before it cuts them off. */
export const STOP_GRACE_MS = 15_000;

export interface DeliveryRunnerOptions {
  service: WebhookDeliveryService;
  /** Built with `maxRetriesPerRequest: null` (VF-35). The runner uses it and never closes it. */
  connection: Redis;
  /** BullMQ key prefix: tests give each file its own. */
  prefix?: string;
  concurrency: number;
  reconcileIntervalMs: number;
  /** Rows per page of the reconciler; replaced in tests. */
  reconcilePage?: number;
  /** How long `stop` waits for work in flight; replaced in tests. */
  stopGraceMs?: number;
  logger: DeliveryLogger;
  clock?: () => Date;
}

interface DeliveryJob {
  deliveryId: string;
}

/**
 * BullMQ on top of the outbox (ADR-0004). Postgres says what is owed; the queue only decides when a worker looks at it,
 * so that a retry runs at its second and not at the next poll.
 *
 *   - A delivery's job id is `<delivery>_<attempts made>`: adding the same job twice is a no-op, and each attempt has its own.
 *   - After a failed attempt the worker queues the next one at its delay.
 *   - The **reconciler** reads Postgres at start and every `reconcileIntervalMs` and queues whatever is due. It is how a
 *     fresh delivery (written by the indexer's transaction, not queued by anyone) gets picked up, and how a worker
 *     restarted on an empty Redis finds everything again. Losing Redis loses time, never a delivery.
 *   - Whether to send is decided by `WebhookDeliveryService.attempt`, in Postgres, so a repeated job sends nothing.
 */
export class DeliveryRunner {
  private readonly clock: () => Date;
  private queue: Queue<DeliveryJob> | undefined;
  private worker: Worker<DeliveryJob> | undefined;
  private timer: NodeJS.Timeout | undefined;
  private reconciling: Promise<number> | undefined;
  private stopped = false;

  constructor(private readonly options: DeliveryRunnerOptions) {
    this.clock = options.clock ?? ((): Date => new Date());
  }

  /** Opens the queue and the worker, and does the first reconcile before returning, so a restart picks up at once. */
  async start(): Promise<void> {
    const { connection, prefix, concurrency, logger } = this.options;
    const queue = new Queue<DeliveryJob>(DELIVERY_QUEUE, { connection, ...(prefix === undefined ? {} : { prefix }) });
    this.queue = queue;
    // Without a listener a Redis error would be an unhandled 'error' event.
    queue.on("error", (error) => logger.warn({ error: error.message }, "webhook queue error"));
    const worker = new Worker<DeliveryJob>(DELIVERY_QUEUE, (job) => this.process(job.data.deliveryId), {
      connection,
      concurrency,
      ...(prefix === undefined ? {} : { prefix }),
    });
    this.worker = worker;
    worker.on("error", (error) => logger.warn({ error: error.message }, "webhook worker error"));
    worker.on("failed", (job, error) => logger.error({ deliveryId: job?.data.deliveryId, error: error.message }, "webhook delivery job failed"));
    await worker.waitUntilReady();

    await this.tick();
    this.schedule();
  }

  /** Queues every due delivery once. Returns how many it queued. Never throws: a failure is logged and the next pass retries. */
  reconcile(): Promise<number> {
    // One pass at a time: a slow pass is not overtaken by the next tick.
    this.reconciling ??= this.pass().finally(() => {
      this.reconciling = undefined;
    });
    return this.reconciling;
  }

  /**
   * Stops taking work and waits for what is in flight, for at most the grace period each. Redis can be gone at this
   * point (its commands then wait for it to come back, VF-35), and a stop that waits for them would never return.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    const grace = this.options.stopGraceMs ?? STOP_GRACE_MS;
    await within(this.reconciling, grace);
    const { worker, queue } = this;
    // Deliveries in flight finish and record their attempt. One that does not within the grace period is left to the
    // process ending: its lease runs out and the delivery is sent again (at least once).
    await within(worker?.close(), grace);
    await within(queue?.close(), grace);
  }

  private async process(deliveryId: string): Promise<void> {
    const report = await this.options.service.attempt(deliveryId);
    if (report.status === "retry") await this.enqueue(deliveryId, report.attemptNumber, report.nextAttemptAt);
  }

  private async enqueue(deliveryId: string, attemptsMade: number, dueAt: Date): Promise<void> {
    const delay = Math.max(0, dueAt.getTime() - this.clock().getTime());
    await this.queue?.add(
      "deliver",
      { deliveryId },
      // BullMQ rejects ':' in a job id. The attempt count keeps each attempt's job apart from the one before it.
      { jobId: `${deliveryId}_${attemptsMade}`, delay, attempts: 1, removeOnComplete: true, removeOnFail: true },
    );
  }

  private async pass(): Promise<number> {
    let queued = 0;
    const pageSize = this.options.reconcilePage ?? RECONCILE_PAGE;
    try {
      let after: { nextAttemptAt: Date; id: string } | undefined;
      for (let page = 0; page < RECONCILE_MAX_PAGES; page++) {
        const due = await this.options.service.listDue(pageSize, after);
        for (const row of due) await this.enqueue(row.id, row.attemptCount, row.nextAttemptAt);
        queued += due.length;
        const last = due[due.length - 1];
        if (last === undefined || due.length < pageSize) break;
        after = { nextAttemptAt: last.nextAttemptAt, id: last.id };
      }
    } catch (error) {
      this.options.logger.warn({ error: error instanceof Error ? error.message : "unknown error" }, "webhook reconcile failed; trying again at the next pass");
    }
    if (queued > 0) this.options.logger.info({ queued }, "webhook deliveries queued from the outbox");
    return queued;
  }

  private async tick(): Promise<void> {
    await this.reconcile();
  }

  private schedule(): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      void this.tick().finally(() => this.schedule());
    }, this.options.reconcileIntervalMs);
  }
}

/** Waits for `work` for at most `ms`. True when it finished (or there was none), false when time ran out. */
async function within(work: Promise<unknown> | undefined, ms: number): Promise<boolean> {
  if (work === undefined) return true;
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([
      work.then(
        () => true as const,
        () => true as const,
      ),
      timedOut,
    ]);
  } finally {
    clearTimeout(timer);
  }
}
