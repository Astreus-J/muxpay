import { SetMetadata, type CustomDecorator } from "@nestjs/common";
import type { AppConfig } from "../common/config.js";

export const RATE_LIMIT_STORE = Symbol("RATE_LIMIT_STORE");
export const STRICT_RATE_LIMIT = "muxpay:strict-rate-limit";
export const SKIP_IP_RATE_LIMIT = "muxpay:skip-ip-rate-limit";
export const RATE_LIMIT_WINDOW_MS = 60_000;

/** Key and endpoint management: a stricter per-key limit, and requests are refused when Redis is down. */
export const StrictRateLimit = (): CustomDecorator => SetMetadata(STRICT_RATE_LIMIT, true);

/** Orchestrator and load balancer probes often share an address with real traffic: they are never charged to the IP limit. */
export const SkipIpRateLimit = (): CustomDecorator => SetMetadata(SKIP_IP_RATE_LIMIT, true);

/** Which counter a request is charged to and what happens when the store cannot be reached. */
export interface RateLimitPolicy {
  readonly bucket: string;
  readonly limit: number;
  /** Closed: refuse with 503 when the store fails. Open: let the request through. */
  readonly failClosed: boolean;
}

export const ipPolicy = (config: AppConfig, ip: string): RateLimitPolicy => ({ bucket: `ip:${ip}`, limit: config.RATE_LIMIT_IP_PER_MINUTE, failClosed: false });

export function keyPolicies(config: AppConfig, keyId: string, strict: boolean): RateLimitPolicy[] {
  const policies: RateLimitPolicy[] = [{ bucket: `key:${keyId}`, limit: config.RATE_LIMIT_KEY_PER_MINUTE, failClosed: strict }];
  if (strict) policies.push({ bucket: `strict:${keyId}`, limit: config.RATE_LIMIT_STRICT_PER_MINUTE, failClosed: true });
  return policies;
}

/** Whole seconds until the window resets, at least 1, as Retry-After wants. */
export const retryAfterSeconds = (resetMs: number): number => Math.max(1, Math.ceil(resetMs / 1000));
