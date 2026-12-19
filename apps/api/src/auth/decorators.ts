import { createParamDecorator, SetMetadata, type CustomDecorator, type ExecutionContext } from "@nestjs/common";
import type { IncomingMessage } from "node:http";
import { AppException, ErrorCode } from "../common/errors.js";
import type { Scope, TenantContext } from "./tenant-context.js";

export const IS_PUBLIC = "muxpay:public";
export const REQUIRED_SCOPE = "muxpay:scope";

/** Opt a route out of API key authentication. Everything else requires a key. */
export const Public = (): CustomDecorator => SetMetadata(IS_PUBLIC, true);

/** Require an extra scope on top of the one implied by the HTTP method (read for GET, write otherwise). */
export const RequireScope = (scope: Scope): CustomDecorator => SetMetadata(REQUIRED_SCOPE, scope);

export type AuthenticatedRequest = IncomingMessage & { tenantContext?: TenantContext };

/** Injects the TenantContext resolved by the guard. */
export const Tenant = createParamDecorator((_data: unknown, context: ExecutionContext): TenantContext => {
  const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
  if (request.tenantContext === undefined) {
    // Reaching a handler that asks for a tenant without the guard having run is a wiring bug.
    throw new AppException(500, ErrorCode.InternalError, "Missing tenant context.");
  }
  return request.tenantContext;
});

/** The address the request came from, as the server saw it (the same one the IP rate limit counts). */
export const ClientIp = createParamDecorator((_data: unknown, context: ExecutionContext): string | null => {
  return context.switchToHttp().getRequest<AuthenticatedRequest>().socket.remoteAddress ?? null;
});
