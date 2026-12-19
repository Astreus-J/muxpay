import { retryDelayMs } from "./retry-schedule.js";
import type { WebhookResponse } from "./safe-http.js";

/** What an attempt leads to. */
export type AttemptOutcome =
  /** Any 2xx: done. */
  | { kind: "delivered" }
  /** 410 Gone: the receiver says the endpoint no longer exists. The endpoint is disabled and the delivery is not retried. */
  | { kind: "gone"; error: string }
  /** Anything else, with attempts left: try again after `delayMs`. */
  | { kind: "retry"; delayMs: number; error: string }
  /** Anything else, with none left. */
  | { kind: "failed"; error: string };

/** Short and safe to show the tenant: a status or a reason, never the response body. */
export function describeResponse(response: WebhookResponse): string {
  if (response.kind === "failure") return response.message;
  if (response.status >= 300 && response.status < 400) return `HTTP ${response.status}: redirects are not followed`;
  return `HTTP ${response.status}`;
}

/**
 * Decides what the answer to attempt number `attemptNumber` (from 1) means. Success is a 2xx and nothing else: a 3xx is
 * not followed and counts as a failure, and so does every error before an answer.
 */
export function decideOutcome(response: WebhookResponse, attemptNumber: number, random: () => number = Math.random): AttemptOutcome {
  if (response.kind === "response") {
    if (response.status >= 200 && response.status < 300) return { kind: "delivered" };
    if (response.status === 410) return { kind: "gone", error: "HTTP 410: the endpoint says it is gone, so it was disabled" };
  }
  const error = describeResponse(response);
  const delayMs = retryDelayMs(attemptNumber, random);
  return delayMs === null ? { kind: "failed", error } : { kind: "retry", delayMs, error };
}
