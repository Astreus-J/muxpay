import { Module } from "@nestjs/common";
import { AuthModule } from "./auth/auth.module.js";
import { CommonModule } from "./common/common.module.js";
import { CustomersModule } from "./customers/customers.module.js";
import { DatabaseModule } from "./database/database.module.js";
import { HealthModule } from "./health/health.module.js";
import { IndexerModule } from "./indexer/indexer.module.js";
import { IdempotencyModule } from "./idempotency/idempotency.module.js";
import { InfrastructureModule } from "./infrastructure/infrastructure.module.js";
import { PaymentsModule } from "./payments/payments.module.js";
import { WebhooksModule } from "./webhooks/webhooks.module.js";

/** HTTP API entry point (`main.ts`). Feature modules are added here as they land. */
@Module({
  imports: [CommonModule, InfrastructureModule, DatabaseModule, AuthModule, IdempotencyModule, HealthModule, CustomersModule, PaymentsModule, WebhooksModule],
})
export class AppModule {}

/** Indexer entry point (`indexer.ts`): no HTTP, the polling loop (I-01). */
@Module({ imports: [CommonModule, InfrastructureModule, DatabaseModule, IndexerModule] })
export class IndexerAppModule {}

/** Webhook worker entry point (`worker.ts`): no HTTP, W-01 adds the delivery queue. */
@Module({ imports: [CommonModule, InfrastructureModule, DatabaseModule] })
export class WorkerAppModule {}
