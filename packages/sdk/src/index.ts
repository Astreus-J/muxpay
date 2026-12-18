/**
 * @muxpay/sdk entry point. No runtime dependencies (ADR-0009): the types below come from
 * @muxpay/shared and are erased at build time.
 */
export {
  apiErrorFor,
  AuthenticationError,
  ConflictError,
  MuxPayApiError,
  MuxPayConnectionError,
  MuxPayError,
  MuxPaySignatureError,
  NotFoundError,
  PermissionError,
  RateLimitError,
  ValidationError,
} from "./errors.js";
export type { ApiErrorResponse, SignatureErrorCode } from "./errors.js";
export type {
  ApiErrorCode,
  PaymentConfirmedData,
  PaymentConfirmedEvent,
  PaymentUnattributedData,
  PaymentUnattributedEvent,
  ProblemDetails,
  ProblemFieldError,
  ReconciliationMismatchCause,
  ReconciliationMismatchData,
  ReconciliationMismatchEvent,
  WebhookEvent,
  WebhookEventType,
} from "@muxpay/shared";
