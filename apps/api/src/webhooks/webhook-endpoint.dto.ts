import { WEBHOOK_EVENT_TYPES } from "@muxpay/shared";
import { createZodDto } from "nestjs-zod";
import { z } from "zod";
import { MAX_WEBHOOK_URL_LENGTH } from "./webhook-url.js";

const events = z
  .array(z.enum(WEBHOOK_EVENT_TYPES))
  .min(1)
  .refine((list) => new Set(list).size === list.length, { message: "Event types must not repeat." })
  .describe("Event types delivered to this endpoint.");

export const createWebhookEndpointSchema = z.object({
  url: z.string().min(1).max(MAX_WEBHOOK_URL_LENGTH).describe("HTTPS URL that receives the events."),
  events,
});

export class CreateWebhookEndpointDto extends createZodDto(createWebhookEndpointSchema) {}

export const webhookEndpointSchema = z.object({
  id: z.uuid(),
  url: z.string(),
  events: z.array(z.enum(WEBHOOK_EVENT_TYPES)),
  status: z.enum(["active", "disabled"]),
  createdAt: z.iso.datetime(),
  disabledAt: z.iso.datetime().nullable(),
});

export const createdWebhookEndpointSchema = webhookEndpointSchema.extend({
  secret: z.string().describe("Signing secret for this endpoint, shown only once at creation."),
});

export const rotatedWebhookEndpointSchema = webhookEndpointSchema.extend({
  secret: z.string().describe("New signing secret, shown only in this response."),
  previousSecretExpiresAt: z.iso.datetime().nullable().describe("When the previous secret stops being signed; null when the rotation had no overlap window."),
});

export const webhookEndpointListSchema = z.object({
  data: z.array(webhookEndpointSchema).describe("Endpoints of the caller's tenant, oldest first."),
});

export type WebhookEndpointView = z.infer<typeof webhookEndpointSchema>;

/** Returned once, by POST: the only time the signing secret leaves the server. */
export type CreatedWebhookEndpointView = z.infer<typeof createdWebhookEndpointSchema>;

/** Returned once, by rotation: the new secret, with when the old one stops being signed. */
export type RotatedWebhookEndpointView = z.infer<typeof rotatedWebhookEndpointSchema>;

export class WebhookEndpointDto extends createZodDto(webhookEndpointSchema) {}
export class CreatedWebhookEndpointDto extends createZodDto(createdWebhookEndpointSchema) {}
export class RotatedWebhookEndpointDto extends createZodDto(rotatedWebhookEndpointSchema) {}
export class WebhookEndpointListDto extends createZodDto(webhookEndpointListSchema) {}
