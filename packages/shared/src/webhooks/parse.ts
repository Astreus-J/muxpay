import type { ZodError } from "zod";
import { WEBHOOK_EVENT_TYPES, WebhookEventSchema, type WebhookEvent, type WebhookEventType } from "./schemas.js";

/** Thrown when a webhook payload is not JSON or does not match a supported event schema. */
export class WebhookEventParseError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "WebhookEventParseError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isWebhookEventType(value: string): value is WebhookEventType {
  return (WEBHOOK_EVENT_TYPES as readonly string[]).includes(value);
}

/** Longest event type echoed in an error, so a hostile body cannot flood the logs. */
const MAX_ECHOED_TYPE_LENGTH = 64;

function describeType(type: string): string {
  const shown = type.length > MAX_ECHOED_TYPE_LENGTH ? `${type.slice(0, MAX_ECHOED_TYPE_LENGTH)}…` : type;
  return JSON.stringify(shown);
}

function formatIssues(error: ZodError): string {
  return error.issues.map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "(root)"}: ${issue.message}`).join("; ");
}

/**
 * Parses a raw JSON webhook body (or an already decoded value) into a typed event.
 * This is the helper SDK and worker consumers share: unknown event types are rejected
 * with an error naming the type and the supported catalog, and field failures list
 * their paths. The payload is never echoed back.
 */
export function parseWebhookEvent(input: unknown): WebhookEvent {
  let value: unknown = input;
  if (typeof input === "string") {
    try {
      value = JSON.parse(input) as unknown;
    } catch {
      // No cause: the JSON.parse message quotes part of the body.
      throw new WebhookEventParseError("Webhook event payload is not valid JSON.");
    }
  }

  if (isRecord(value) && typeof value.type === "string" && !isWebhookEventType(value.type)) {
    throw new WebhookEventParseError(`Unknown webhook event type ${describeType(value.type)}. Supported types: ${WEBHOOK_EVENT_TYPES.join(", ")}.`);
  }

  const result = WebhookEventSchema.safeParse(value);
  if (!result.success) {
    throw new WebhookEventParseError(`Invalid webhook event payload: ${formatIssues(result.error)}`, { cause: result.error });
  }
  return result.data;
}
