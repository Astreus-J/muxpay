import { Module } from "@nestjs/common";
import { WebhookDeliveriesController } from "./webhook-deliveries.controller.js";
import { WebhookDeliveriesService } from "./webhook-deliveries.service.js";
import { WebhookEndpointsController } from "./webhook-endpoints.controller.js";
import { WebhookEndpointsService } from "./webhook-endpoints.service.js";

@Module({
  controllers: [WebhookEndpointsController, WebhookDeliveriesController],
  providers: [WebhookEndpointsService, WebhookDeliveriesService],
})
export class WebhooksModule {}
