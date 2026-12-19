import { Module } from "@nestjs/common";
import { AuditModule } from "../audit/audit.module.js";
import { WebhookEndpointsController } from "./webhook-endpoints.controller.js";
import { WebhookEndpointsService } from "./webhook-endpoints.service.js";

@Module({ imports: [AuditModule], controllers: [WebhookEndpointsController], providers: [WebhookEndpointsService] })
export class WebhooksModule {}
