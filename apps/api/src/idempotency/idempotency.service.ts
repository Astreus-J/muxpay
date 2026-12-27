import { Inject, Injectable } from "@nestjs/common";
import type { TenantContext } from "../auth/tenant-context.js";
import { AppException, ErrorCode } from "../common/errors.js";
import { Prisma } from "../generated/prisma/client.js";
import { PrismaService } from "../database/prisma.service.js";
import { TenantDbService } from "../database/tenant-db.js";

/** How long a stored response can be replayed. */
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
/** A request that has not finished after this long is taken to have died, and its key can be taken over. */
export const IN_PROGRESS_TIMEOUT_MS = 60 * 1000;

export const IDEMPOTENCY_CLOCK = Symbol("IDEMPOTENCY_CLOCK");
export interface IdempotencyClock {
  now(): Date;
}

/** What to do with a request after looking at its key. */
export type Claim = { kind: "execute" } | { kind: "replay"; status: number; body: unknown };

const MAX_ATTEMPTS = 3;

/**
 * Makes a mutating request safe to retry (B-08). Insert-first: the key is inserted before the handler runs, and the
 * primary key (tenant_id, key) lets exactly one of any number of concurrent requests win the insert.
 */
@Injectable()
export class IdempotencyService {
  constructor(
    @Inject(TenantDbService) private readonly tenantDb: TenantDbService,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(IDEMPOTENCY_CLOCK) private readonly clock: IdempotencyClock,
  ) {}

  /**
   * Claims the key for this request, or says what the earlier request with the key answered.
   * Throws 422 `idempotency_key_reuse` when the key was used for a different request, and 409 when the earlier
   * one is still running.
   */
  async begin(tenant: TenantContext, key: string, hash: string): Promise<Claim> {
    const keys = this.tenantDb.forTenant(tenant).idempotencyKey;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const now = this.clock.now().getTime();
      await keys.deleteMany({ where: { key, createdAt: { lt: new Date(now - IDEMPOTENCY_TTL_MS) } } });
      if ((await keys.createMany({ data: [{ tenantId: tenant.tenantId, key, requestHash: hash }], skipDuplicates: true })).count === 1)
        return { kind: "execute" };

      const existing = await keys.findFirst({ where: { key } });
      if (existing === null) continue; // removed between the insert and the read: try again
      if (existing.requestHash !== hash) {
        throw new AppException(422, ErrorCode.IdempotencyKeyReuse, "This Idempotency-Key was already used with a different request.");
      }
      if (existing.responseStatus !== null) return { kind: "replay", status: existing.responseStatus, body: existing.responseBody };
      if (existing.lockedAt.getTime() > now - IN_PROGRESS_TIMEOUT_MS) break;

      // The earlier attempt never finished. Whoever moves lockedAt first takes the key over.
      const taken = await keys.updateMany({ where: { key, responseStatus: null, lockedAt: existing.lockedAt }, data: { lockedAt: new Date(now) } });
      if (taken.count === 1) return { kind: "execute" };
    }
    throw new AppException(409, ErrorCode.Conflict, "A request with this Idempotency-Key is still being processed. Retry shortly.");
  }

  /** Stores the response of the request that holds the key, for later replays. */
  async complete(tenant: TenantContext, key: string, status: number, body: unknown): Promise<void> {
    const responseBody = body === undefined ? Prisma.DbNull : (JSON.parse(JSON.stringify(body)) as Prisma.InputJsonValue);
    await this.tenantDb.forTenant(tenant).idempotencyKey.updateMany({ where: { key, responseStatus: null }, data: { responseStatus: status, responseBody } });
  }

  /** Frees the key after a failed request, so the client's retry runs again instead of replaying an error. */
  async release(tenant: TenantContext, key: string): Promise<void> {
    await this.tenantDb.forTenant(tenant).idempotencyKey.deleteMany({ where: { key, responseStatus: null } });
  }

  /** Deletes the keys past their retention, for every tenant. For a periodic job; `begin` also drops an expired key it meets. */
  async purgeExpired(): Promise<number> {
    const { count } = await this.prisma.idempotencyKey.deleteMany({ where: { createdAt: { lt: new Date(this.clock.now().getTime() - IDEMPOTENCY_TTL_MS) } } });
    return count;
  }
}
