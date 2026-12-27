/**
 * Stable machine-readable error codes of the HTTP API (docs/api/README.md). Clients switch on
 * these, never on `title` or `detail`. The API's ErrorCode must list exactly these values; a test
 * in apps/api checks it.
 */
export const API_ERROR_CODES = [
  "validation_failed",
  "bad_request",
  "unauthorized",
  "forbidden",
  "not_found",
  "conflict",
  "payload_too_large",
  "unsupported_media_type",
  "rate_limited",
  "idempotency_key_reuse",
  "vault_not_verified",
  "asset_not_supported",
  "internal_error",
  "service_unavailable",
] as const;

export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

/** One field error inside a `validation_failed` problem. */
export interface ProblemFieldError {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

/** RFC 9457 problem details as the API sends them, plus the stable `code` and the request id. */
export interface ProblemDetails {
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly detail?: string;
  readonly code: ApiErrorCode;
  readonly requestId?: string;
  readonly errors?: readonly ProblemFieldError[];
}

/** Whether a value is one of the API's error codes. */
export function isApiErrorCode(value: unknown): value is ApiErrorCode {
  return typeof value === "string" && (API_ERROR_CODES as readonly string[]).includes(value);
}
