import { createdWebhookEndpointSchema, createWebhookEndpointSchema, webhookEndpointListSchema, webhookEndpointSchema } from "@muxpay/shared";
import type { CreatedWebhookEndpoint, WebhookEndpoint } from "@muxpay/shared";
import { createZodDto } from "nestjs-zod";

export { createdWebhookEndpointSchema, createWebhookEndpointSchema, webhookEndpointListSchema, webhookEndpointSchema };
export type WebhookEndpointView = WebhookEndpoint;
export type CreatedWebhookEndpointView = CreatedWebhookEndpoint;

export class CreateWebhookEndpointDto extends createZodDto(createWebhookEndpointSchema) {}
export class WebhookEndpointDto extends createZodDto(webhookEndpointSchema) {}
export class CreatedWebhookEndpointDto extends createZodDto(createdWebhookEndpointSchema) {}
export class WebhookEndpointListDto extends createZodDto(webhookEndpointListSchema) {}
