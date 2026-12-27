import { type CanActivate, type ExecutionContext, Inject, Injectable } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { AppException, ErrorCode } from "../common/errors.js";
import { setRequestPrincipal } from "../common/request-context.js";
import { ApiKeyService } from "./api-key.service.js";
import { IS_PUBLIC, REQUIRED_SCOPE, type AuthenticatedRequest } from "./decorators.js";
import type { Scope } from "./tenant-context.js";

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Global guard: every HTTP route requires a valid API key unless it is marked @Public().
 * Registered with APP_GUARD, so a new controller is protected by default.
 */
@Injectable()
export class ApiKeyGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(ApiKeyService) private readonly keys: ApiKeyService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== "http") return true;
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean | undefined>(IS_PUBLIC, targets) === true) return true;

    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const tenant = await this.keys.authenticate(request.headers.authorization);

    const required: Scope[] = [READ_METHODS.has(request.method ?? "") ? "read" : "write"];
    const extra = this.reflector.getAllAndOverride<Scope | undefined>(REQUIRED_SCOPE, targets);
    if (extra !== undefined) required.push(extra);
    if (!required.every((scope) => tenant.scopes.includes(scope))) {
      throw new AppException(403, ErrorCode.Forbidden, "The API key lacks the required scope.");
    }

    request.tenantContext = tenant;
    setRequestPrincipal({ keyId: tenant.keyId, tenantId: tenant.tenantId });
    return true;
  }
}
