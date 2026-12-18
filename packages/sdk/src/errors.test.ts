import { API_ERROR_CODES, type ProblemDetails } from "@muxpay/shared";
import { describe, expect, it } from "vitest";
import * as entry from "./index.js";
import {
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

const problem = (status: number, code: ProblemDetails["code"], extra: Partial<ProblemDetails> = {}): ProblemDetails => ({
  type: `urn:muxpay:problem:${code}`,
  title: "Problem title",
  status,
  code,
  ...extra,
});

describe("entry point", () => {
  it("exports every error class and the factory", () => {
    expect(entry).toMatchObject({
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
    });
  });
});

describe("apiErrorFor", () => {
  it.each([
    [401, AuthenticationError, "unauthorized"],
    [403, PermissionError, "forbidden"],
    [404, NotFoundError, "not_found"],
    [409, ConflictError, "conflict"],
    [422, ValidationError, "validation_failed"],
    [429, RateLimitError, "rate_limited"],
  ] as const)("maps %i to %o with the API's code when there is no body", (status, ErrorClass, code) => {
    const error = apiErrorFor({ status });
    expect(error).toBeInstanceOf(ErrorClass);
    expect(error).toBeInstanceOf(MuxPayApiError);
    expect(error).toBeInstanceOf(MuxPayError);
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe(ErrorClass.name);
    expect(error.status).toBe(status);
    expect(error.code).toBe(code);
  });

  it.each([
    [400, "bad_request"],
    [413, "payload_too_large"],
    [415, "unsupported_media_type"],
    [418, "bad_request"],
    [500, "internal_error"],
    [502, "internal_error"],
    [503, "service_unavailable"],
  ] as const)("keeps %i a plain MuxPayApiError with code %s", (status, code) => {
    const error = apiErrorFor({ status });
    expect(error.constructor).toBe(MuxPayApiError);
    expect(error.name).toBe("MuxPayApiError");
    expect(error.code).toBe(code);
    expect(error.message).toBe(`The MuxPay API answered with status ${status}.`);
  });

  it("treats validation_failed as a ValidationError whatever the status", () => {
    const error = apiErrorFor({ status: 400, problem: problem(400, "validation_failed") });
    expect(error).toBeInstanceOf(ValidationError);
    expect(error.code).toBe("validation_failed");
  });

  it("takes the code, message and request id from the problem body", () => {
    const body = problem(409, "idempotency_key_reuse", { detail: "Key reused with another body.", requestId: "req_body" });
    const error = apiErrorFor({ status: 409, problem: body });
    expect(error).toBeInstanceOf(ConflictError);
    expect(error.code).toBe("idempotency_key_reuse");
    expect(error.message).toBe("Key reused with another body.");
    expect(error.requestId).toBe("req_body");
    expect(error.problem).toBe(body);
  });

  it("prefers the request id from the response header, and falls back to the title", () => {
    const error = apiErrorFor({ status: 404, problem: problem(404, "not_found", { requestId: "req_body" }), requestId: "req_header" });
    expect(error.requestId).toBe("req_header");
    expect(error.message).toBe("Problem title");
  });

  it("carries Retry-After on RateLimitError only", () => {
    expect((apiErrorFor({ status: 429, retryAfter: 3 }) as RateLimitError).retryAfter).toBe(3);
    expect((apiErrorFor({ status: 429 }) as RateLimitError).retryAfter).toBeUndefined();
    expect(apiErrorFor({ status: 404, retryAfter: 3 })).not.toHaveProperty("retryAfter");
  });

  it("only produces codes the API publishes", () => {
    for (let status = 400; status < 600; status += 1) expect(API_ERROR_CODES).toContain(apiErrorFor({ status }).code);
  });
});

describe("MuxPayConnectionError", () => {
  it("keeps the cause and whether it was a timeout", () => {
    const cause = new TypeError("fetch failed");
    const error = new MuxPayConnectionError("Could not reach the API.", { cause, timedOut: true });
    expect(error).toBeInstanceOf(MuxPayError);
    expect(error.name).toBe("MuxPayConnectionError");
    expect(error.cause).toBe(cause);
    expect(error.timedOut).toBe(true);
    expect(new MuxPayConnectionError("x").timedOut).toBe(false);
    expect(new MuxPayConnectionError("x")).not.toHaveProperty("cause");
  });
});

describe("MuxPaySignatureError", () => {
  it("carries a stable code", () => {
    const error = new MuxPaySignatureError("timestamp_out_of_tolerance", "Too old.");
    expect(error).toBeInstanceOf(MuxPayError);
    expect(error.name).toBe("MuxPaySignatureError");
    expect(error.code).toBe("timestamp_out_of_tolerance");
  });
});
