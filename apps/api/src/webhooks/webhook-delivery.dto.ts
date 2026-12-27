import { createZodDto } from "nestjs-zod";
import { z } from "zod";
import { pageOf, pageQuerySchema } from "../common/pagination.js";

export const webhookDeliveryStatusSchema = z.enum(["pending", "delivered", "failed"]);

/** One try at a delivery: what came back and how long it took. Response bodies are never stored or returned. */
export const webhookAttemptSchema = z.object({
  attemptNumber: z.number().int().min(1).describe("Attempt number of this delivery, from 1."),
  attemptedAt: z.iso.datetime().describe("When the attempt started."),
  statusCode: z.number().int().min(100).max(599).nullable().describe("HTTP status the endpoint answered with; null when there was no answer."),
  durationMs: z.number().int().min(0).describe("How long the attempt took, in milliseconds."),
  error: z.string().nullable().describe("Why the attempt failed; null for a 2xx. Never a response body."),
});

/** One event for one endpoint (W-05), with its attempt log. */
export const webhookDeliverySchema = z.object({
  id: z.uuid(),
  eventId: z.string().describe("Stable event id sent to the endpoint."),
  endpointId: z.uuid(),
  status: webhookDeliveryStatusSchema,
  attemptCount: z.number().int().min(0),
  lastStatusCode: z.number().int().min(100).max(599).nullable().describe("Status of the latest attempt; null when nothing answered."),
  lastError: z.string().nullable().describe("Why the latest attempt failed; null for a 2xx."),
  nextAttemptAt: z.iso.datetime().nullable().describe("When the next attempt is due while pending; null otherwise."),
  deliveredAt: z.iso.datetime().nullable().describe("When a 2xx was received; null otherwise."),
  createdAt: z.iso.datetime(),
  attempts: z.array(webhookAttemptSchema).describe("Every recorded attempt of this delivery, oldest first."),
});

/** Filters of `GET /v1/webhook-deliveries`, on top of `limit` and `cursor`. */
export const listWebhookDeliveriesQuerySchema = pageQuerySchema.extend({
  endpointId: z.uuid().optional().describe("Only deliveries to this webhook endpoint."),
  status: webhookDeliveryStatusSchema.optional().describe("Only deliveries in this state."),
});

export type WebhookAttemptView = z.infer<typeof webhookAttemptSchema>;
export type WebhookDeliveryView = z.infer<typeof webhookDeliverySchema>;
export type ListWebhookDeliveriesQuery = z.infer<typeof listWebhookDeliveriesQuerySchema>;

export class WebhookDeliveryDto extends createZodDto(webhookDeliverySchema) {}
export class WebhookDeliveryPageDto extends createZodDto(pageOf(webhookDeliverySchema)) {}
export class ListWebhookDeliveriesQueryDto extends createZodDto(listWebhookDeliveriesQuerySchema) {}
