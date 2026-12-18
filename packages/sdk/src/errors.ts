import type { ApiErrorCode, ProblemDetails } from "@muxpay/shared";

/**
 * Error hierarchy of the SDK (docs/architecture/sdk-architecture.md). Catch MuxPayError for any SDK
 * failure, a subclass for one kind, and switch on `code`, never on the message.
 *
 * MuxPayError
 * ├── MuxPayApiError: the API answered with an error status
 * │   ├── AuthenticationError 401, PermissionError 403, NotFoundError 404, ConflictError 409
 * │   ├── ValidationError (code validation_failed), RateLimitError 429 with retryAfter
 * ├── MuxPayConnectionError: network failure or timeout, no response
 * └── MuxPaySignatureError: webhook verification failure
 */
export class MuxPayError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** What the API sent back: the status, the problem body when it is one, and the request id. */
export interface ApiErrorResponse {
  readonly status: number;
  readonly problem?: ProblemDetails | undefined;
  readonly requestId?: string | undefined;
  /** Seconds from the Retry-After header, when present. */
  readonly retryAfter?: number | undefined;
}

/** The code the API uses for a status, for a response without a problem body (same map as the API). */
const CODE_BY_STATUS: ReadonlyMap<number, ApiErrorCode> = new Map<number, ApiErrorCode>([
  [400, "bad_request"],
  [401, "unauthorized"],
  [403, "forbidden"],
  [404, "not_found"],
  [409, "conflict"],
  [413, "payload_too_large"],
  [415, "unsupported_media_type"],
  [422, "validation_failed"],
  [429, "rate_limited"],
  [503, "service_unavailable"],
]);

function fallbackCode(status: number): ApiErrorCode {
  return CODE_BY_STATUS.get(status) ?? (status >= 500 ? "internal_error" : "bad_request");
}

export class MuxPayApiError extends MuxPayError {
  readonly status: number;
  readonly code: ApiErrorCode;
  readonly requestId: string | undefined;
  readonly problem: ProblemDetails | undefined;

  constructor(response: ApiErrorResponse) {
    const { status, problem } = response;
    super(problem?.detail ?? problem?.title ?? `The MuxPay API answered with status ${status}.`);
    this.status = status;
    this.code = problem?.code ?? fallbackCode(status);
    this.requestId = response.requestId ?? problem?.requestId;
    this.problem = problem;
  }
}

export class AuthenticationError extends MuxPayApiError {}
export class PermissionError extends MuxPayApiError {}
export class NotFoundError extends MuxPayApiError {}
export class ConflictError extends MuxPayApiError {}
export class ValidationError extends MuxPayApiError {}

export class RateLimitError extends MuxPayApiError {
  /** Seconds to wait before retrying, from Retry-After; undefined when the API did not say. */
  readonly retryAfter: number | undefined;

  constructor(response: ApiErrorResponse) {
    super(response);
    this.retryAfter = response.retryAfter;
  }
}

type ApiErrorClass = new (response: ApiErrorResponse) => MuxPayApiError;

const CLASS_BY_STATUS: ReadonlyMap<number, ApiErrorClass> = new Map<number, ApiErrorClass>([
  [401, AuthenticationError],
  [403, PermissionError],
  [404, NotFoundError],
  [409, ConflictError],
  [422, ValidationError],
  [429, RateLimitError],
]);

/** The most specific error for a response: `validation_failed` wins over the status. */
export function apiErrorFor(response: ApiErrorResponse): MuxPayApiError {
  if (response.problem?.code === "validation_failed") return new ValidationError(response);
  const ErrorClass = CLASS_BY_STATUS.get(response.status) ?? MuxPayApiError;
  return new ErrorClass(response);
}

/** No response arrived: the connection failed or the request timed out. */
export class MuxPayConnectionError extends MuxPayError {
  readonly timedOut: boolean;

  constructor(message: string, options: ErrorOptions & { readonly timedOut?: boolean } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.timedOut = options.timedOut ?? false;
  }
}

export type SignatureErrorCode = "raw_body_required" | "invalid_secret" | "malformed_header" | "timestamp_out_of_tolerance" | "no_matching_signature";

/** A webhook did not verify. The message never contains the body, secret or signatures. */
export class MuxPaySignatureError extends MuxPayError {
  readonly code: SignatureErrorCode;

  constructor(code: SignatureErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}
