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
