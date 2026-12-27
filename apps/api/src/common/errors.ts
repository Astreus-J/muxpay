import { HttpException } from "@nestjs/common";

/**
 * Stable machine-readable error codes (docs/api/README.md). Clients switch on these,
 * never on `title` or `detail`. They belong in `packages/shared` once that package
 * has a build step the API can consume; until then they live here.
 */
export const ErrorCode = {
  ValidationFailed: "validation_failed",
  BadRequest: "bad_request",
  Unauthorized: "unauthorized",
  Forbidden: "forbidden",
  NotFound: "not_found",
  Conflict: "conflict",
  PayloadTooLarge: "payload_too_large",
  UnsupportedMediaType: "unsupported_media_type",
  RateLimited: "rate_limited",
  IdempotencyKeyReuse: "idempotency_key_reuse",
  VaultNotVerified: "vault_not_verified",
  AssetNotSupported: "asset_not_supported",
  InternalError: "internal_error",
  ServiceUnavailable: "service_unavailable",
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

/** RFC 9457 problem details, plus the stable `code` and the request id. */
export interface ProblemDetails {
  type: string;
  title: string;
  status: number;
  detail?: string;
  code: ErrorCode;
  requestId?: string;
  errors?: { path: string; code: string; message: string }[];
}

/** Throw this from services for domain errors that have their own code. */
export class AppException extends HttpException {
  constructor(
    status: number,
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message, status);
  }
}

export const problemTypeFor = (code: ErrorCode): string => `urn:muxpay:problem:${code}`;
