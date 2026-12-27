import { AuthenticationError, MuxPayApiError, MuxPayConnectionError, MuxPayError, PermissionError, RateLimitError } from "@muxpay/sdk";

/**
 * Like `dashboardErrorMessage`, for the Settings actions: a refusal there is about what the key may change, not about reading.
 * A rate limit says how long to wait, because management routes allow 10 calls a minute.
 */
export function managementErrorMessage(error: unknown): string {
  if (error instanceof PermissionError) return "This key cannot do that. Managing webhook endpoints and API keys needs the read, write and admin scopes.";
  if (error instanceof RateLimitError) return "Management calls are limited to 10 a minute per key. Wait a minute and try again.";
  return dashboardErrorMessage(error);
}

/** Turns SDK failures into concise text for the connection form; never includes the API key. */
export function dashboardErrorMessage(error: unknown): string {
  if (error instanceof AuthenticationError) return "The API rejected this key. Check the key and try again.";
  if (error instanceof PermissionError) return "This key is not allowed to read the dashboard data. Use a read-scoped key.";
  if (error instanceof RateLimitError) return "The API is rate limiting requests. Wait a moment and try again.";
  if (error instanceof MuxPayConnectionError) {
    return error.timedOut
      ? "The API did not answer in time. Check that it is running and try again."
      : "Could not reach the API. Check that it is running and try again.";
  }
  if (error instanceof MuxPayApiError) return error.problem?.detail ?? `The API answered with status ${error.status}.`;
  if (error instanceof MuxPayError) return error.message;
  return "Something went wrong while connecting. Try again.";
}
