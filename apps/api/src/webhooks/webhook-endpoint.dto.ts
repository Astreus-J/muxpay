import {
  createdWebhookEndpointSchema,
  createWebhookEndpointSchema,
  rotatedWebhookEndpointSchema,
  webhookEndpointListSchema,
  webhookEndpointSchema,
} from "@muxpay/shared";
import type { CreatedWebhookEndpoint, RotatedWebhookEndpoint, WebhookEndpoint } from "@muxpay/shared";
import { createZodDto } from "nestjs-zod";

export { createdWebhookEndpointSchema, createWebhookEndpointSchema, rotatedWebhookEndpointSchema, webhookEndpointListSchema, webhookEndpointSchema };
export type WebhookEndpointView = WebhookEndpoint;
export type CreatedWebhookEndpointView = CreatedWebhookEndpoint;
/** Returned once, by rotation: the new secret, with when the old one stops being signed. */
export type RotatedWebhookEndpointView = RotatedWebhookEndpoint;

export class CreateWebhookEndpointDto extends createZodDto(createWebhookEndpointSchema) {}
export class WebhookEndpointDto extends createZodDto(webhookEndpointSchema) {}
export class CreatedWebhookEndpointDto extends createZodDto(createdWebhookEndpointSchema) {}
export class RotatedWebhookEndpointDto extends createZodDto(rotatedWebhookEndpointSchema) {}
export class WebhookEndpointListDto extends createZodDto(webhookEndpointListSchema) {}
