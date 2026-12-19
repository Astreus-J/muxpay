import type { ServerResponse } from "node:http";
import { CallHandler, type ExecutionContext, Inject, Injectable, type NestInterceptor } from "@nestjs/common";
import { HTTP_CODE_METADATA } from "@nestjs/common/constants.js";
import { Reflector } from "@nestjs/core";
import { from, type Observable, of, throwError } from "rxjs";
import { catchError, mergeMap } from "rxjs/operators";
import type { AuthenticatedRequest } from "../auth/decorators.js";
import { AppException, ErrorCode } from "../common/errors.js";
import { IDEMPOTENCY_UNSUPPORTED } from "./idempotency.decorators.js";
import { IdempotencyService } from "./idempotency.service.js";
import { requestHash } from "./request-hash.js";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
/** Visible ASCII only: the key is echoed in logs and compared as is. */
const VALID_KEY = /^[\x21-\x7e]{1,255}$/;

/**
 * Replays the stored response of a mutating request that carries an `Idempotency-Key`, and stores the response of
 * the first one. Runs after the API key guard, so the key is always scoped to the caller's tenant. A request without
 * the header, a safe method or a public route passes through untouched.
 */
@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  constructor(
    @Inject(IdempotencyService) private readonly idempotency: IdempotencyService,
    @Inject(Reflector) private readonly reflector: Reflector,
  ) {}

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    if (context.getType() !== "http") return next.handle();
    const http = context.switchToHttp();
    const request = http.getRequest<AuthenticatedRequest & { method: string; originalUrl: string; body?: unknown }>();
    const header = request.headers["idempotency-key"];
    const tenant = request.tenantContext;
    if (header === undefined || tenant === undefined || SAFE_METHODS.has(request.method)) return next.handle();

    if (this.reflector.get<boolean | undefined>(IDEMPOTENCY_UNSUPPORTED, context.getHandler()) === true) {
      throw new AppException(
        400,
        ErrorCode.ValidationFailed,
        "Idempotency-Key is not supported on this route: its response carries a secret that is shown only once.",
      );
    }
    const key = parseKey(header);
    const hash = requestHash(request.method, request.originalUrl, request.body);
    const claim = await this.idempotency.begin(tenant, key, hash);
    if (claim.kind === "replay") {
      http.getResponse<ServerResponse>().setHeader("Idempotent-Replayed", "true");
      return of(claim.body ?? undefined);
    }

    const status = this.reflector.get<number | undefined>(HTTP_CODE_METADATA, context.getHandler()) ?? (request.method === "POST" ? 201 : 200);
    return next.handle().pipe(
      mergeMap((body: unknown) => from(this.idempotency.complete(tenant, key, status, body)).pipe(mergeMap(() => of(body)))),
      catchError((error: unknown) => from(this.idempotency.release(tenant, key)).pipe(mergeMap(() => throwError(() => error)))),
    );
  }
}

function parseKey(header: string | string[]): string {
  if (typeof header !== "string" || !VALID_KEY.test(header)) {
    throw new AppException(400, ErrorCode.ValidationFailed, "Idempotency-Key must be one value of 1 to 255 visible ASCII characters.");
  }
  return header;
}
