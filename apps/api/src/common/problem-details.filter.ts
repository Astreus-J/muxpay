import { STATUS_CODES, type ServerResponse } from "node:http";
import { Catch, HttpException, type ArgumentsHost, type ExceptionFilter } from "@nestjs/common";
import { ZodValidationException } from "nestjs-zod";
import type { Logger } from "pino";
import { Prisma } from "../generated/prisma/client.js";
import { AppException, ErrorCode, problemTypeFor, type ProblemDetails } from "./errors.js";
import { currentRequestId } from "./request-context.js";

const CODE_BY_STATUS: Record<number, ErrorCode> = {
  400: ErrorCode.BadRequest,
  401: ErrorCode.Unauthorized,
  403: ErrorCode.Forbidden,
  404: ErrorCode.NotFound,
  409: ErrorCode.Conflict,
  413: ErrorCode.PayloadTooLarge,
  415: ErrorCode.UnsupportedMediaType,
  429: ErrorCode.RateLimited,
  503: ErrorCode.ServiceUnavailable,
};

const GENERIC_SERVER_DETAIL = "An unexpected error occurred.";

interface ZodIssueLike {
  path?: unknown;
  code?: unknown;
  message?: unknown;
}

function zodIssues(exception: ZodValidationException): NonNullable<ProblemDetails["errors"]> {
  const error = exception.getZodError() as { issues?: ZodIssueLike[] } | undefined;
  return (error?.issues ?? []).map((issue) => ({
    path: Array.isArray(issue.path) ? issue.path.map(String).join(".") : "",
    code: typeof issue.code === "string" ? issue.code : "invalid",
    message: typeof issue.message === "string" ? issue.message : "Invalid value",
  }));
}

function httpDetail(exception: HttpException): string {
  const body = exception.getResponse();
  if (typeof body === "string") return body;
  const message = (body as { message?: unknown }).message;
  if (Array.isArray(message)) return message.map(String).join("; ");
  return typeof message === "string" ? message : exception.message;
}

/**
 * Turns every error into RFC 9457 `application/problem+json`. Client errors keep a
 * useful `detail`; anything that is a server fault (5xx, unknown errors) gets a
 * generic one, and the real error with its stack goes to the log only.
 */
@Catch()
export class ProblemDetailsFilter implements ExceptionFilter {
  constructor(private readonly logger: Logger) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    if (host.getType() !== "http") throw exception;
    const response = host.switchToHttp().getResponse<ServerResponse>();
    const problem = this.toProblem(exception);

    if (problem.status >= 500) {
      this.logger.error({ err: exception, status: problem.status, code: problem.code }, "request failed");
    } else {
      this.logger.warn({ status: problem.status, code: problem.code }, "request rejected");
    }

    if (response.headersSent) {
      response.end();
      return;
    }
    response.statusCode = problem.status;
    response.setHeader("Content-Type", "application/problem+json; charset=utf-8");
    if (problem.status === 401) response.setHeader("WWW-Authenticate", 'Bearer realm="muxpay"');
    response.end(JSON.stringify(problem));
  }

  private toProblem(exception: unknown): ProblemDetails {
    const requestId = currentRequestId();
    const base = (status: number, code: ErrorCode, detail: string | undefined): ProblemDetails => ({
      type: problemTypeFor(code),
      title: STATUS_CODES[status] ?? "Error",
      status,
      ...(detail === undefined ? {} : { detail }),
      code,
      ...(requestId === undefined ? {} : { requestId }),
    });

    if (exception instanceof ZodValidationException) {
      return { ...base(400, ErrorCode.ValidationFailed, "The request did not match the expected shape."), errors: zodIssues(exception) };
    }
    if (exception instanceof Prisma.PrismaClientKnownRequestError) {
      // Messages and meta of database errors can contain table names and values: never echoed.
      if (exception.code === "P2002" || exception.code === "P2003") {
        return base(409, ErrorCode.Conflict, "The request conflicts with existing data.");
      }
      if (exception.code === "P2025") return base(404, ErrorCode.NotFound, "The requested resource was not found.");
    }
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      if (status >= 500) return base(status, CODE_BY_STATUS[status] ?? ErrorCode.InternalError, GENERIC_SERVER_DETAIL);
      const code = exception instanceof AppException ? exception.code : (CODE_BY_STATUS[status] ?? ErrorCode.BadRequest);
      return base(status, code, httpDetail(exception));
    }
    return base(500, ErrorCode.InternalError, GENERIC_SERVER_DETAIL);
  }
}
