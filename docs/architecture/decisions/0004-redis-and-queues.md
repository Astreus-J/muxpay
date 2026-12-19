# ADR-0004: Postgres outbox as truth, BullMQ for delivery scheduling

Status: Proposed · Date: 2026-12-17

## Context
Webhook delivery needs retries, delays and concurrency control. Rate limiting needs a fast shared counter. The accounting effect and the decision to notify must be atomic with the payment.

## Decision
1. **Transactional outbox** in Postgres (`webhook_events`, `webhook_deliveries`) is the source of truth for what must be delivered and its state.
2. **BullMQ on Redis** schedules and executes deliveries (delayed jobs, concurrency, backoff timing). A reconciler re-enqueues due deliveries from Postgres on startup and periodically, so losing Redis loses no delivery.
3. Redis also backs rate limiting.
4. The indexer does **not** use a queue: it is a single-writer loop with an advisory lock.

## Alternatives considered
- **Postgres-only queue (pg-boss / `SKIP LOCKED`)**: one fewer dependency and a smaller operations surface. Rejected for now only because the owner's stack includes Redis and rate limiting needs it anyway; reconsider if Redis proves burdensome.
- **Kafka/RabbitMQ/SQS**: unjustified at this scale.
- **Direct HTTP call inside the indexer transaction**: couples chain ingestion to tenant availability; rejected.

## Consequences
+ A Redis outage delays deliveries but loses none.
− Two places hold delivery timing; the reconciler must be correct and tested.
− BullMQ 6.x compatibility to be confirmed in R-05.

## Amendment 2026-12-18 (spike R-05)
BullMQ 6.7.16 works with `@nestjs/bullmq` 12.0.2. In native ESM, install `ioredis` and pass a constructed client with `maxRetriesPerRequest: null` (VF-35). Delayed jobs fired about 45 to 70 ms after the requested delay. The outbox remains the source of truth; this only confirms the delivery scheduler runs.

## Amendment 2026-12-19 (W-05)
- The queue is `webhook-deliveries` and a job is `{ deliveryId }` with the id `<delivery id>_<attempts made>`: adding it twice is a no-op, and each attempt has its own id (BullMQ does not accept `:` in an id). After a failed attempt the worker queues the next one with the scheduled delay.
- The **reconciler** reads Postgres when the worker starts and every `WEBHOOK_RECONCILE_INTERVAL_MS` (5 s by default) and queues what is due, oldest first, up to 500 rows a page and 20 pages a pass. It is also how a delivery written by the indexer's transaction, which nobody queues, reaches the worker: a new delivery waits for the next pass, at most the interval. Queue delays give the retries their second; the reconciler gives the guarantee.
- Whether a job sends anything is decided in Postgres by the claim (ADR-0012), never by the queue: losing, duplicating or replaying jobs cannot send an attempt twice.
- BullMQ uses its own ioredis connection with `maxRetriesPerRequest: null` (VF-35). While Redis is down the worker's commands wait for it to return; the API's probe client keeps failing fast.
