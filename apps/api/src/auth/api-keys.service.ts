import { Inject, Injectable } from "@nestjs/common";
import { recordAudit } from "../audit/audit.js";
import type { AppConfig } from "../common/config.js";
import { AppException, ErrorCode } from "../common/errors.js";
import { APP_CONFIG } from "../common/tokens.js";
import { PrismaService } from "../database/prisma.service.js";
import { TenantDbService } from "../database/tenant-db.js";
import { generateApiKey } from "./api-key.js";
import { CLOCK, type Clock } from "./api-key.service.js";
import type { ApiKeyView, CreateApiKeyBody, CreatedApiKeyView } from "./api-keys.dto.js";
import { SCOPES, type Scope, type TenantContext } from "./tenant-context.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NOT_FOUND = "API key not found.";
const DAY_MS = 86_400_000;

interface KeyRow {
  id: string;
  prefix: string;
  scopes: string[];
  lastUsedAt: Date | null;
  expiresAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
}

/** Never `keyHash`: the hash is not selected, so it cannot reach a response. */
const VIEW_FIELDS = { id: true, prefix: true, scopes: true, lastUsedAt: true, expiresAt: true, revokedAt: true, createdAt: true } as const;

const isScope = (value: string): value is Scope => (SCOPES as readonly string[]).includes(value);

/** What the key is now: revoked wins over expired, because a revoked key stays revoked after its end date. */
function statusOf(row: KeyRow, now: Date): ApiKeyView["status"] {
  if (row.revokedAt !== null) return "revoked";
  return row.expiresAt !== null && row.expiresAt <= now ? "expired" : "active";
}

function toView(row: KeyRow, now: Date): ApiKeyView {
  return {
    id: row.id,
    prefix: row.prefix,
    scopes: row.scopes.filter(isScope),
    status: statusOf(row, now),
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    revokedAt: row.revokedAt?.toISOString() ?? null,
  };
}

/** Key management for the caller's own tenant (D-06). Every change and its audit entry are written in one transaction. */
@Injectable()
export class ApiKeysService {
  constructor(
    @Inject(TenantDbService) private readonly db: TenantDbService,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async list(ctx: TenantContext): Promise<ApiKeyView[]> {
    const rows = await this.db.forTenant(ctx).apiKey.findMany({ orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: VIEW_FIELDS });
    const now = this.clock.now();
    return rows.map((row) => toView(row, now));
  }

  /**
   * Creates a key for the caller's tenant and returns it once. The key and its audit entry go in together: if the audit
   * row cannot be written no key exists, so no one holds a key the trail does not know. Retries the rare prefix collision.
   */
  async create(ctx: TenantContext, input: CreateApiKeyBody, ip: string | null): Promise<CreatedApiKeyView> {
    const now = this.clock.now();
    const expiresAt = input.expiresInDays === undefined ? null : new Date(now.getTime() + input.expiresInDays * DAY_MS);
    for (let attempt = 0; attempt < 5; attempt++) {
      const generated = generateApiKey(this.config.API_KEY_PEPPER);
      try {
        const row = await this.prisma.$transaction(async (tx) => {
          const created = await tx.apiKey.create({
            data: { tenantId: ctx.tenantId, prefix: generated.prefix, keyHash: new Uint8Array(generated.hash), scopes: [...input.scopes], expiresAt },
            select: VIEW_FIELDS,
          });
          await recordAudit(tx, {
            tenantId: ctx.tenantId,
            actorKeyId: ctx.keyId,
            action: "api_key.created",
            resourceType: "api_key",
            resourceId: created.id,
            ip,
            details: { prefix: generated.prefix, scopes: [...input.scopes], expiresAt: expiresAt?.toISOString() ?? null, operator: null },
          });
          return created;
        });
        return { ...toView(row, now), key: generated.key };
      } catch (err) {
        if ((err as { code?: string }).code !== "P2002") throw err;
      }
    }
    throw new AppException(500, ErrorCode.InternalError, "Could not allocate a unique API key prefix.");
  }

  /**
   * Revokes a key of the caller's tenant; revoking a revoked key changes nothing and writes nothing. The key that
   * makes the request cannot revoke itself: that would end the session that is managing the keys. Another tenant's id
   * is "not found".
   */
  async revoke(ctx: TenantContext, id: string, ip: string | null): Promise<ApiKeyView> {
    if (!UUID.test(id)) throw new AppException(404, ErrorCode.NotFound, NOT_FOUND);
    const found = await this.db.forTenant(ctx).apiKey.findUnique({ where: { id }, select: VIEW_FIELDS });
    if (found === null) throw new AppException(404, ErrorCode.NotFound, NOT_FOUND);
    if (id === ctx.keyId) throw new AppException(409, ErrorCode.Conflict, "A key cannot revoke itself. Use another admin key.");
    if (found.revokedAt !== null) return toView(found, this.clock.now());

    const now = this.clock.now();
    const row = await this.prisma.$transaction(async (tx) => {
      // Conditional, so two requests revoking at once write one entry.
      const { count } = await tx.apiKey.updateMany({ where: { id, tenantId: ctx.tenantId, revokedAt: null }, data: { revokedAt: now } });
      if (count > 0) {
        await recordAudit(tx, {
          tenantId: ctx.tenantId,
          actorKeyId: ctx.keyId,
          action: "api_key.revoked",
          resourceType: "api_key",
          resourceId: id,
          ip,
          details: { prefix: found.prefix, operator: null },
        });
      }
      return tx.apiKey.findFirstOrThrow({ where: { id, tenantId: ctx.tenantId }, select: VIEW_FIELDS });
    });
    return toView(row, now);
  }
}
