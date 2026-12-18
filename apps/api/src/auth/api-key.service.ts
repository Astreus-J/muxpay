import { Inject, Injectable } from "@nestjs/common";
import type { Logger } from "pino";
import type { AppConfig } from "../common/config.js";
import { AppException, ErrorCode } from "../common/errors.js";
import { APP_CONFIG, LOGGER } from "../common/tokens.js";
import { PrismaService } from "../database/prisma.service.js";
import { hashApiKey, hashesEqual, parseBearerKey } from "./api-key.js";
import { SCOPES, type Scope, type TenantContext } from "./tenant-context.js";

export const CLOCK = Symbol("CLOCK");
export interface Clock {
  now(): Date;
}

/** last_used_at is written at most this often per key (docs/security/api-security.md). */
export const LAST_USED_INTERVAL_MS = 60_000;

const UNAUTHORIZED_DETAIL = "Invalid or missing API key.";
/** Compared against when no row matched, so an unknown prefix does the same work as a wrong secret. */
const NO_HASH = Buffer.alloc(32);

const isScope = (value: string): value is Scope => (SCOPES as readonly string[]).includes(value);

@Injectable()
export class ApiKeyService {
  private readonly lastTouched = new Map<string, number>();

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  /**
   * Resolves `Authorization: Bearer mpk_...` to a TenantContext. A missing header, a malformed key,
   * an unknown prefix, a wrong secret, a revoked key and an expired key all produce the same 401
   * (same body, same status, same headers) and all pay for one HMAC and one constant-time compare.
   * This is the only place that reads api_keys without a tenant: it has to, to find the tenant.
   */
  async authenticate(header: string | undefined): Promise<TenantContext> {
    const parsed = parseBearerKey(header);
    const presented = hashApiKey(this.config.API_KEY_PEPPER, parsed?.key ?? header ?? "");
    const row = parsed === undefined ? null : await this.prisma.apiKey.findUnique({ where: { prefix: parsed.prefix }, include: { tenant: { select: { status: true } } } });

    const matches = hashesEqual(presented, row === null ? NO_HASH : Buffer.from(row.keyHash));
    const now = this.clock.now();
    if (row === null || !matches || row.revokedAt !== null || (row.expiresAt !== null && row.expiresAt <= now)) {
      throw new AppException(401, ErrorCode.Unauthorized, UNAUTHORIZED_DETAIL);
    }
    if (row.tenant.status !== "active") {
      throw new AppException(403, ErrorCode.Forbidden, "The tenant is not active.");
    }

    this.touch(row.id, now);
    return { tenantId: row.tenantId, keyId: row.id, scopes: row.scopes.filter(isScope) };
  }

  /** Fire and forget: a slow or failed bookkeeping write must not delay or fail the request. */
  private touch(keyId: string, now: Date): void {
    const last = this.lastTouched.get(keyId);
    if (last !== undefined && now.getTime() - last < LAST_USED_INTERVAL_MS) return;
    this.lastTouched.set(keyId, now.getTime());
    const cutoff = new Date(now.getTime() - LAST_USED_INTERVAL_MS);
    // The condition also throttles across processes: only the first writer in a minute wins.
    this.prisma.apiKey
      .updateMany({ where: { id: keyId, OR: [{ lastUsedAt: null }, { lastUsedAt: { lt: cutoff } }] }, data: { lastUsedAt: now } })
      .catch((err: unknown) => this.logger.warn({ err, keyId }, "could not update last_used_at"));
  }
}
