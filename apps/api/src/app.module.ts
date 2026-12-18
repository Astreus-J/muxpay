import { Module } from "@nestjs/common";
import { AuthModule } from "./auth/auth.module.js";
import { CommonModule } from "./common/common.module.js";
import { DatabaseModule } from "./database/database.module.js";
import { HealthModule } from "./health/health.module.js";
import { InfrastructureModule } from "./infrastructure/infrastructure.module.js";

/** HTTP API entry point (`main.ts`). Feature modules are added here as they land. */
@Module({ imports: [CommonModule, InfrastructureModule, DatabaseModule, AuthModule, HealthModule] })
export class AppModule {}

/** Indexer entry point (`indexer.ts`): no HTTP, I-01 adds the polling loop. */
@Module({ imports: [CommonModule, InfrastructureModule, DatabaseModule] })
export class IndexerAppModule {}

/** Webhook worker entry point (`worker.ts`): no HTTP, W-01 adds the delivery queue. */
@Module({ imports: [CommonModule, InfrastructureModule, DatabaseModule] })
export class WorkerAppModule {}
