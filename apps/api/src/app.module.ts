import { Module } from "@nestjs/common";
import { AuthModule } from "./auth/auth.module.js";
import { CommonModule } from "./common/common.module.js";
import { CorrectionsModule } from "./corrections/corrections.module.js";
import { CustomersModule } from "./customers/customers.module.js";
import { DatabaseModule } from "./database/database.module.js";
import { DestinationsModule } from "./destinations/destinations.module.js";
import { HealthModule } from "./health/health.module.js";
import { MetricsModule } from "./metrics/metrics.module.js";
import { IndexerModule } from "./indexer/indexer.module.js";
import { IdempotencyModule } from "./idempotency/idempotency.module.js";
import { InfrastructureModule } from "./infrastructure/infrastructure.module.js";
import { PaymentsModule } from "./payments/payments.module.js";
import { ReconciliationModule } from "./reconciliation/reconciliation.module.js";
import { RegistryModule } from "./registry/registry.module.js";
import { WebhookDeliveryModule } from "./webhooks/delivery/delivery.module.js";
import { WebhooksModule } from "./webhooks/webhooks.module.js";

/** HTTP API entry point (`main.ts`). Feature modules are added here as they land. */
@Module({
  imports: [
    CommonModule,
    InfrastructureModule,
    DatabaseModule,
    AuthModule,
    IdempotencyModule,
    HealthModule,
    MetricsModule,
    CorrectionsModule,
    CustomersModule,
    DestinationsModule,
    PaymentsModule,
    ReconciliationModule,
    RegistryModule,
    WebhooksModule,
  ],
})
export class AppModule {}

/** Indexer entry point (`indexer.ts`): no HTTP, the polling loop (I-01). */
@Module({ imports: [CommonModule, InfrastructureModule, DatabaseModule, IndexerModule] })
export class IndexerAppModule {}

/** Webhook worker entry point (`worker.ts`): no HTTP, the delivery queue and its reconciler (W-05). */
@Module({ imports: [CommonModule, InfrastructureModule, DatabaseModule, WebhookDeliveryModule] })
export class WorkerAppModule {}
