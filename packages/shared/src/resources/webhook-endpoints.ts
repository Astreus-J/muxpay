import { z } from "zod";
import { WEBHOOK_EVENT_TYPES } from "../webhooks/schemas.js";

/** Matches the database CHECK and webhook-url.ts. */
const MAX_WEBHOOK_URL_LENGTH = 2048;

const events = z
  .array(z.enum(WEBHOOK_EVENT_TYPES))
  .min(1)
  .refine((list) => new Set(list).size === list.length, { message: "Event types must not repeat." })
  .describe("Event types delivered to this endpoint.");

export const createWebhookEndpointSchema = z.object({
  url: z.string().min(1).max(MAX_WEBHOOK_URL_LENGTH).describe("HTTPS URL that receives the events."),
  events,
});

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

export type WebhookEndpointStatus = z.infer<typeof webhookEndpointSchema>["status"];
export type WebhookEndpoint = z.infer<typeof webhookEndpointSchema>;
export type RotatedWebhookEndpoint = z.infer<typeof rotatedWebhookEndpointSchema>;
export type CreatedWebhookEndpoint = z.infer<typeof createdWebhookEndpointSchema>;
export type CreateWebhookEndpointInput = z.infer<typeof createWebhookEndpointSchema>;
export type WebhookEndpointList = z.infer<typeof webhookEndpointListSchema>;
