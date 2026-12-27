import type { IncomingMessage, ServerResponse } from "node:http";
import { inspect } from "node:util";
import type { LoggerService } from "@nestjs/common";
import { pino, type DestinationStream, type Logger } from "pino";
import { requestContext } from "./request-context.js";

/**
 * Fields that must never reach a log line, wherever they appear one level down
 * (`req.headers.authorization`, `body.secret`, ...). The request logger below
 * already logs only method, path, status and duration; redaction is the second
 * line of defence for anything a developer logs later.
 */
export const REDACT_PATHS = [
  "authorization",
  "cookie",
  "password",
  "secret",
  "signingSecret",
  "apiKey",
  "*.authorization",
  "*.cookie",
  "*.password",
  "*.secret",
  "*.signingSecret",
  "*.apiKey",
  '*["x-api-key"]',
  "*.headers.authorization",
  "*.headers.cookie",
  '*.headers["x-api-key"]',
];

export function createLogger(level: string, destination?: DestinationStream): Logger {
  const options = {
    level,
    redact: { paths: REDACT_PATHS, censor: "[REDACTED]" },
    mixin: () => {
      const store = requestContext.getStore();
      if (store === undefined) return {};
      return {
        requestId: store.requestId,
        ...(store.keyId === undefined ? {} : { keyId: store.keyId }),
        ...(store.tenantId === undefined ? {} : { tenantId: store.tenantId }),
      };
    },
  };
  return destination === undefined ? pino(options) : pino(options, destination);
}

type Level = "fatal" | "error" | "warn" | "info" | "debug" | "trace";

/** Routes Nest's own logger through pino so framework logs are structured too. */
export class PinoLoggerService implements LoggerService {
  constructor(private readonly logger: Logger) {}

  log(message: unknown, ...rest: unknown[]): void {
    this.write("info", message, rest);
  }
  error(message: unknown, ...rest: unknown[]): void {
    this.write("error", message, rest);
  }
  warn(message: unknown, ...rest: unknown[]): void {
    this.write("warn", message, rest);
  }
  debug(message: unknown, ...rest: unknown[]): void {
    this.write("debug", message, rest);
  }
  verbose(message: unknown, ...rest: unknown[]): void {
    this.write("trace", message, rest);
  }
  fatal(message: unknown, ...rest: unknown[]): void {
    this.write("fatal", message, rest);
  }

  private write(level: Level, message: unknown, rest: unknown[]): void {
    const last = rest.at(-1);
    const context = typeof last === "string" ? last : undefined;
    const extra = context === undefined ? rest : rest.slice(0, -1);
    const stack = level === "error" && typeof extra[0] === "string" ? extra[0] : undefined;
    const bindings = {
      ...(context === undefined ? {} : { context }),
      ...(stack === undefined ? {} : { stack }),
    };
    if (message instanceof Error) {
      this.logger[level]({ ...bindings, err: message }, message.message);
      return;
    }
    this.logger[level](bindings, typeof message === "string" ? message : inspect(message));
  }
}

/** One structured line per finished request. Never logs headers, query string or body. */
export function createRequestLogging(logger: Logger) {
  return (req: IncomingMessage, res: ServerResponse, next: () => void): void => {
    const started = process.hrtime.bigint();
    // Captured now, inside the request context: the store is mutated later by the auth guard.
    const principal = requestContext.getStore();
    res.on("finish", () => {
      const path = (req.url ?? "").split("?")[0];
      const durationMs = Math.round(Number(process.hrtime.bigint() - started) / 1e5) / 10;
      const line = {
        requestId: res.getHeader("x-request-id"),
        ...(principal?.keyId === undefined ? {} : { keyId: principal.keyId }),
        ...(principal?.tenantId === undefined ? {} : { tenantId: principal.tenantId }),
        req: { method: req.method, path },
        res: { statusCode: res.statusCode },
        durationMs,
      };
      const isProbe = path?.startsWith("/health/") === true;
      if (isProbe) logger.debug(line, "request completed");
      else logger.info(line, "request completed");
    });
    next();
  };
}
