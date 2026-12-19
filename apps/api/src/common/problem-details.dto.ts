import { API_ERROR_CODES } from "@muxpay/shared";
import { createZodDto } from "nestjs-zod";
import { z } from "zod";

export const problemFieldErrorSchema = z.object({
  path: z.string().describe("Path of the invalid field."),
  code: z.string().describe("Validation issue code."),
  message: z.string().describe("What is wrong with the field."),
});

/** RFC 9457 problem details, plus the stable code and the request id the API returns. */
export const problemDetailsSchema = z.object({
  type: z.string().describe("Problem type URI, `urn:muxpay:problem:<code>`."),
  title: z.string().describe("Short HTTP status title."),
  status: z.number().int().describe("HTTP status code."),
  detail: z.string().optional().describe("Human-readable explanation for client errors."),
  code: z.enum(API_ERROR_CODES).describe("Stable machine-readable error code."),
  requestId: z.string().optional().describe("Request id, also returned in X-Request-Id."),
  errors: z.array(problemFieldErrorSchema).optional().describe("Per-field errors of `validation_failed`."),
});

export class ProblemDetailsDto extends createZodDto(problemDetailsSchema) {}
