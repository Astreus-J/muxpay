import { type CanActivate, type ExecutionContext, Inject, Injectable } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { ServerResponse } from "node:http";
import type { Logger } from "pino";
import type { AuthenticatedRequest } from "../auth/decorators.js";
import type { AppConfig } from "../common/config.js";
import { AppException, ErrorCode } from "../common/errors.js";
import { APP_CONFIG, LOGGER } from "../common/tokens.js";
import {
  ipPolicy,
  keyPolicies,
  RATE_LIMIT_STORE,
  RATE_LIMIT_WINDOW_MS,
  retryAfterSeconds,
  SKIP_IP_RATE_LIMIT,
  STRICT_RATE_LIMIT,
  type RateLimitPolicy,
} from "./rate-limit.js";
import type { RateLimitStore } from "./rate-limit.store.js";

const UNKNOWN_IP = "unknown";

abstract class RateLimitGuardBase implements CanActivate {
  constructor(
    protected readonly store: RateLimitStore,
    protected readonly config: AppConfig,
    private readonly logger: Logger,
  ) {}

  abstract canActivate(context: ExecutionContext): Promise<boolean>;

  /** Charges the request to each policy in order; the first one over its limit answers 429. */
  protected async enforce(context: ExecutionContext, policies: readonly RateLimitPolicy[]): Promise<void> {
    for (const policy of policies) {
      let hit;
      try {
        hit = await this.store.hit(policy.bucket, RATE_LIMIT_WINDOW_MS);
      } catch (err) {
        // Never log the bucket: it holds the client IP or key id.
        this.logger.warn({ err, failClosed: policy.failClosed }, "rate limit store unavailable");
        if (policy.failClosed) throw new AppException(503, ErrorCode.ServiceUnavailable, "Rate limiting is unavailable; try again shortly.");
        continue;
      }
      if (hit.count > policy.limit) {
        context
          .switchToHttp()
          .getResponse<ServerResponse>()
          .setHeader("Retry-After", String(retryAfterSeconds(hit.resetMs)));
        throw new AppException(429, ErrorCode.RateLimited, "Too many requests.");
      }
    }
  }
}

/** Runs before authentication, so unauthenticated and bad-key traffic is bounded too. */
@Injectable()
export class IpRateLimitGuard extends RateLimitGuardBase {
  constructor(
    @Inject(RATE_LIMIT_STORE) store: RateLimitStore,
    @Inject(APP_CONFIG) config: AppConfig,
    @Inject(LOGGER) logger: Logger,
    @Inject(Reflector) private readonly reflector: Reflector,
  ) {
    super(store, config, logger);
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== "http") return true;
    if (this.reflector.getAllAndOverride<boolean | undefined>(SKIP_IP_RATE_LIMIT, [context.getHandler(), context.getClass()]) === true) return true;
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    await this.enforce(context, [ipPolicy(this.config, request.socket.remoteAddress ?? UNKNOWN_IP)]);
    return true;
  }
}

/** Runs after authentication: per API key, plus the strict profile on management routes. */
@Injectable()
export class KeyRateLimitGuard extends RateLimitGuardBase {
  constructor(
    @Inject(RATE_LIMIT_STORE) store: RateLimitStore,
    @Inject(APP_CONFIG) config: AppConfig,
    @Inject(LOGGER) logger: Logger,
    @Inject(Reflector) private readonly reflector: Reflector,
  ) {
    super(store, config, logger);
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== "http") return true;
    const tenant = context.switchToHttp().getRequest<AuthenticatedRequest>().tenantContext;
    // Public routes have no key; the IP limit already covered them.
    if (tenant === undefined) return true;
    const strict = this.reflector.getAllAndOverride<boolean | undefined>(STRICT_RATE_LIMIT, [context.getHandler(), context.getClass()]) === true;
    await this.enforce(context, keyPolicies(this.config, tenant.keyId, strict));
    return true;
  }
}
