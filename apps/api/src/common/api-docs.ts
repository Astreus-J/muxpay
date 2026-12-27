import { applyDecorators } from "@nestjs/common";
import { ApiHeader, ApiResponse, type ApiResponseOptions } from "@nestjs/swagger";

type ResponseHeaders = NonNullable<ApiResponseOptions["headers"]>;

const PROBLEM_DETAILS_REF = { $ref: "#/components/schemas/ProblemDetailsDto" };

const REQUEST_ID_HEADER: ResponseHeaders = {
  "X-Request-Id": {
    description: "Request id, echoed when the client sent a well-formed one or generated otherwise.",
    schema: { type: "string" },
  },
};

export const IDEMPOTENT_REPLAYED_HEADER: ResponseHeaders = {
  "Idempotent-Replayed": {
    description: "Present with value `true` when the response was replayed for a stored Idempotency-Key.",
    schema: { type: "string", enum: ["true"] },
  },
};

/** Success-response headers: the request id, plus any route-specific header. */
export function responseHeaders(extra: ResponseHeaders = {}): ResponseHeaders {
  return { ...REQUEST_ID_HEADER, ...extra };
}

export interface ProblemResponseOptions {
  readonly description: string;
  readonly headers?: ResponseHeaders;
}

/** An RFC 9457 `application/problem+json` response documented with the shared ProblemDetails schema. */
export function ApiProblemResponse(status: number, options: ProblemResponseOptions): MethodDecorator & ClassDecorator {
  return ApiResponse({
    status,
    description: options.description,
    content: { "application/problem+json": { schema: PROBLEM_DETAILS_REF } },
    headers: responseHeaders(options.headers),
  });
}

/** Every authenticated endpoint can answer these problems before reaching its handler. */
export function ApiCommonErrors(): MethodDecorator & ClassDecorator {
  return applyDecorators(
    ApiProblemResponse(400, {
      description: "The request is invalid: `validation_failed` (bad body, query, path or header) or `bad_request` (malformed JSON or invalid cursor).",
    }),
    ApiProblemResponse(401, {
      description: "The API key is missing, malformed, unknown, revoked or expired (`unauthorized`).",
      headers: {
        "WWW-Authenticate": {
          description: "Bearer challenge sent with every 401.",
          schema: { type: "string" },
        },
      },
    }),
    ApiProblemResponse(403, {
      description: "The API key lacks the required scope or the tenant is suspended (`forbidden`).",
    }),
    ApiProblemResponse(429, {
      description: "The rate limit was exceeded (`rate_limited`).",
      headers: {
        "Retry-After": {
          description: "Whole seconds until the rate-limit window resets.",
          schema: { type: "integer", minimum: 1 },
        },
      },
    }),
    ApiProblemResponse(500, {
      description: "Unexpected error (`internal_error`). Details are logged and never returned.",
    }),
  );
}

export function ApiNotFoundProblem(description = "The resource does not exist or belongs to another tenant (`not_found`)."): MethodDecorator & ClassDecorator {
  return ApiProblemResponse(404, { description });
}

export function ApiConflictProblem(
  description = "The request conflicts with existing data or with an in-flight request using the same Idempotency-Key (`conflict`).",
): MethodDecorator & ClassDecorator {
  return ApiProblemResponse(409, { description });
}

export function ApiUnprocessableProblem(
  description = "The Idempotency-Key was already used with another method, target or body (`idempotency_key_reuse`).",
): MethodDecorator & ClassDecorator {
  return ApiProblemResponse(422, { description });
}

export function ApiServiceUnavailableProblem(
  description = "A dependency required by this route is unavailable (`service_unavailable`).",
): MethodDecorator & ClassDecorator {
  return ApiProblemResponse(503, { description });
}

/** Optional `Idempotency-Key` request header for a mutation that stores and replays responses. */
export function ApiIdempotencyKey(
  description = "Optional key of 1 to 255 visible ASCII characters. The first successful response is stored for 24 hours and replayed for the same method, target and body; a different request with the same key answers 422. Replays carry `Idempotent-Replayed: true`.",
): MethodDecorator & ClassDecorator {
  return ApiHeader({
    name: "Idempotency-Key",
    required: false,
    description,
    schema: { type: "string", minLength: 1, maxLength: 255, pattern: "^[!-~]{1,255}$" },
  });
}
